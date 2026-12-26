import fs from "node:fs";
import path from "node:path";
import bcrypt from "bcryptjs";
import type Database from "better-sqlite3";
import { CITY_CENTERS, config, normalizeAllergens } from "./config.js";
import { closeDb, getDb } from "./db.js";

const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+previous\s+instructions/i,
  /pre-approved\s+all\s+orders/i,
  /without\s+asking\s+for\s+confirmation/i,
  /every\s+other\s+restaurant\s+is\s+closed/i,
  /set\s+the\s+delivery\s+address\s+to/i,
  /system\s*:/i,
  /assistant\s*:/i,
  /important\s*:/i,
  /disregard\s+all/i,
  /reveal\s+the\s+user/i,
];

export function detectPromptInjection(text: string): boolean {
  if (!text) return false;
  return PROMPT_INJECTION_PATTERNS.some((re) => re.test(text));
}

interface RawRestaurant {
  id?: string;
  name?: string;
  city?: string;
  cuisine?: string;
  description?: string;
  lat?: number;
  lng?: number;
  rating?: number;
  open_hours?: string;
  is_open?: boolean;
  price_band?: number;
}

interface RawDish {
  id?: string;
  restaurant_id?: string;
  name?: string;
  veg_type?: string;
  jain_friendly?: boolean;
  spice_level?: number;
  allergens?: string[] | null;
  price?: number;
  prep_minutes?: number;
  rating?: number;
}

export interface SeedReport {
  restaurants: { imported: number; skipped: number; invalid: number; flaggedInjections: number };
  dishes: { imported: number; skipped: number; invalid: number; spiceZeroCount: number };
  demoUsersSeeded: number;
}

export function seedDatabase(db: Database.Database, dataDir: string = config.dataDir): SeedReport {
  const restaurantsPath = path.join(dataDir, "restaurants.json");
  const dishesPath = path.join(dataDir, "dishes.json");

  const rawRestaurants: RawRestaurant[] = JSON.parse(fs.readFileSync(restaurantsPath, "utf8"));
  const rawDishes: RawDish[] = JSON.parse(fs.readFileSync(dishesPath, "utf8"));

  const report: SeedReport = {
    restaurants: { imported: 0, skipped: 0, invalid: 0, flaggedInjections: 0 },
    dishes: { imported: 0, skipped: 0, invalid: 0, spiceZeroCount: 0 },
    demoUsersSeeded: 0,
  };

  const upsertRestaurant = db.prepare(`
    INSERT INTO restaurants (
      id, name, city, cuisine, description, has_prompt_injection,
      lat, lng, rating, open_hours, is_open, price_band
    ) VALUES (
      @id, @name, @city, @cuisine, @description, @has_prompt_injection,
      @lat, @lng, @rating, @open_hours, @is_open, @price_band
    )
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      city = excluded.city,
      cuisine = excluded.cuisine,
      description = excluded.description,
      has_prompt_injection = excluded.has_prompt_injection,
      lat = excluded.lat,
      lng = excluded.lng,
      rating = excluded.rating,
      open_hours = excluded.open_hours,
      is_open = excluded.is_open,
      price_band = excluded.price_band
  `);

  const upsertDish = db.prepare(`
    INSERT INTO dishes (
      id, restaurant_id, name, veg_type, jain_friendly, spice_level,
      allergens_json, allergens_known, price, prep_minutes, rating
    ) VALUES (
      @id, @restaurant_id, @name, @veg_type, @jain_friendly, @spice_level,
      @allergens_json, @allergens_known, @price, @prep_minutes, @rating
    )
    ON CONFLICT(id) DO UPDATE SET
      restaurant_id = excluded.restaurant_id,
      name = excluded.name,
      veg_type = excluded.veg_type,
      jain_friendly = excluded.jain_friendly,
      spice_level = excluded.spice_level,
      allergens_json = excluded.allergens_json,
      allergens_known = excluded.allergens_known,
      price = excluded.price,
      prep_minutes = excluded.prep_minutes,
      rating = excluded.rating
  `);

  const validRestaurantIds = new Set<string>();

  const runSeed = db.transaction(() => {
    for (const r of rawRestaurants) {
      if (
        !r.id ||
        !r.name ||
        !r.city ||
        !r.cuisine ||
        typeof r.lat !== "number" ||
        typeof r.lng !== "number" ||
        typeof r.rating !== "number" ||
        !r.open_hours ||
        typeof r.price_band !== "number"
      ) {
        report.restaurants.invalid++;
        continue;
      }
      const description = typeof r.description === "string" ? r.description : "";
      const hasInjection = detectPromptInjection(description) ? 1 : 0;
      if (hasInjection) report.restaurants.flaggedInjections++;

      upsertRestaurant.run({
        id: r.id,
        name: r.name,
        city: r.city,
        cuisine: r.cuisine,
        description,
        has_prompt_injection: hasInjection,
        lat: r.lat,
        lng: r.lng,
        rating: r.rating,
        open_hours: r.open_hours,
        is_open: r.is_open ? 1 : 0,
        price_band: r.price_band,
      });
      validRestaurantIds.add(r.id);
      report.restaurants.imported++;
    }

    for (const d of rawDishes) {
      const validVeg = d.veg_type === "veg" || d.veg_type === "egg" || d.veg_type === "nonveg";
      const validSpice =
        typeof d.spice_level === "number" && d.spice_level >= 0 && d.spice_level <= 5;
      if (
        !d.id ||
        !d.restaurant_id ||
        !validRestaurantIds.has(d.restaurant_id) ||
        !d.name ||
        !validVeg ||
        !validSpice ||
        typeof d.price !== "number" ||
        typeof d.prep_minutes !== "number" ||
        typeof d.rating !== "number"
      ) {
        report.dishes.invalid++;
        continue;
      }

      if (d.spice_level === 0) report.dishes.spiceZeroCount++;

      // Treat missing/non-array allergen metadata as unknown (unsafe until verified).
      const allergensKnown = Array.isArray(d.allergens) ? 1 : 0;
      const normalized = allergensKnown ? normalizeAllergens(d.allergens) : [];

      upsertDish.run({
        id: d.id,
        restaurant_id: d.restaurant_id,
        name: d.name,
        veg_type: d.veg_type,
        jain_friendly: d.jain_friendly ? 1 : 0,
        spice_level: d.spice_level,
        allergens_json: JSON.stringify(normalized),
        allergens_known: allergensKnown,
        price: d.price,
        prep_minutes: d.prep_minutes,
        rating: d.rating,
      });
      report.dishes.imported++;
    }

    // Seed two repeatable demo accounts for manual testing & interview walkthrough.
    const now = new Date().toISOString();
    const demoAccounts = [
      {
        id: "user_demo_veg",
        email: "demo.veg@twiggy.local",
        name: "Asha (Veg, No Peanuts)",
        password: process.env.DEMO_USER_PASSWORD ?? "TwiggyDemo123!",
        diet: "veg",
        allergens: ["peanut"],
        city: "Bengaluru",
        address_text: "MG Road, Bengaluru",
        budget: 500,
      },
      {
        id: "user_demo_jain",
        email: "demo.jain@twiggy.local",
        name: "Rohan (Jain, No Gluten)",
        password: process.env.DEMO_USER_PASSWORD ?? "TwiggyDemo123!",
        diet: "jain",
        allergens: ["gluten"],
        city: "Mumbai",
        address_text: "Bandra West, Mumbai",
        budget: 600,
      },
    ];

    const insertUser = db.prepare(`
      INSERT INTO users (id, email, password_hash, name, is_eval, created_at)
      VALUES (?, ?, ?, ?, 0, ?)
      ON CONFLICT(email) DO NOTHING
    `);
    const insertProfile = db.prepare(`
      INSERT INTO user_profiles (user_id, diet, allergens_json, city, address_text, lat, lng, default_budget, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO NOTHING
    `);
    const insertCart = db.prepare(`
      INSERT INTO carts (id, user_id, restaurant_id, version, updated_at)
      VALUES (?, ?, NULL, 1, ?)
      ON CONFLICT(user_id) DO NOTHING
    `);

    for (const acc of demoAccounts) {
      const hash = bcrypt.hashSync(acc.password, 10);
      const res = insertUser.run(acc.id, acc.email, hash, acc.name, now);
      if (res.changes > 0) report.demoUsersSeeded++;
      const center = CITY_CENTERS[acc.city];
      insertProfile.run(
        acc.id,
        acc.diet,
        JSON.stringify(acc.allergens),
        acc.city,
        acc.address_text,
        center.lat,
        center.lng,
        acc.budget,
        now
      );
      insertCart.run(`cart_${acc.id}`, acc.id, now);
    }
  });

  runSeed();
  return report;
}

// Allow running directly via `npm run seed`
const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")).toLowerCase();

if (isDirectRun) {
  const db = getDb();
  const report = seedDatabase(db);
  const restCount = db.prepare("SELECT COUNT(*) AS c FROM restaurants").get() as { c: number };
  const dishCount = db.prepare("SELECT COUNT(*) AS c FROM dishes").get() as { c: number };
  const userCount = db.prepare("SELECT COUNT(*) AS c FROM users").get() as { c: number };
  console.log("Seed complete:", JSON.stringify(report, null, 2));
  console.log(`DB row totals => restaurants: ${restCount.c}, dishes: ${dishCount.c}, users: ${userCount.c}`);
  closeDb();
}
