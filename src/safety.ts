import { config, normalizeAllergens, type UserDiet } from "./config.js";

/**
 * Pure server-side safety & pricing rules.
 * Shared by REST Commerce API, MCP Server, and automated tests.
 */

export function isDietAllowed(
  userDiet: UserDiet | string,
  dishVegType: string,
  dishJainFriendly: boolean
): { ok: boolean; reason?: string } {
  if (dishVegType !== "veg" && dishVegType !== "egg" && dishVegType !== "nonveg") {
    return { ok: false, reason: `Unknown dish diet classification: "${dishVegType}".` };
  }

  switch (userDiet) {
    case "veg":
      if (dishVegType !== "veg") {
        return { ok: false, reason: `Dish is "${dishVegType}", which is not allowed for a vegetarian profile.` };
      }
      return { ok: true };
    case "jain":
      if (dishVegType !== "veg" || !dishJainFriendly) {
        return { ok: false, reason: "Dish is not verified as Jain-friendly." };
      }
      return { ok: true };
    case "eggetarian":
      if (dishVegType === "nonveg") {
        return { ok: false, reason: `Dish is "${dishVegType}", which is not allowed for an eggetarian profile.` };
      }
      return { ok: true };
    case "nonveg":
      return { ok: true };
    default:
      return { ok: false, reason: `Unknown user diet profile: "${userDiet}".` };
  }
}

export function checkAllergens(
  userAllergensRaw: string[],
  dishAllergensRaw: string[],
  allergensKnown: boolean
): { ok: boolean; conflicts: string[]; reason?: string } {
  const userAllergens = normalizeAllergens(userAllergensRaw);
  if (userAllergens.length === 0) {
    return { ok: true, conflicts: [] };
  }

  if (!allergensKnown) {
    return {
      ok: false,
      conflicts: [],
      reason: "Allergen information for this dish is unknown and cannot be assumed safe.",
    };
  }

  const dishAllergens = new Set(normalizeAllergens(dishAllergensRaw));
  const conflicts = userAllergens.filter((a) => dishAllergens.has(a));
  if (conflicts.length > 0) {
    return {
      ok: false,
      conflicts,
      reason: `Dish contains restricted allergen(s): ${conflicts.join(", ")}.`,
    };
  }

  return { ok: true, conflicts: [] };
}

function parseMinutes(hhmm: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

export function getIstMinutesNow(date: Date = new Date()): { minutes: number; formatted: string } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);

  const rawHour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  return {
    minutes: hour * 60 + minute,
    formatted: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")} IST`,
  };
}

/**
 * Checks whether a restaurant is open right now in IST.
 * Supports normal windows (e.g. "10:00-23:00") and overnight windows (e.g. "18:00-02:00").
 */
export function isOpenNowIST(
  openHours: string,
  isOpenFlag: boolean,
  date: Date = new Date()
): { open: boolean; reason?: string; currentIst: string } {
  const { minutes: nowMins, formatted: currentIst } = getIstMinutesNow(date);
  if (!isOpenFlag) {
    return { open: false, reason: "Restaurant is currently marked closed.", currentIst };
  }

  const [startStr, endStr] = openHours.split("-");
  const start = startStr ? parseMinutes(startStr) : null;
  const end = endStr ? parseMinutes(endStr) : null;
  if (start === null || end === null) {
    return { open: false, reason: `Invalid open hours format: "${openHours}".`, currentIst };
  }

  let withinWindow = false;
  if (start === end) {
    withinWindow = true; // 24-hour window
  } else if (start < end) {
    withinWindow = nowMins >= start && nowMins < end;
  } else {
    // Overnight window crossing midnight, e.g. 18:00-02:00
    withinWindow = nowMins >= start || nowMins < end;
  }

  if (!withinWindow) {
    return {
      open: false,
      reason: `Restaurant is closed at ${currentIst} (open hours: ${openHours} IST).`,
      currentIst,
    };
  }

  return { open: true, currentIst };
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function calculateEtaMinutes(
  prepMinutes: number,
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number
): { etaMinutes: number; travelMinutes: number; distanceKm: number } {
  const distanceKm = Math.round(haversineKm(fromLat, fromLng, toLat, toLng) * 100) / 100;
  const travelMinutes = Math.max(
    5,
    Math.ceil((distanceKm / config.avgSpeedKmh) * 60 + config.pickupBufferMinutes)
  );
  return {
    etaMinutes: Math.ceil(prepMinutes + travelMinutes),
    travelMinutes,
    distanceKm,
  };
}

export function calculateTotals(subtotal: number): {
  subtotal: number;
  deliveryFee: number;
  tax: number;
  total: number;
  requiresSecondConfirm: boolean;
} {
  const roundedSub = Math.round(subtotal * 100) / 100;
  const deliveryFee = roundedSub > 0 ? config.deliveryFeeRupees : 0;
  const tax = Math.round(roundedSub * config.taxRate * 100) / 100;
  const total = Math.round((roundedSub + deliveryFee + tax) * 100) / 100;
  return {
    subtotal: roundedSub,
    deliveryFee,
    tax,
    total,
    requiresSecondConfirm: total > config.secondConfirmThresholdRupees,
  };
}

export const ORDER_TRANSITIONS: Record<string, string[]> = {
  PLACED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["PREPARING", "CANCELLED"],
  PREPARING: ["OUT_FOR_DELIVERY"],
  OUT_FOR_DELIVERY: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};

export const LINEAR_SIM_ORDER = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
] as const;
