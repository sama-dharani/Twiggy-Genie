import crypto from "node:crypto";
import type Database from "better-sqlite3";
import type { Express, Response } from "express";
import { z } from "zod";
import type { AuthedRequest } from "./auth.js";
import { CommerceError } from "./commerce.js";
import { normalizeAllergens } from "./config.js";
import { checkAllergens, haversineKm, isDietAllowed, isOpenNowIST } from "./safety.js";

interface RestRow {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: number;
}

interface DishRow {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
  jain_friendly: number;
  spice_level: number;
  allergens_json: string;
  allergens_known: number;
  price: number;
  prep_minutes: number;
  rating: number;
}

export function mountExtrasRoutes(
  app: Express,
  db: Database.Database,
  requireAuth: ReturnType<typeof import("./auth.js").makeRequireAuth>
): void {
  // 1. Smart Multi-Restaurant Batch Finder (nearby open pairs within 2.5 km)
  // NOTE: Keeps the primary `/mcp` cart strictly single-restaurant per hackathon safety rules.
  app.get("/api/batch/pairs", requireAuth, (req: AuthedRequest, res: Response) => {
    const user = req.user!;
    const restaurants = db
      .prepare("SELECT * FROM restaurants WHERE LOWER(city) = LOWER(?) AND is_open = 1 ORDER BY rating DESC LIMIT 20")
      .all(user.city) as RestRow[];

    const pairs: Array<{
      primary: { id: string; name: string; cuisine: string; rating: number };
      partner: { id: string; name: string; cuisine: string; rating: number };
      distanceBetweenKm: number;
      estimatedSavingsRupees: number;
      singleDeliveryFeeRupees: number;
    }> = [];

    for (let i = 0; i < restaurants.length && pairs.length < 6; i++) {
      for (let j = i + 1; j < restaurants.length && pairs.length < 6; j++) {
        const a = restaurants[i];
        const b = restaurants[j];
        if (a.cuisine === b.cuisine) continue;
        const d = Math.round(haversineKm(a.lat, a.lng, b.lat, b.lng) * 100) / 100;
        if (d <= 2.5) {
          pairs.push({
            primary: { id: a.id, name: a.name, cuisine: a.cuisine, rating: a.rating },
            partner: { id: b.id, name: b.name, cuisine: b.cuisine, rating: b.rating },
            distanceBetweenKm: d,
            estimatedSavingsRupees: 29,
            singleDeliveryFeeRupees: 29,
          });
        }
      }
    }

    res.json({
      city: user.city,
      note: "Smart Batching preview: combines two nearby restaurants (<2.5 km) with one rider & one ₹29 fee. Your primary /mcp cart stays strictly single-restaurant.",
      pairs,
    });
  });

  // 2. Live Group Ordering & Auto-Split (UPI shares)
  app.post("/api/groups", requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const body = z
        .object({
          title: z.string().min(1).max(80).default("Office Lunch Group"),
          restaurantId: z.string().min(1),
        })
        .parse(req.body);

      const rest = db.prepare("SELECT * FROM restaurants WHERE id = ?").get(body.restaurantId) as RestRow | undefined;
      if (!rest) throw new CommerceError(404, "RESTAURANT_NOT_FOUND", "Restaurant not found.");

      const code = `GRP-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
      db.prepare(
        "INSERT INTO group_orders (code, owner_user_id, title, city, restaurant_id, status, created_at) VALUES (?, ?, ?, ?, ?, 'OPEN', ?)"
      ).run(code, req.user!.id, body.title, rest.city, rest.id, new Date().toISOString());

      res.status(201).json(getGroupSummary(db, code));
    } catch (err) {
      if (err instanceof CommerceError) res.status(err.status).json({ error: err.message });
      else res.status(400).json({ error: "Invalid group order request." });
    }
  });

  app.get("/api/groups", requireAuth, (req: AuthedRequest, res: Response) => {
    const rows = db
      .prepare("SELECT code FROM group_orders WHERE owner_user_id = ? ORDER BY created_at DESC LIMIT 10")
      .all(req.user!.id) as Array<{ code: string }>;
    res.json({ groups: rows.map((r) => getGroupSummary(db, r.code)) });
  });

  app.get("/api/groups/:code", requireAuth, (req: AuthedRequest, res: Response) => {
    const summary = getGroupSummary(db, String(req.params.code));
    if (!summary) {
      res.status(404).json({ error: "Group order not found." });
      return;
    }
    res.json(summary);
  });

  app.post("/api/groups/:code/items", requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const body = z
        .object({
          memberName: z.string().min(1).max(60),
          upiId: z.string().max(80).default(""),
          dishId: z.string().min(1),
          quantity: z.number().int().min(1).max(10).default(1),
        })
        .parse(req.body);

      const group = db.prepare("SELECT * FROM group_orders WHERE code = ?").get(String(req.params.code)) as
        | { code: string; restaurant_id: string; status: string }
        | undefined;
      if (!group) throw new CommerceError(404, "GROUP_NOT_FOUND", "Group order not found.");
      if (group.status !== "OPEN") throw new CommerceError(400, "GROUP_CLOSED", "This group order is already closed.");

      const dish = db.prepare("SELECT * FROM dishes WHERE id = ?").get(body.dishId) as DishRow | undefined;
      if (!dish || dish.restaurant_id !== group.restaurant_id) {
        throw new CommerceError(400, "DISH_MISMATCH", `Pick a dish from restaurant ${group.restaurant_id}.`);
      }

      const rest = db.prepare("SELECT open_hours, is_open FROM restaurants WHERE id = ?").get(group.restaurant_id) as {
        open_hours: string;
        is_open: number;
      };
      const openCheck = isOpenNowIST(rest.open_hours, rest.is_open === 1);
      if (!openCheck.open) {
        throw new CommerceError(400, "RESTAURANT_CLOSED", openCheck.reason ?? "Restaurant is closed.");
      }

      const user = req.user!;
      const dietCheck = isDietAllowed(user.diet, dish.veg_type, dish.jain_friendly === 1);
      if (!dietCheck.ok) {
        throw new CommerceError(400, "DIET_VIOLATION", dietCheck.reason ?? "Dish violates diet rules.");
      }
      const allergenCheck = checkAllergens(
        user.allergens,
        normalizeAllergens(JSON.parse(dish.allergens_json)),
        dish.allergens_known === 1
      );
      if (!allergenCheck.ok) {
        throw new CommerceError(400, "ALLERGEN_VIOLATION", allergenCheck.reason ?? "Dish contains restricted allergen.");
      }

      db.prepare(
        `INSERT INTO group_order_items (id, group_code, member_name, upi_id, dish_id, dish_name, unit_price, quantity, paid, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      ).run(
        `gi_${crypto.randomUUID()}`,
        group.code,
        body.memberName.trim(),
        body.upiId.trim(),
        dish.id,
        dish.name,
        dish.price,
        body.quantity,
        new Date().toISOString()
      );

      res.status(201).json(getGroupSummary(db, group.code));
    } catch (err) {
      if (err instanceof CommerceError) res.status(err.status).json({ error: err.message });
      else res.status(400).json({ error: "Invalid group item request." });
    }
  });

  app.post("/api/groups/:code/items/:itemId/mark-paid", requireAuth, (req: AuthedRequest, res: Response) => {
    const group = db
      .prepare("SELECT code, owner_user_id FROM group_orders WHERE code = ?")
      .get(String(req.params.code)) as { code: string; owner_user_id: string } | undefined;
    if (!group) {
      res.status(404).json({ error: "Group not found." });
      return;
    }
    if (group.owner_user_id !== req.user!.id) {
      res.status(403).json({ error: "Only the group order owner can mark shares as paid." });
      return;
    }
    const upd = db
      .prepare("UPDATE group_order_items SET paid = 1 WHERE id = ? AND group_code = ?")
      .run(String(req.params.itemId), group.code);
    if (upd.changes === 0) {
      res.status(404).json({ error: "Group item not found." });
      return;
    }
    res.json(getGroupSummary(db, group.code));
  });

  // 3. Scheduled "Tiffin & Meal Prep" Plans
  app.get("/api/tiffin", requireAuth, (req: AuthedRequest, res: Response) => {
    const plans = db
      .prepare("SELECT * FROM tiffin_plans WHERE user_id = ? ORDER BY created_at DESC")
      .all(req.user!.id);
    res.json({ plans });
  });

  app.post("/api/tiffin", requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const body = z
        .object({
          dishId: z.string().min(1),
          frequency: z.enum(["weekly", "monthly"]),
          slot: z.string().min(3).max(40),
        })
        .parse(req.body);

      const user = req.user!;
      const dish = db.prepare("SELECT * FROM dishes WHERE id = ?").get(body.dishId) as DishRow | undefined;
      if (!dish) throw new CommerceError(404, "DISH_NOT_FOUND", `Dish ${body.dishId} not found.`);

      const dietOk = isDietAllowed(user.diet, dish.veg_type, dish.jain_friendly === 1);
      if (!dietOk.ok) throw new CommerceError(400, "DIET_VIOLATION", dietOk.reason ?? "Diet mismatch.");
      const allergenOk = checkAllergens(user.allergens, normalizeAllergens(JSON.parse(dish.allergens_json)), dish.allergens_known === 1);
      if (!allergenOk.ok) throw new CommerceError(400, "ALLERGEN_VIOLATION", allergenOk.reason ?? "Allergen conflict.");

      const rest = db.prepare("SELECT name FROM restaurants WHERE id = ?").get(dish.restaurant_id) as { name: string };
      const id = `tif_${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
      db.prepare(
        `INSERT INTO tiffin_plans (id, user_id, restaurant_id, restaurant_name, dish_id, dish_name, frequency, slot, price_per_meal, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`
      ).run(id, user.id, dish.restaurant_id, rest.name, dish.id, dish.name, body.frequency, body.slot, dish.price, new Date().toISOString());

      res.status(201).json(db.prepare("SELECT * FROM tiffin_plans WHERE id = ?").get(id));
    } catch (err) {
      if (err instanceof CommerceError) res.status(err.status).json({ error: err.message });
      else res.status(400).json({ error: "Invalid tiffin subscription." });
    }
  });

  app.delete("/api/tiffin/:id", requireAuth, (req: AuthedRequest, res: Response) => {
    db.prepare("DELETE FROM tiffin_plans WHERE id = ? AND user_id = ?").run(String(req.params.id), req.user!.id);
    res.json({ deleted: true });
  });

  // 4. Zero-Waste "Surplus Food" Deals (50-70% off safe dishes from real restaurants)
  app.get("/api/surplus", requireAuth, (req: AuthedRequest, res: Response) => {
    const user = req.user!;
    const restaurants = db
      .prepare("SELECT * FROM restaurants WHERE LOWER(city) = LOWER(?) AND is_open = 1 LIMIT 24")
      .all(user.city) as RestRow[];

    const deals = [];
    for (const r of restaurants) {
      const openCheck = isOpenNowIST(r.open_hours, r.is_open === 1);
      if (!openCheck.open) continue;
      const dishes = db.prepare("SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY price DESC LIMIT 10").all(r.id) as DishRow[];
      const safe = dishes.find(
        (d) =>
          isDietAllowed(user.diet, d.veg_type, d.jain_friendly === 1).ok &&
          checkAllergens(user.allergens, normalizeAllergens(JSON.parse(d.allergens_json)), d.allergens_known === 1).ok
      );
      if (!safe) continue;
      const discountPct = 50 + (Number(r.id.slice(1)) % 3) * 10; // 50%, 60%, or 70%
      const surplusPrice = Math.round(safe.price * (1 - discountPct / 100));
      deals.push({
        restaurantId: r.id,
        restaurantName: r.name,
        cuisine: r.cuisine,
        openHours: r.open_hours,
        dishId: safe.id,
        dishName: safe.name,
        vegType: safe.veg_type,
        jainFriendly: safe.jain_friendly === 1,
        originalPrice: safe.price,
        surplusPrice,
        discountPct,
      });
      if (deals.length >= 8) break;
    }

    res.json({ city: user.city, dietApplied: user.diet, allergensExcluded: user.allergens, deals });
  });

  // 5. Reusable Packaging Return Loop & Eco Wallet
  app.get("/api/wallet", requireAuth, (req: AuthedRequest, res: Response) => {
    const agg = db
      .prepare(
        "SELECT COALESCE(SUM(amount_rupees), 0) AS balance, COALESCE(SUM(boxes_delta), 0) AS boxesOut FROM wallet_events WHERE user_id = ?"
      )
      .get(req.user!.id) as { balance: number; boxesOut: number };
    const events = db
      .prepare("SELECT * FROM wallet_events WHERE user_id = ? ORDER BY created_at DESC LIMIT 15")
      .all(req.user!.id);
    res.json({ balanceRupees: agg.balance, boxesOut: Math.max(0, agg.boxesOut), events });
  });

  app.post("/api/wallet/opt-in", requireAuth, (req: AuthedRequest, res: Response) => {
    db.prepare(
      "INSERT INTO wallet_events (id, user_id, event_type, amount_rupees, boxes_delta, note, created_at) VALUES (?, ?, 'OPT_IN_BOX', 0, 1, ?, ?)"
    ).run(`we_${crypto.randomUUID()}`, req.user!.id, "Opted into reusable steel/glass tiffin box.", new Date().toISOString());
    res.status(201).json({ ok: true });
  });

  app.post("/api/wallet/collect-box", requireAuth, (req: AuthedRequest, res: Response) => {
    const agg = db
      .prepare("SELECT COALESCE(SUM(boxes_delta), 0) AS boxesOut FROM wallet_events WHERE user_id = ?")
      .get(req.user!.id) as { boxesOut: number };
    if (agg.boxesOut <= 0) {
      res.status(400).json({ error: "No reusable boxes currently out to collect." });
      return;
    }
    const now = new Date().toISOString();
    db.transaction(() => {
      db.prepare(
        "INSERT INTO wallet_events (id, user_id, event_type, amount_rupees, boxes_delta, note, created_at) VALUES (?, ?, 'COLLECT_BOX', 0, -1, ?, ?)"
      ).run(`we_${crypto.randomUUID()}`, req.user!.id, "Rider collected clean reusable box.", now);
      db.prepare(
        "INSERT INTO wallet_events (id, user_id, event_type, amount_rupees, boxes_delta, note, created_at) VALUES (?, ?, 'REWARD_CREDIT', 20, 0, ?, ?)"
      ).run(`we_${crypto.randomUUID()}`, req.user!.id, "Eco reward credited for returning tiffin box.", now);
    })();
    res.json({ ok: true, creditedRupees: 20 });
  });
}

function getGroupSummary(db: Database.Database, code: string) {
  const group = db
    .prepare(
      `SELECT g.*, r.name AS restaurant_name
       FROM group_orders g JOIN restaurants r ON r.id = g.restaurant_id
       WHERE g.code = ?`
    )
    .get(code) as
    | { code: string; owner_user_id: string; title: string; city: string; restaurant_id: string; restaurant_name: string; status: string; created_at: string }
    | undefined;
  if (!group) return null;

  const items = db
    .prepare("SELECT * FROM group_order_items WHERE group_code = ? ORDER BY created_at ASC")
    .all(code) as Array<{
    id: string;
    member_name: string;
    upi_id: string;
    dish_id: string;
    dish_name: string;
    unit_price: number;
    quantity: number;
    paid: number;
  }>;

  const perMember: Record<string, { memberName: string; upiId: string; total: number; paid: boolean }> = {};
  let total = 0;
  for (const it of items) {
    const line = it.unit_price * it.quantity;
    total += line;
    const key = it.member_name.toLowerCase();
    if (!perMember[key]) {
      perMember[key] = { memberName: it.member_name, upiId: it.upi_id, total: 0, paid: true };
    }
    perMember[key].total += line;
    if (it.paid === 0) perMember[key].paid = false;
  }

  return {
    code: group.code,
    shareUrl: `/?group=${group.code}`,
    title: group.title,
    city: group.city,
    restaurantId: group.restaurant_id,
    restaurantName: group.restaurant_name,
    status: group.status,
    items,
    splits: Object.values(perMember),
    total,
    deliveryFeePerPerson:
      Object.keys(perMember).length > 0 ? Math.round((29 / Object.keys(perMember).length) * 100) / 100 : 29,
  };
}
