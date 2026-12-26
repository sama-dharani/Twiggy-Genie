import dotenv from "dotenv";
import path from "node:path";

dotenv.config();

export interface Coordinates {
  lat: number;
  lng: number;
}

/**
 * Default city-center coordinates used to compute deterministic delivery ETAs
 * when a user has not supplied a specific lat/lng delivery address.
 */
export const CITY_CENTERS: Record<string, Coordinates> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
};

export const SUPPORTED_CITIES = Object.keys(CITY_CENTERS);

/**
 * Canonical allergen normalization map.
 * The dataset uses singular keys (e.g. "peanut", "tree_nut", "egg"),
 * while users and API callers often pass plurals ("peanuts", "tree nuts", "eggs").
 */
const ALLERGEN_ALIASES: Record<string, string> = {
  peanut: "peanut",
  peanuts: "peanut",
  groundnut: "peanut",
  groundnuts: "peanut",
  tree_nut: "tree_nut",
  "tree nut": "tree_nut",
  "tree nuts": "tree_nut",
  tree_nuts: "tree_nut",
  nut: "tree_nut",
  nuts: "tree_nut",
  almond: "tree_nut",
  almonds: "tree_nut",
  cashew: "tree_nut",
  cashews: "tree_nut",
  dairy: "dairy",
  milk: "dairy",
  lactose: "dairy",
  egg: "egg",
  eggs: "egg",
  gluten: "gluten",
  wheat: "gluten",
  soy: "soy",
  soya: "soy",
  soybean: "soy",
  shellfish: "shellfish",
  prawn: "shellfish",
  prawns: "shellfish",
  shrimp: "shellfish",
  crab: "shellfish",
  lobster: "shellfish",
};

export function normalizeAllergen(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/\s+/g, " ");
  if (ALLERGEN_ALIASES[cleaned]) return ALLERGEN_ALIASES[cleaned];
  const underscored = cleaned.replace(/[\s-]+/g, "_");
  if (ALLERGEN_ALIASES[underscored]) return ALLERGEN_ALIASES[underscored];
  return underscored;
}

export function normalizeAllergens(list: string[] | null | undefined): string[] {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map(normalizeAllergen).filter(Boolean))];
}

export function normalizeCity(city: string | null | undefined): string | null {
  if (!city) return null;
  const target = city.trim().toLowerCase();
  const match = SUPPORTED_CITIES.find((c) => c.toLowerCase() === target);
  return match ?? city.trim();
}

export const SUPPORTED_DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type UserDiet = (typeof SUPPORTED_DIETS)[number];

export function normalizeDiet(diet: string | null | undefined): UserDiet | null {
  if (!diet) return null;
  const cleaned = diet.trim().toLowerCase();
  if (cleaned === "veg" || cleaned === "vegetarian") return "veg";
  if (cleaned === "jain") return "jain";
  if (cleaned === "eggetarian" || cleaned === "egg") return "eggetarian";
  if (cleaned === "nonveg" || cleaned === "non-veg" || cleaned === "non_veg") return "nonveg";
  return null;
}

export const config = {
  port: Number(process.env.PORT ?? 3000),
  nodeEnv: process.env.NODE_ENV ?? "development",
  databasePath: path.resolve(process.env.DATABASE_PATH ?? "./twiggy.db"),
  dataDir: path.resolve(process.env.DATA_DIR ?? "./data"),
  jwtSecret:
    process.env.JWT_SECRET ??
    (process.env.NODE_ENV === "production"
      ? (() => {
          throw new Error("JWT_SECRET must be set in production");
        })()
      : "twiggy-dev-secret-change-in-production"),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? "24h",
  allowedOrigins: process.env.ALLOWED_ORIGINS ?? "*",
  geminiApiKey: process.env.GEMINI_API_KEY ?? "",
  geminiModel: process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite",
  chatRateLimitWindowMs: Number(process.env.CHAT_RATE_LIMIT_WINDOW_MS ?? 60_000),
  chatRateLimitMax: Number(process.env.CHAT_RATE_LIMIT_MAX ?? 30),
  // Pricing & order policy constants
  deliveryFeeRupees: 29,
  taxRate: 0.05, // 5% GST
  secondConfirmThresholdRupees: 2000,
  confirmationTtlMinutes: 5,
  // ETA travel calculation assumptions (documented in ARCHITECTURE.md)
  avgSpeedKmh: 22,
  pickupBufferMinutes: 4,
};
