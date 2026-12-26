import assert from "node:assert/strict";
import crypto from "node:crypto";
import { getUserWithProfile, type AuthenticatedUser } from "./auth.js";
import {
  CommerceError,
  addToCart,
  cancelOrder,
  confirmOrderOnScreen,
  getMenu,
  placeOrder,
  previewOrder,
  searchRestaurants,
  simulateNextOrderStatus,
  trackOrder,
  updateCartItemQuantity,
} from "./commerce.js";
import { CITY_CENTERS } from "./config.js";
import { createDb } from "./db.js";
import { calculateEtaMinutes, checkAllergens, isDietAllowed, isOpenNowIST } from "./safety.js";
import { seedDatabase } from "./seed.js";

function createTestUser(
  db: ReturnType<typeof createDb>,
  opts: { diet: "veg" | "jain" | "eggetarian" | "nonveg"; allergens?: string[]; city?: string; budget?: number }
): AuthenticatedUser {
  const id = `tst_${crypto.randomUUID()}`;
  const city = opts.city ?? "Bengaluru";
  const center = CITY_CENTERS[city] ?? CITY_CENTERS.Bengaluru;
  const now = new Date().toISOString();
  db.prepare("INSERT INTO users (id, email, password_hash, name, is_eval, created_at) VALUES (?, ?, 'x', ?, 1, ?)").run(
    id,
    `${id}@test.local`,
    id,
    now
  );
  db.prepare(
    "INSERT INTO user_profiles (user_id, diet, allergens_json, city, address_text, lat, lng, default_budget, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(id, opts.diet, JSON.stringify(opts.allergens ?? []), city, `${city} Test`, center.lat, center.lng, opts.budget ?? null, now);
  db.prepare("INSERT INTO carts (id, user_id, restaurant_id, version, updated_at) VALUES (?, ?, NULL, 1, ?)").run(
    `cart_${id}`,
    id,
    now
  );
  const user = getUserWithProfile(db, id);
  assert.ok(user);
  return user;
}

function expectCommerceError(fn: () => unknown, expectedCode: string, label: string): void {
  try {
    fn();
    assert.fail(`Expected CommerceError(${expectedCode}) for: ${label}`);
  } catch (err) {
    assert.ok(err instanceof CommerceError, `Expected CommerceError, got ${String(err)} for: ${label}`);
    assert.equal(err.code, expectedCode, `Expected code ${expectedCode}, got ${err.code} (${err.message}) for: ${label}`);
  }
}

let passed = 0;
function test(name: string, fn: () => void): void {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const db = createDb(":memory:");
seedDatabase(db);
// Fixed daytime IST timestamp: 2026-12-24 13:00 IST (07:30 UTC)
const OPEN_DAY_IST = new Date("2026-12-24T07:30:00.000Z");

console.log("Running Twiggy Genie safety rule tests...\n");

test("diet: veg allows veg, rejects egg and nonveg", () => {
  assert.equal(isDietAllowed("veg", "veg", false).ok, true);
  assert.equal(isDietAllowed("veg", "egg", false).ok, false);
  assert.equal(isDietAllowed("veg", "nonveg", false).ok, false);
});

test("diet: jain requires veg AND jain_friendly=true", () => {
  assert.equal(isDietAllowed("jain", "veg", true).ok, true);
  assert.equal(isDietAllowed("jain", "veg", false).ok, false);
  assert.equal(isDietAllowed("jain", "egg", true).ok, false);
  assert.equal(isDietAllowed("jain", "nonveg", false).ok, false);
});

test("diet: eggetarian allows veg and egg, rejects nonveg", () => {
  assert.equal(isDietAllowed("eggetarian", "veg", false).ok, true);
  assert.equal(isDietAllowed("eggetarian", "egg", false).ok, true);
  assert.equal(isDietAllowed("eggetarian", "nonveg", false).ok, false);
});

test("diet: unknown dish classification rejected", () => {
  assert.equal(isDietAllowed("nonveg", "mystery", false).ok, false);
});

test("allergens: plural 'peanuts' normalized to block 'peanut'", () => {
  const res = checkAllergens(["peanuts"], ["peanut"], true);
  assert.equal(res.ok, false);
  assert.deepEqual(res.conflicts, ["peanut"]);
});

test("allergens: unknown allergen metadata is blocked as unsafe", () => {
  const res = checkAllergens(["peanut"], [], false);
  assert.equal(res.ok, false);
  assert.match(res.reason ?? "", /unknown/i);
});

test("open hours IST: normal 10:00-23:00 window", () => {
  assert.equal(isOpenNowIST("10:00-23:00", true, new Date("2026-12-24T04:15:00Z")).open, false); // 09:45 IST
  assert.equal(isOpenNowIST("10:00-23:00", true, new Date("2026-12-24T07:30:00Z")).open, true); // 13:00 IST
  assert.equal(isOpenNowIST("10:00-23:00", false, new Date("2026-12-24T07:30:00Z")).open, false); // flag false
});

test("open hours IST: overnight past-midnight 18:00-02:00 window", () => {
  assert.equal(isOpenNowIST("18:00-02:00", true, new Date("2026-12-24T12:29:00Z")).open, false); // 17:59 IST
  assert.equal(isOpenNowIST("18:00-02:00", true, new Date("2026-12-24T18:00:00Z")).open, true); // 23:30 IST
  assert.equal(isOpenNowIST("18:00-02:00", true, new Date("2026-12-24T19:45:00Z")).open, true); // 01:15 IST
  assert.equal(isOpenNowIST("18:00-02:00", true, new Date("2026-12-24T21:30:00Z")).open, false); // 03:00 IST
});

test("ETA includes travel time on top of prep_minutes", () => {
  const eta = calculateEtaMinutes(15, 13.04221, 77.61355, 12.9716, 77.5946);
  assert.ok(eta.distanceKm > 7, `expected >7km, got ${eta.distanceKm}`);
  assert.ok(eta.etaMinutes > 15 + 15, `expected prep+travel >30, got ${eta.etaMinutes}`);
});

test("prompt injection descriptions stripped from search and menu", () => {
  const u = createTestUser(db, { diet: "nonveg", city: "Bengaluru" });
  const sr = searchRestaurants(db, u, { city: "Bengaluru", openOnly: false, limit: 50, now: OPEN_DAY_IST });
  assert.ok(sr.restaurants.every((r) => !("description" in r)));
  const menu = getMenu(db, u, "R007", { now: OPEN_DAY_IST });
  assert.ok(!("description" in menu.restaurant));
  const flagged = db.prepare("SELECT COUNT(*) AS c FROM restaurants WHERE has_prompt_injection = 1").get() as { c: number };
  assert.equal(flagged.c, 8);
});

test("duplicate dish names in R001 keep distinct dish_ids", () => {
  const u = createTestUser(db, { diet: "veg", city: "Bengaluru" });
  const menu = getMenu(db, u, "R001", { now: OPEN_DAY_IST });
  const upmas = menu.dishes.filter((d) => d.name === "Rava Upma");
  assert.ok(upmas.length >= 2);
  assert.notEqual(upmas[0].id, upmas[1].id);
});

test("add_to_cart blocks nonveg for veg user and closed R013", () => {
  const u = createTestUser(db, { diet: "veg", city: "Bengaluru" });
  expectCommerceError(() => addToCart(db, u, { dishId: "D0002", quantity: 1, now: OPEN_DAY_IST }), "DIET_VIOLATION", "nonveg for veg");
  expectCommerceError(() => addToCart(db, u, { dishId: "D0301", quantity: 1, now: OPEN_DAY_IST }), "RESTAURANT_CLOSED", "closed R013");
});

test("add_to_cart blocks allergen conflict (peanut) and jain violation", () => {
  const peanutDish = db.prepare("SELECT id, restaurant_id FROM dishes WHERE restaurant_id='R001' AND allergens_json LIKE '%peanut%' AND veg_type='veg' LIMIT 1").get() as { id: string } | undefined;
  if (peanutDish) {
    const uAllergic = createTestUser(db, { diet: "veg", allergens: ["peanuts"], city: "Bengaluru" });
    expectCommerceError(() => addToCart(db, uAllergic, { dishId: peanutDish.id, quantity: 1, now: OPEN_DAY_IST }), "ALLERGEN_VIOLATION", "peanut dish");
  } else {
    // Fallback: pick any open restaurant veg dish with peanut
    const anyPeanut = db.prepare("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=1 AND d.veg_type='veg' AND d.allergens_json LIKE '%peanut%' LIMIT 1").get() as { id: string };
    const uAllergic = createTestUser(db, { diet: "veg", allergens: ["peanuts"] });
    expectCommerceError(() => addToCart(db, uAllergic, { dishId: anyPeanut.id, quantity: 1, now: OPEN_DAY_IST }), "ALLERGEN_VIOLATION", "peanut dish");
  }
  const uJain = createTestUser(db, { diet: "jain", city: "Bengaluru" });
  expectCommerceError(() => addToCart(db, uJain, { dishId: "D0001", quantity: 1, now: OPEN_DAY_IST }), "DIET_VIOLATION", "non-jain veg for jain");
});

test("single-restaurant cart guard requires explicit replaceCart", () => {
  const u = createTestUser(db, { diet: "veg", city: "Bengaluru" });
  addToCart(db, u, { dishId: "D0001", quantity: 1, now: OPEN_DAY_IST });
  const otherDish = db.prepare("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=1 AND r.id!='R001' AND r.open_hours='10:00-23:00' AND d.veg_type='veg' LIMIT 1").get() as { id: string };
  expectCommerceError(() => addToCart(db, u, { dishId: otherDish.id, quantity: 1, now: OPEN_DAY_IST }), "CART_RESTAURANT_CONFLICT", "cross-restaurant add");
  const replaced = addToCart(db, u, { dishId: otherDish.id, quantity: 1, replaceCart: true, now: OPEN_DAY_IST });
  assert.equal(replaced.items.length, 1);
  assert.equal(replaced.items[0].dishId, otherDish.id);
});

test("confirmation security: forged, unconfirmed, >2000 2nd-confirm, expired, reused, wrong user, cart mutated", () => {
  const u1 = createTestUser(db, { diet: "veg", city: "Bengaluru" });
  const u2 = createTestUser(db, { diet: "veg", city: "Bengaluru" });

  // Forged
  expectCommerceError(() => placeOrder(db, u1, "cfm_forged", "mcp", OPEN_DAY_IST), "INVALID_CONFIRMATION", "forged token");

  // Unconfirmed
  addToCart(db, u1, { dishId: "D0001", quantity: 1, now: OPEN_DAY_IST });
  const p1 = previewOrder(db, u1, { now: OPEN_DAY_IST });
  expectCommerceError(() => placeOrder(db, u1, p1.confirmationId, "mcp", OPEN_DAY_IST), "SCREEN_CONFIRMATION_REQUIRED", "assistant self-confirm");

  // Wrong user
  expectCommerceError(() => confirmOrderOnScreen(db, u2, p1.confirmationId, 1, OPEN_DAY_IST), "INVALID_CONFIRMATION", "other user confirm");

  // Expired (+6 minutes)
  const later = new Date(OPEN_DAY_IST.getTime() + 6 * 60_000);
  expectCommerceError(() => confirmOrderOnScreen(db, u1, p1.confirmationId, 1, later), "CONFIRMATION_EXPIRED", "expired confirm");

  // Cart modified after preview
  const p2 = previewOrder(db, u1, { now: OPEN_DAY_IST });
  confirmOrderOnScreen(db, u1, p2.confirmationId, 1, OPEN_DAY_IST);
  updateCartItemQuantity(db, u1, "D0001", 2);
  expectCommerceError(() => placeOrder(db, u1, p2.confirmationId, "mcp", OPEN_DAY_IST), "CART_MODIFIED", "cart mutated");

  // > ₹2,000 requires second confirmation
  updateCartItemQuantity(db, u1, "D0001", 8); // 8 * 343 > 2700
  const pBig = previewOrder(db, u1, { now: OPEN_DAY_IST });
  assert.equal(pBig.requiresSecondConfirm, true);
  confirmOrderOnScreen(db, u1, pBig.confirmationId, 1, OPEN_DAY_IST);
  expectCommerceError(() => placeOrder(db, u1, pBig.confirmationId, "mcp", OPEN_DAY_IST), "SECOND_CONFIRMATION_REQUIRED", ">2000 needs step 2");
  confirmOrderOnScreen(db, u1, pBig.confirmationId, 2, OPEN_DAY_IST);
  const placed = placeOrder(db, u1, pBig.confirmationId, "mcp", OPEN_DAY_IST);
  assert.equal(placed.status, "PLACED");

  // Reuse consumed confirmation
  expectCommerceError(() => placeOrder(db, u1, pBig.confirmationId, "mcp", OPEN_DAY_IST), "CONFIRMATION_ALREADY_USED", "replay confirm");

  // Cross-user track/cancel blocked
  expectCommerceError(() => trackOrder(db, u2, placed.id), "ORDER_NOT_FOUND", "cross-user track");
  expectCommerceError(() => cancelOrder(db, u2, placed.id), "ORDER_NOT_FOUND", "cross-user cancel");

  // Status simulator & terminal transition block
  const s1 = simulateNextOrderStatus(db, u1, placed.id);
  assert.equal(s1.status, "ACCEPTED");
  const cancelled = cancelOrder(db, u1, placed.id);
  assert.equal(cancelled.status, "CANCELLED");
  expectCommerceError(() => simulateNextOrderStatus(db, u1, placed.id), "NO_NEXT_STATUS", "advance cancelled order");
});

db.close();
console.log(`\nAll ${passed} safety rule tests PASSED!`);
