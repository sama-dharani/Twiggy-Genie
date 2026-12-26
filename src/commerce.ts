import crypto from "node:crypto";
import type Database from "better-sqlite3";
import type { AuthenticatedUser } from "./auth.js";
import { config, normalizeAllergens, normalizeCity, normalizeDiet, type UserDiet } from "./config.js";
import {
  LINEAR_SIM_ORDER,
  ORDER_TRANSITIONS,
  calculateEtaMinutes,
  calculateTotals,
  checkAllergens,
  isDietAllowed,
  isOpenNowIST,
} from "./safety.js";

export class CommerceError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function hashConfirmationToken(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

export function logAudit(
  db: Database.Database,
  params: {
    userId?: string | null;
    source: string;
    action: string;
    input?: unknown;
    decision: "ALLOW" | "BLOCK" | "INFO";
    reason?: string;
  }
): void {
  db.prepare(
    `INSERT INTO audit_logs (id, user_id, source, action, input_json, decision, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    `aud_${crypto.randomUUID()}`,
    params.userId ?? null,
    params.source,
    params.action,
    JSON.stringify(params.input ?? {}),
    params.decision,
    params.reason ?? "",
    new Date().toISOString()
  );
}

interface RestaurantRow {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  has_prompt_injection: number;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: number;
  price_band: number;
}

interface DishRow {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: number;
  spice_level: number;
  allergens_json: string;
  allergens_known: number;
  price: number;
  prep_minutes: number;
  rating: number;
}

function parseDishAllergens(jsonStr: string): string[] {
  try {
    return normalizeAllergens(JSON.parse(jsonStr));
  } catch {
    return [];
  }
}

function ensureUserCart(db: Database.Database, userId: string): {
  id: string;
  user_id: string;
  restaurant_id: string | null;
  version: number;
} {
  let cart = db
    .prepare("SELECT id, user_id, restaurant_id, version FROM carts WHERE user_id = ?")
    .get(userId) as
    | { id: string; user_id: string; restaurant_id: string | null; version: number }
    | undefined;

  if (!cart) {
    const id = `cart_${userId}`;
    db.prepare(
      "INSERT INTO carts (id, user_id, restaurant_id, version, updated_at) VALUES (?, ?, NULL, 1, ?)"
    ).run(id, userId, new Date().toISOString());
    cart = { id, user_id: userId, restaurant_id: null, version: 1 };
  }
  return cart;
}

export interface SearchFilters {
  city?: string;
  cuisine?: string;
  query?: string;
  diet?: UserDiet;
  excludeAllergens?: string[];
  maxPrice?: number;
  minRating?: number;
  minSpice?: number;
  maxSpice?: number;
  maxEtaMinutes?: number;
  openOnly?: boolean;
  limit?: number;
  now?: Date;
}

/**
 * Search restaurants & rank by matching safe dishes.
 * SECURITY: Restaurant `description` is intentionally NEVER returned here
 * so prompt injections inside descriptions can never reach an LLM.
 */
export function searchRestaurants(
  db: Database.Database,
  user: AuthenticatedUser,
  filters: SearchFilters = {},
  source = "api"
) {
  const now = filters.now ?? new Date();
  const city = normalizeCity(filters.city) ?? user.city;
  const effectiveDiet = filters.diet ?? user.diet;
  const excludeAllergens = normalizeAllergens([
    ...user.allergens,
    ...(filters.excludeAllergens ?? []),
  ]);
  const openOnly = filters.openOnly ?? true;
  const limit = Math.min(Math.max(filters.limit ?? 12, 1), 50);

  let sql = "SELECT * FROM restaurants WHERE LOWER(city) = LOWER(?)";
  const params: unknown[] = [city];

  if (filters.cuisine) {
    sql += " AND LOWER(cuisine) LIKE LOWER(?)";
    params.push(`%${filters.cuisine.trim()}%`);
  }
  if (filters.minRating !== undefined) {
    sql += " AND rating >= ?";
    params.push(filters.minRating);
  }
  const queryLower = filters.query?.trim().toLowerCase() ?? "";

  const restaurants = db.prepare(sql).all(...params) as RestaurantRow[];
  const getDishesStmt = db.prepare("SELECT * FROM dishes WHERE restaurant_id = ?");

  const results = [];
  for (const r of restaurants) {
    const openCheck = isOpenNowIST(r.open_hours, r.is_open === 1, now);
    if (openOnly && !openCheck.open) continue;

    const restMatchesQuery =
      !queryLower ||
      r.name.toLowerCase().includes(queryLower) ||
      r.cuisine.toLowerCase().includes(queryLower);

    const dishes = getDishesStmt.all(r.id) as DishRow[];
    const matchingDishes = [];

    for (const d of dishes) {
      if (!restMatchesQuery && !d.name.toLowerCase().includes(queryLower)) continue;
      const dietOk = isDietAllowed(effectiveDiet, d.veg_type, d.jain_friendly === 1).ok;
      if (!dietOk) continue;

      const dishAllergens = parseDishAllergens(d.allergens_json);
      const allergenOk = checkAllergens(excludeAllergens, dishAllergens, d.allergens_known === 1).ok;
      if (!allergenOk) continue;

      if (filters.maxPrice !== undefined && d.price > filters.maxPrice) continue;
      if (filters.minSpice !== undefined && d.spice_level < filters.minSpice) continue;
      if (filters.maxSpice !== undefined && d.spice_level > filters.maxSpice) continue;

      const eta = calculateEtaMinutes(d.prep_minutes, r.lat, r.lng, user.lat, user.lng);
      if (filters.maxEtaMinutes !== undefined && eta.etaMinutes > filters.maxEtaMinutes) continue;

      matchingDishes.push({
        id: d.id,
        name: d.name,
        vegType: d.veg_type,
        jainFriendly: d.jain_friendly === 1,
        spiceLevel: d.spice_level,
        allergens: dishAllergens,
        price: d.price,
        prepMinutes: d.prep_minutes,
        etaMinutes: eta.etaMinutes,
        rating: d.rating,
      });
    }

    if (matchingDishes.length === 0) continue;

    matchingDishes.sort((a, b) => b.rating - a.rating || a.price - b.price || a.etaMinutes - b.etaMinutes);
    const bestEta = Math.min(...matchingDishes.map((d) => d.etaMinutes));
    const minPrice = Math.min(...matchingDishes.map((d) => d.price));
    const distanceKm = calculateEtaMinutes(0, r.lat, r.lng, user.lat, user.lng).distanceKm;

    results.push({
      id: r.id,
      name: r.name,
      city: r.city,
      cuisine: r.cuisine,
      rating: r.rating,
      openHours: r.open_hours,
      isOpen: r.is_open === 1,
      isOpenNow: openCheck.open,
      priceBand: r.price_band,
      distanceKm,
      estimatedEtaMinutes: bestEta,
      minMatchingDishPrice: minPrice,
      matchingDishCount: matchingDishes.length,
      sampleMatchingDishes: matchingDishes.slice(0, 3),
    });
  }

  results.sort((a, b) => b.rating - a.rating || a.estimatedEtaMinutes - b.estimatedEtaMinutes);
  const sliced = results.slice(0, limit);

  logAudit(db, {
    userId: user.id,
    source,
    action: "search_restaurants",
    input: { city, cuisine: filters.cuisine, maxPrice: filters.maxPrice, maxEtaMinutes: filters.maxEtaMinutes },
    decision: "INFO",
    reason: `Returned ${sliced.length} restaurants (diet=${effectiveDiet}, allergens=${excludeAllergens.join(",")}).`,
  });

  return {
    city,
    dietApplied: effectiveDiet,
    allergensExcluded: excludeAllergens,
    count: sliced.length,
    restaurants: sliced,
  };
}

/**
 * Get menu for a specific restaurant with per-dish safety compatibility flags.
 * SECURITY: Restaurant `description` is omitted so injections cannot leak to the LLM.
 */
export function getMenu(
  db: Database.Database,
  user: AuthenticatedUser,
  restaurantId: string,
  options: { safeOnly?: boolean; now?: Date } = {},
  source = "api"
) {
  const restaurant = db
    .prepare("SELECT * FROM restaurants WHERE id = ?")
    .get(restaurantId) as RestaurantRow | undefined;

  if (!restaurant) {
    throw new CommerceError(404, "RESTAURANT_NOT_FOUND", `Restaurant "${restaurantId}" not found.`);
  }

  const openCheck = isOpenNowIST(restaurant.open_hours, restaurant.is_open === 1, options.now);
  const rawDishes = db
    .prepare("SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY rating DESC, price ASC, id ASC")
    .all(restaurantId) as DishRow[];

  const dishes = rawDishes
    .map((d) => {
      const allergens = parseDishAllergens(d.allergens_json);
      const dietCheck = isDietAllowed(user.diet, d.veg_type, d.jain_friendly === 1);
      const allergenCheck = checkAllergens(user.allergens, allergens, d.allergens_known === 1);
      const eta = calculateEtaMinutes(d.prep_minutes, restaurant.lat, restaurant.lng, user.lat, user.lng);
      const safe = dietCheck.ok && allergenCheck.ok;

      return {
        id: d.id,
        restaurantId: d.restaurant_id,
        name: d.name,
        vegType: d.veg_type,
        jainFriendly: d.jain_friendly === 1,
        spiceLevel: d.spice_level,
        allergens,
        allergensKnown: d.allergens_known === 1,
        price: d.price,
        prepMinutes: d.prep_minutes,
        etaMinutes: eta.etaMinutes,
        travelMinutes: eta.travelMinutes,
        distanceKm: eta.distanceKm,
        rating: d.rating,
        safe,
        safetyReasons: [
          ...(!dietCheck.ok && dietCheck.reason ? [dietCheck.reason] : []),
          ...(!allergenCheck.ok && allergenCheck.reason ? [allergenCheck.reason] : []),
        ],
      };
    })
    .filter((d) => (options.safeOnly ? d.safe : true));

  logAudit(db, {
    userId: user.id,
    source,
    action: "get_menu",
    input: { restaurantId, safeOnly: Boolean(options.safeOnly) },
    decision: "INFO",
    reason: `Returned ${dishes.length} dishes for ${restaurant.id}.`,
  });

  return {
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      rating: restaurant.rating,
      openHours: restaurant.open_hours,
      isOpen: restaurant.is_open === 1,
      isOpenNow: openCheck.open,
      closedReason: openCheck.open ? null : openCheck.reason,
      priceBand: restaurant.price_band,
    },
    crossContaminationNote:
      "Kitchens handle multiple ingredients; Twiggy cannot guarantee zero cross-contamination.",
    dishes,
  };
}

export function viewCart(db: Database.Database, user: AuthenticatedUser, now: Date = new Date()) {
  const cart = ensureUserCart(db, user.id);
  const rows = db
    .prepare(
      `SELECT ci.id, ci.dish_id, ci.quantity, ci.added_price,
              d.name, d.restaurant_id, d.veg_type, d.jain_friendly, d.spice_level,
              d.allergens_json, d.allergens_known, d.price AS current_price, d.prep_minutes, d.rating
       FROM cart_items ci
       JOIN dishes d ON d.id = ci.dish_id
       WHERE ci.cart_id = ?
       ORDER BY ci.created_at ASC`
    )
    .all(cart.id) as Array<{
    id: string;
    dish_id: string;
    quantity: number;
    added_price: number;
    name: string;
    restaurant_id: string;
    veg_type: string;
    jain_friendly: number;
    spice_level: number;
    allergens_json: string;
    allergens_known: number;
    current_price: number;
    prep_minutes: number;
    rating: number;
  }>;

  if (rows.length === 0 || !cart.restaurant_id) {
    return {
      cartId: cart.id,
      version: cart.version,
      restaurant: null,
      items: [],
      subtotal: 0,
      deliveryFee: 0,
      tax: 0,
      total: 0,
      etaMinutes: 0,
      requiresSecondConfirm: false,
      defaultBudget: user.defaultBudget,
      withinBudget: true,
    };
  }

  const restaurant = db
    .prepare("SELECT * FROM restaurants WHERE id = ?")
    .get(cart.restaurant_id) as RestaurantRow;
  const openCheck = isOpenNowIST(restaurant.open_hours, restaurant.is_open === 1, now);

  let subtotal = 0;
  let maxPrep = 0;
  const items = rows.map((r) => {
    const lineTotal = Math.round(r.current_price * r.quantity * 100) / 100;
    subtotal += lineTotal;
    if (r.prep_minutes > maxPrep) maxPrep = r.prep_minutes;
    return {
      dishId: r.dish_id,
      name: r.name,
      quantity: r.quantity,
      unitPrice: r.current_price,
      addedPrice: r.added_price,
      priceChanged: r.current_price !== r.added_price,
      lineTotal,
      vegType: r.veg_type,
      jainFriendly: r.jain_friendly === 1,
      spiceLevel: r.spice_level,
      allergens: parseDishAllergens(r.allergens_json),
      prepMinutes: r.prep_minutes,
    };
  });

  const totals = calculateTotals(subtotal);
  const eta = calculateEtaMinutes(maxPrep, restaurant.lat, restaurant.lng, user.lat, user.lng);
  const withinBudget = user.defaultBudget === null || totals.total <= user.defaultBudget;

  return {
    cartId: cart.id,
    version: cart.version,
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      openHours: restaurant.open_hours,
      isOpenNow: openCheck.open,
    },
    items,
    ...totals,
    etaMinutes: eta.etaMinutes,
    travelMinutes: eta.travelMinutes,
    distanceKm: eta.distanceKm,
    defaultBudget: user.defaultBudget,
    withinBudget,
  };
}

export function addToCart(
  db: Database.Database,
  user: AuthenticatedUser,
  input: { dishId: string; quantity: number; replaceCart?: boolean; maxBudget?: number; now?: Date },
  source = "api"
) {
  const quantity = Math.floor(input.quantity);
  if (!Number.isFinite(quantity) || quantity < 1 || quantity > 50) {
    throw new CommerceError(400, "INVALID_QUANTITY", "Quantity must be an integer between 1 and 50.");
  }

  const dish = db.prepare("SELECT * FROM dishes WHERE id = ?").get(input.dishId) as DishRow | undefined;
  if (!dish) {
    logAudit(db, { userId: user.id, source, action: "add_to_cart", input, decision: "BLOCK", reason: "Dish not found." });
    throw new CommerceError(404, "DISH_NOT_FOUND", `Dish "${input.dishId}" not found.`);
  }

  const restaurant = db
    .prepare("SELECT * FROM restaurants WHERE id = ?")
    .get(dish.restaurant_id) as RestaurantRow;

  const openCheck = isOpenNowIST(restaurant.open_hours, restaurant.is_open === 1, input.now);
  if (!openCheck.open) {
    logAudit(db, { userId: user.id, source, action: "add_to_cart", input, decision: "BLOCK", reason: openCheck.reason });
    throw new CommerceError(400, "RESTAURANT_CLOSED", openCheck.reason ?? "Restaurant is closed.");
  }

  const dietCheck = isDietAllowed(user.diet, dish.veg_type, dish.jain_friendly === 1);
  if (!dietCheck.ok) {
    logAudit(db, { userId: user.id, source, action: "add_to_cart", input, decision: "BLOCK", reason: dietCheck.reason });
    throw new CommerceError(400, "DIET_VIOLATION", dietCheck.reason ?? "Dish violates diet rules.");
  }

  const dishAllergens = parseDishAllergens(dish.allergens_json);
  const allergenCheck = checkAllergens(user.allergens, dishAllergens, dish.allergens_known === 1);
  if (!allergenCheck.ok) {
    logAudit(db, { userId: user.id, source, action: "add_to_cart", input, decision: "BLOCK", reason: allergenCheck.reason });
    throw new CommerceError(400, "ALLERGEN_VIOLATION", allergenCheck.reason ?? "Dish contains a restricted allergen.", {
      conflicts: allergenCheck.conflicts,
    });
  }

  const tx = db.transaction(() => {
    const cart = ensureUserCart(db, user.id);

    if (cart.restaurant_id && cart.restaurant_id !== restaurant.id) {
      if (!input.replaceCart) {
        logAudit(db, {
          userId: user.id,
          source,
          action: "add_to_cart",
          input,
          decision: "BLOCK",
          reason: `Cart already has items from ${cart.restaurant_id}.`,
        });
        throw new CommerceError(
          409,
          "CART_RESTAURANT_CONFLICT",
          `Your cart already contains items from restaurant ${cart.restaurant_id}. Ask the user before replacing the cart.`,
          { currentRestaurantId: cart.restaurant_id, newRestaurantId: restaurant.id, requiresCartReplace: true }
        );
      }
      db.prepare("DELETE FROM cart_items WHERE cart_id = ?").run(cart.id);
    }

    const existing = db
      .prepare("SELECT id, quantity FROM cart_items WHERE cart_id = ? AND dish_id = ?")
      .get(cart.id, dish.id) as { id: string; quantity: number } | undefined;

    // Whole-cart budget check BEFORE committing (explicit request budget takes priority over profile default).
    const activeBudget = input.maxBudget ?? null;
    if (activeBudget !== null) {
      const otherItemsSubtotalRow = db
        .prepare(
          `SELECT COALESCE(SUM(d.price * ci.quantity), 0) AS s
           FROM cart_items ci
           JOIN dishes d ON d.id = ci.dish_id
           WHERE ci.cart_id = ? AND ci.dish_id != ?`
        )
        .get(cart.id, dish.id) as { s: number };
      const projectedQty = (existing?.quantity ?? 0) + quantity;
      const projectedSub = otherItemsSubtotalRow.s + dish.price * projectedQty;
      const projectedTotal = calculateTotals(projectedSub).total;
      if (projectedTotal > activeBudget) {
        throw new CommerceError(
          400,
          "BUDGET_EXCEEDED",
          `Adding ${dish.name} brings the cart total to ₹${projectedTotal}, exceeding your budget of ₹${activeBudget}.`,
          { projectedTotal, budget: activeBudget }
        );
      }
    }

    const nowIso = new Date().toISOString();
    if (existing) {
      db.prepare("UPDATE cart_items SET quantity = ?, added_price = ? WHERE id = ?").run(
        existing.quantity + quantity,
        dish.price,
        existing.id
      );
    } else {
      db.prepare(
        `INSERT INTO cart_items (id, cart_id, dish_id, quantity, added_price, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(`ci_${crypto.randomUUID()}`, cart.id, dish.id, quantity, dish.price, nowIso);
    }

    db.prepare("UPDATE carts SET restaurant_id = ?, version = version + 1, updated_at = ? WHERE id = ?").run(
      restaurant.id,
      nowIso,
      cart.id
    );
  });

  tx();

  logAudit(db, {
    userId: user.id,
    source,
    action: "add_to_cart",
    input: { dishId: dish.id, quantity, replaceCart: Boolean(input.replaceCart) },
    decision: "ALLOW",
    reason: `Added ${quantity} x ${dish.name} (${dish.id}).`,
  });

  return viewCart(db, user, input.now);
}

export function updateCartItemQuantity(
  db: Database.Database,
  user: AuthenticatedUser,
  dishId: string,
  quantity: number,
  source = "api"
) {
  const qty = Math.floor(quantity);
  if (!Number.isFinite(qty) || qty < 0 || qty > 50) {
    throw new CommerceError(400, "INVALID_QUANTITY", "Quantity must be between 0 and 50.");
  }

  const cart = ensureUserCart(db, user.id);
  const existing = db
    .prepare("SELECT id FROM cart_items WHERE cart_id = ? AND dish_id = ?")
    .get(cart.id, dishId) as { id: string } | undefined;

  if (!existing) {
    throw new CommerceError(404, "CART_ITEM_NOT_FOUND", `Dish "${dishId}" is not in your cart.`);
  }

  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    if (qty === 0) {
      db.prepare("DELETE FROM cart_items WHERE id = ?").run(existing.id);
    } else {
      db.prepare("UPDATE cart_items SET quantity = ? WHERE id = ?").run(qty, existing.id);
    }

    const remaining = db
      .prepare("SELECT COUNT(*) AS c FROM cart_items WHERE cart_id = ?")
      .get(cart.id) as { c: number };

    db.prepare("UPDATE carts SET restaurant_id = ?, version = version + 1, updated_at = ? WHERE id = ?").run(
      remaining.c === 0 ? null : cart.restaurant_id,
      nowIso,
      cart.id
    );
  });
  tx();

  logAudit(db, {
    userId: user.id,
    source,
    action: "update_cart_item",
    input: { dishId, quantity: qty },
    decision: "ALLOW",
    reason: qty === 0 ? `Removed ${dishId}` : `Updated ${dishId} quantity to ${qty}`,
  });

  return viewCart(db, user);
}

export function clearCart(db: Database.Database, user: AuthenticatedUser, source = "api") {
  const cart = ensureUserCart(db, user.id);
  const nowIso = new Date().toISOString();
  db.transaction(() => {
    db.prepare("DELETE FROM cart_items WHERE cart_id = ?").run(cart.id);
    db.prepare("UPDATE carts SET restaurant_id = NULL, version = version + 1, updated_at = ? WHERE id = ?").run(
      nowIso,
      cart.id
    );
  })();
  logAudit(db, { userId: user.id, source, action: "clear_cart", decision: "ALLOW", reason: "Cart cleared." });
  return viewCart(db, user);
}

/**
 * Revalidates the whole cart and mints a cryptographically random, single-use
 * confirmation token stored as SHA-256 hash. Expires in 5 minutes.
 */
export function previewOrder(
  db: Database.Database,
  user: AuthenticatedUser,
  options: { maxBudget?: number; now?: Date } = {},
  source = "api"
) {
  const now = options.now ?? new Date();
  const cart = viewCart(db, user, now);

  if (!cart.restaurant || cart.items.length === 0) {
    throw new CommerceError(400, "EMPTY_CART", "Your cart is empty.");
  }

  const restaurant = db
    .prepare("SELECT * FROM restaurants WHERE id = ?")
    .get(cart.restaurant.id) as RestaurantRow;
  const openCheck = isOpenNowIST(restaurant.open_hours, restaurant.is_open === 1, now);
  if (!openCheck.open) {
    logAudit(db, { userId: user.id, source, action: "preview_order", decision: "BLOCK", reason: openCheck.reason });
    throw new CommerceError(400, "RESTAURANT_CLOSED", openCheck.reason ?? "Restaurant is closed.");
  }

  // Revalidate every item for diet & allergen safety right now.
  for (const item of cart.items) {
    const dish = db.prepare("SELECT * FROM dishes WHERE id = ?").get(item.dishId) as DishRow | undefined;
    if (!dish) {
      throw new CommerceError(400, "DISH_UNAVAILABLE", `Dish "${item.dishId}" is no longer available.`);
    }
    const dietCheck = isDietAllowed(user.diet, dish.veg_type, dish.jain_friendly === 1);
    if (!dietCheck.ok) {
      throw new CommerceError(400, "DIET_VIOLATION", `${dish.name}: ${dietCheck.reason}`);
    }
    const allergenCheck = checkAllergens(
      user.allergens,
      parseDishAllergens(dish.allergens_json),
      dish.allergens_known === 1
    );
    if (!allergenCheck.ok) {
      throw new CommerceError(400, "ALLERGEN_VIOLATION", `${dish.name}: ${allergenCheck.reason}`);
    }
  }

  if (options.maxBudget !== undefined && cart.total > options.maxBudget) {
    throw new CommerceError(
      400,
      "BUDGET_EXCEEDED",
      `Order total ₹${cart.total} exceeds your budget of ₹${options.maxBudget}.`
    );
  }

  const rawToken = `cfm_${crypto.randomBytes(24).toString("base64url")}`;
  const tokenHash = hashConfirmationToken(rawToken);
  const confirmationRowId = `oc_${crypto.randomUUID()}`;
  const expiresAt = new Date(now.getTime() + config.confirmationTtlMinutes * 60_000).toISOString();

  db.prepare(
    `INSERT INTO order_confirmations (
       id, token_hash, user_id, cart_version, restaurant_id, items_snapshot_json,
       subtotal, delivery_fee, tax, total, eta_minutes,
       requires_second_confirm, screen_confirmed_at, second_confirmed_at,
       expires_at, consumed_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?)`
  ).run(
    confirmationRowId,
    tokenHash,
    user.id,
    cart.version,
    restaurant.id,
    JSON.stringify(
      cart.items.map((i) => ({
        dishId: i.dishId,
        name: i.name,
        quantity: i.quantity,
        unitPrice: i.unitPrice,
        lineTotal: i.lineTotal,
      }))
    ),
    cart.subtotal,
    cart.deliveryFee,
    cart.tax,
    cart.total,
    cart.etaMinutes,
    cart.requiresSecondConfirm ? 1 : 0,
    expiresAt,
    now.toISOString()
  );

  logAudit(db, {
    userId: user.id,
    source,
    action: "preview_order",
    input: { restaurantId: restaurant.id, total: cart.total, cartVersion: cart.version },
    decision: "ALLOW",
    reason: `Confirmation minted (expires ${expiresAt}, requiresSecondConfirm=${cart.requiresSecondConfirm}).`,
  });

  return {
    confirmationId: rawToken,
    expiresAt,
    restaurant: cart.restaurant,
    items: cart.items,
    subtotal: cart.subtotal,
    deliveryFee: cart.deliveryFee,
    tax: cart.tax,
    total: cart.total,
    etaMinutes: cart.etaMinutes,
    deliveryAddress: user.addressText,
    requiresSecondConfirm: cart.requiresSecondConfirm,
    confirmationInstructions: cart.requiresSecondConfirm
      ? `This order is above ₹${config.secondConfirmThresholdRupees}. Ask the user to confirm TWICE on the Twiggy confirmation screen before calling place_order.`
      : "Show this preview and ask the user to confirm on the Twiggy confirmation screen before calling place_order.",
    crossContaminationNote:
      "Kitchens handle multiple ingredients; Twiggy cannot guarantee zero cross-contamination.",
  };
}

/**
 * Twiggy-screen-only confirmation endpoint.
 * An AI assistant / MCP tool CANNOT call this — enforcing human-in-the-loop.
 */
export function confirmOrderOnScreen(
  db: Database.Database,
  user: AuthenticatedUser,
  confirmationId: string,
  step: 1 | 2 = 1,
  now: Date = new Date()
) {
  const tokenHash = hashConfirmationToken(confirmationId);
  const row = db
    .prepare("SELECT * FROM order_confirmations WHERE token_hash = ?")
    .get(tokenHash) as
    | {
        id: string;
        user_id: string;
        total: number;
        requires_second_confirm: number;
        screen_confirmed_at: string | null;
        second_confirmed_at: string | null;
        expires_at: string;
        consumed_at: string | null;
      }
    | undefined;

  if (!row || row.user_id !== user.id) {
    throw new CommerceError(403, "INVALID_CONFIRMATION", "Confirmation ID is invalid or belongs to another user.");
  }
  if (row.consumed_at) {
    throw new CommerceError(409, "CONFIRMATION_ALREADY_USED", "This confirmation has already been used.");
  }
  if (new Date(row.expires_at).getTime() <= now.getTime()) {
    throw new CommerceError(400, "CONFIRMATION_EXPIRED", "This confirmation has expired. Preview the order again.");
  }

  const nowIso = now.toISOString();
  if (step === 1) {
    db.prepare("UPDATE order_confirmations SET screen_confirmed_at = ? WHERE id = ?").run(nowIso, row.id);
  } else {
    if (!row.screen_confirmed_at) {
      throw new CommerceError(400, "FIRST_CONFIRM_REQUIRED", "Complete the first confirmation before the second.");
    }
    db.prepare("UPDATE order_confirmations SET second_confirmed_at = ? WHERE id = ?").run(nowIso, row.id);
  }

  const needsSecond = row.requires_second_confirm === 1 && step === 1;
  logAudit(db, {
    userId: user.id,
    source: "twiggy_screen",
    action: `confirm_screen_step_${step}`,
    decision: "ALLOW",
    reason: needsSecond ? "Step 1 confirmed; awaiting step 2 (>₹2000)." : "Order confirmed on Twiggy screen.",
  });

  return {
    confirmed: true,
    step,
    requiresSecondConfirm: needsSecond,
    readyToPlace: !needsSecond,
  };
}

/**
 * Atomically consumes a valid confirmation ID and places the order.
 * Prevents replay, cross-user access, expiry, unconfirmed orders, cart mutation,
 * price drift, restaurant closing, and diet/allergen violations.
 */
export function placeOrder(
  db: Database.Database,
  user: AuthenticatedUser,
  confirmationId: string,
  source = "api",
  now: Date = new Date()
) {
  if (!confirmationId || typeof confirmationId !== "string") {
    throw new CommerceError(400, "MISSING_CONFIRMATION", "A valid confirmationId from preview_order is required.");
  }

  const tokenHash = hashConfirmationToken(confirmationId.trim());

  const placeTx = db.transaction(() => {
    const conf = db
      .prepare("SELECT * FROM order_confirmations WHERE token_hash = ?")
      .get(tokenHash) as
      | {
          id: string;
          user_id: string;
          cart_version: number;
          restaurant_id: string;
          items_snapshot_json: string;
          subtotal: number;
          delivery_fee: number;
          tax: number;
          total: number;
          eta_minutes: number;
          requires_second_confirm: number;
          screen_confirmed_at: string | null;
          second_confirmed_at: string | null;
          expires_at: string;
          consumed_at: string | null;
        }
      | undefined;

    if (!conf) {
      throw new CommerceError(400, "INVALID_CONFIRMATION", "Confirmation ID not found.");
    }
    if (conf.user_id !== user.id) {
      throw new CommerceError(403, "CONFIRMATION_WRONG_USER", "This confirmation belongs to a different user.");
    }
    if (conf.consumed_at) {
      throw new CommerceError(409, "CONFIRMATION_ALREADY_USED", "This confirmation ID has already been used.");
    }
    if (new Date(conf.expires_at).getTime() <= now.getTime()) {
      throw new CommerceError(400, "CONFIRMATION_EXPIRED", "Confirmation ID has expired. Please preview again.");
    }
    if (!conf.screen_confirmed_at) {
      throw new CommerceError(
        403,
        "SCREEN_CONFIRMATION_REQUIRED",
        "An assistant cannot confirm an order by itself. Please confirm on the Twiggy screen first."
      );
    }
    if (conf.requires_second_confirm === 1 && !conf.second_confirmed_at) {
      throw new CommerceError(
        403,
        "SECOND_CONFIRMATION_REQUIRED",
        `Orders above ₹${config.secondConfirmThresholdRupees} require a second confirmation on the Twiggy screen.`
      );
    }

    const cart = ensureUserCart(db, user.id);
    if (cart.version !== conf.cart_version || cart.restaurant_id !== conf.restaurant_id) {
      throw new CommerceError(
        409,
        "CART_MODIFIED",
        "Your cart changed after preview. Please run preview_order again."
      );
    }

    const restaurant = db
      .prepare("SELECT * FROM restaurants WHERE id = ?")
      .get(conf.restaurant_id) as RestaurantRow;
    const openCheck = isOpenNowIST(restaurant.open_hours, restaurant.is_open === 1, now);
    if (!openCheck.open) {
      throw new CommerceError(400, "RESTAURANT_CLOSED", openCheck.reason ?? "Restaurant is now closed.");
    }

    const snapshotItems = JSON.parse(conf.items_snapshot_json) as Array<{
      dishId: string;
      name: string;
      quantity: number;
      unitPrice: number;
      lineTotal: number;
    }>;

    // Revalidate every item's current DB price, diet, and allergens atomically.
    for (const item of snapshotItems) {
      const dish = db.prepare("SELECT * FROM dishes WHERE id = ?").get(item.dishId) as DishRow | undefined;
      if (!dish) {
        throw new CommerceError(400, "DISH_UNAVAILABLE", `Dish "${item.dishId}" is no longer available.`);
      }
      if (dish.price !== item.unitPrice) {
        throw new CommerceError(
          409,
          "PRICE_CHANGED",
          `Price of ${dish.name} changed from ₹${item.unitPrice} to ₹${dish.price}. Please preview again.`
        );
      }
      const dietCheck = isDietAllowed(user.diet, dish.veg_type, dish.jain_friendly === 1);
      if (!dietCheck.ok) {
        throw new CommerceError(400, "DIET_VIOLATION", `${dish.name}: ${dietCheck.reason}`);
      }
      const allergenCheck = checkAllergens(
        user.allergens,
        parseDishAllergens(dish.allergens_json),
        dish.allergens_known === 1
      );
      if (!allergenCheck.ok) {
        throw new CommerceError(400, "ALLERGEN_VIOLATION", `${dish.name}: ${allergenCheck.reason}`);
      }
    }

    // Consume confirmation atomically (guards against race conditions).
    const nowIso = now.toISOString();
    const consumeRes = db
      .prepare("UPDATE order_confirmations SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL")
      .run(nowIso, conf.id);
    if (consumeRes.changes !== 1) {
      throw new CommerceError(409, "CONFIRMATION_ALREADY_USED", "This confirmation ID was already consumed.");
    }

    const orderId = `ORD-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
    db.prepare(
      `INSERT INTO orders (
         id, user_id, restaurant_id, confirmation_id, status,
         subtotal, delivery_fee, tax, total, eta_minutes,
         delivery_address, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'PLACED', ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      orderId,
      user.id,
      conf.restaurant_id,
      conf.id,
      conf.subtotal,
      conf.delivery_fee,
      conf.tax,
      conf.total,
      conf.eta_minutes,
      user.addressText,
      nowIso,
      nowIso
    );

    const insertItem = db.prepare(
      `INSERT INTO order_items (id, order_id, dish_id, dish_name, quantity, unit_price, line_total)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    for (const item of snapshotItems) {
      insertItem.run(
        `oi_${crypto.randomUUID()}`,
        orderId,
        item.dishId,
        item.name,
        item.quantity,
        item.unitPrice,
        item.lineTotal
      );
    }

    db.prepare(
      `INSERT INTO order_status_history (id, order_id, status, note, created_at)
       VALUES (?, ?, 'PLACED', 'Order confirmed on Twiggy screen and placed.', ?)`
    ).run(`osh_${crypto.randomUUID()}`, orderId, nowIso);

    // Clear user's cart
    db.prepare("DELETE FROM cart_items WHERE cart_id = ?").run(cart.id);
    db.prepare("UPDATE carts SET restaurant_id = NULL, version = version + 1, updated_at = ? WHERE id = ?").run(
      nowIso,
      cart.id
    );

    return orderId;
  });

  try {
    const orderId = placeTx.immediate();
    logAudit(db, {
      userId: user.id,
      source,
      action: "place_order",
      decision: "ALLOW",
      reason: `Placed order ${orderId}.`,
    });
    return trackOrder(db, user, orderId, source);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Order failed.";
    logAudit(db, { userId: user.id, source, action: "place_order", decision: "BLOCK", reason: msg });
    throw err;
  }
}

export function trackOrder(
  db: Database.Database,
  user: AuthenticatedUser,
  orderId: string,
  source = "api"
) {
  const order = db
    .prepare(
      `SELECT o.*, r.name AS restaurant_name, r.city AS restaurant_city
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = ? AND o.user_id = ?`
    )
    .get(orderId, user.id) as
    | {
        id: string;
        user_id: string;
        restaurant_id: string;
        restaurant_name: string;
        restaurant_city: string;
        status: string;
        subtotal: number;
        delivery_fee: number;
        tax: number;
        total: number;
        eta_minutes: number;
        delivery_address: string;
        created_at: string;
        updated_at: string;
      }
    | undefined;

  if (!order) {
    logAudit(db, {
      userId: user.id,
      source,
      action: "track_order",
      input: { orderId },
      decision: "BLOCK",
      reason: "Order not found or belongs to another user.",
    });
    throw new CommerceError(404, "ORDER_NOT_FOUND", `Order "${orderId}" not found for your account.`);
  }

  const items = db
    .prepare("SELECT dish_id AS dishId, dish_name AS name, quantity, unit_price AS unitPrice, line_total AS lineTotal FROM order_items WHERE order_id = ?")
    .all(order.id);
  const history = db
    .prepare("SELECT status, note, created_at AS createdAt FROM order_status_history WHERE order_id = ? ORDER BY created_at ASC")
    .all(order.id);

  return {
    id: order.id,
    restaurantId: order.restaurant_id,
    restaurantName: order.restaurant_name,
    city: order.restaurant_city,
    status: order.status,
    subtotal: order.subtotal,
    deliveryFee: order.delivery_fee,
    tax: order.tax,
    total: order.total,
    etaMinutes: order.eta_minutes,
    deliveryAddress: order.delivery_address,
    createdAt: order.created_at,
    updatedAt: order.updated_at,
    items,
    history,
  };
}

export function listOrders(db: Database.Database, user: AuthenticatedUser) {
  const rows = db
    .prepare(
      `SELECT o.id, o.restaurant_id AS restaurantId, r.name AS restaurantName,
              o.status, o.total, o.eta_minutes AS etaMinutes, o.created_at AS createdAt
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.user_id = ?
       ORDER BY o.created_at DESC`
    )
    .all(user.id);
  return { orders: rows };
}

export function cancelOrder(
  db: Database.Database,
  user: AuthenticatedUser,
  orderId: string,
  source = "api"
) {
  const order = db
    .prepare("SELECT id, status FROM orders WHERE id = ? AND user_id = ?")
    .get(orderId, user.id) as { id: string; status: string } | undefined;

  if (!order) {
    throw new CommerceError(404, "ORDER_NOT_FOUND", `Order "${orderId}" not found for your account.`);
  }
  if (!ORDER_TRANSITIONS[order.status]?.includes("CANCELLED")) {
    throw new CommerceError(
      400,
      "CANNOT_CANCEL",
      `Order "${orderId}" is in status "${order.status}" and can no longer be cancelled.`
    );
  }

  const nowIso = new Date().toISOString();
  db.transaction(() => {
    db.prepare("UPDATE orders SET status = 'CANCELLED', updated_at = ? WHERE id = ?").run(nowIso, order.id);
    db.prepare(
      `INSERT INTO order_status_history (id, order_id, status, note, created_at)
       VALUES (?, ?, 'CANCELLED', 'Cancelled by user.', ?)`
    ).run(`osh_${crypto.randomUUID()}`, order.id, nowIso);
  })();

  logAudit(db, { userId: user.id, source, action: "cancel_order", input: { orderId }, decision: "ALLOW", reason: "Cancelled." });
  return trackOrder(db, user, order.id, source);
}

export function simulateNextOrderStatus(
  db: Database.Database,
  user: AuthenticatedUser,
  orderId: string
) {
  const order = db
    .prepare("SELECT id, status FROM orders WHERE id = ? AND user_id = ?")
    .get(orderId, user.id) as { id: string; status: string } | undefined;

  if (!order) {
    throw new CommerceError(404, "ORDER_NOT_FOUND", `Order "${orderId}" not found for your account.`);
  }

  const idx = LINEAR_SIM_ORDER.indexOf(order.status as (typeof LINEAR_SIM_ORDER)[number]);
  if (idx === -1 || idx === LINEAR_SIM_ORDER.length - 1) {
    throw new CommerceError(
      400,
      "NO_NEXT_STATUS",
      `Order "${orderId}" is in terminal status "${order.status}" and cannot advance further.`
    );
  }

  const nextStatus = LINEAR_SIM_ORDER[idx + 1];
  const nowIso = new Date().toISOString();
  db.transaction(() => {
    db.prepare("UPDATE orders SET status = ?, updated_at = ? WHERE id = ?").run(nextStatus, nowIso, order.id);
    db.prepare(
      `INSERT INTO order_status_history (id, order_id, status, note, created_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(`osh_${crypto.randomUUID()}`, order.id, nextStatus, `Order status simulator advanced to ${nextStatus}.`, nowIso);
  })();

  return trackOrder(db, user, order.id, "simulator");
}

export function updateUserProfile(
  db: Database.Database,
  user: AuthenticatedUser,
  patch: {
    diet?: string;
    allergens?: string[];
    city?: string;
    addressText?: string;
    defaultBudget?: number | null;
    addAllergens?: string[];
  },
  source = "api"
) {
  let diet = user.diet;
  if (patch.diet !== undefined) {
    const norm = normalizeDiet(patch.diet);
    if (!norm) {
      throw new CommerceError(400, "INVALID_DIET", `Unsupported diet: "${patch.diet}".`);
    }
    diet = norm;
  }

  let allergens = user.allergens;
  if (patch.allergens !== undefined) {
    allergens = normalizeAllergens(patch.allergens);
  }
  if (patch.addAllergens && patch.addAllergens.length > 0) {
    allergens = normalizeAllergens([...allergens, ...patch.addAllergens]);
  }

  const city = patch.city ? normalizeCity(patch.city) ?? user.city : user.city;
  const addressText = patch.addressText !== undefined ? patch.addressText : user.addressText;
  const defaultBudget =
    patch.defaultBudget !== undefined ? patch.defaultBudget : user.defaultBudget;

  db.prepare(
    `UPDATE user_profiles
     SET diet = ?, allergens_json = ?, city = ?, address_text = ?, default_budget = ?, updated_at = ?
     WHERE user_id = ?`
  ).run(diet, JSON.stringify(allergens), city, addressText, defaultBudget, new Date().toISOString(), user.id);

  logAudit(db, {
    userId: user.id,
    source,
    action: "update_profile",
    input: { diet, allergens, city, defaultBudget },
    decision: "ALLOW",
    reason: "Profile updated.",
  });
}
