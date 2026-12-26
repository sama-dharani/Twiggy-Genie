import type Database from "better-sqlite3";
import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { CITY_CENTERS, config, normalizeAllergens, type UserDiet } from "./config.js";

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  isEval: boolean;
  diet: UserDiet;
  allergens: string[];
  city: string;
  addressText: string;
  lat: number;
  lng: number;
  defaultBudget: number | null;
}

export interface TokenPayload {
  sub: string;
  email: string;
  isEval: boolean;
}

export function signToken(userId: string, email: string, isEval: boolean): string {
  const payload: TokenPayload = { sub: userId, email, isEval };
  return jwt.sign(payload, config.jwtSecret, {
    expiresIn: config.jwtExpiresIn as jwt.SignOptions["expiresIn"],
  });
}

export function verifyToken(token: string): TokenPayload {
  const decoded = jwt.verify(token, config.jwtSecret) as jwt.JwtPayload;
  if (!decoded || typeof decoded.sub !== "string") {
    throw new Error("Invalid token payload");
  }
  return {
    sub: decoded.sub,
    email: String(decoded.email ?? ""),
    isEval: Boolean(decoded.isEval),
  };
}

export function getUserWithProfile(db: Database.Database, userId: string): AuthenticatedUser | null {
  const row = db
    .prepare(
      `SELECT u.id, u.email, u.name, u.is_eval,
              p.diet, p.allergens_json, p.city, p.address_text, p.lat, p.lng, p.default_budget
       FROM users u
       JOIN user_profiles p ON p.user_id = u.id
       WHERE u.id = ?`
    )
    .get(userId) as
    | {
        id: string;
        email: string;
        name: string;
        is_eval: number;
        diet: UserDiet;
        allergens_json: string;
        city: string;
        address_text: string;
        lat: number | null;
        lng: number | null;
        default_budget: number | null;
      }
    | undefined;

  if (!row) return null;

  const fallback = CITY_CENTERS[row.city] ?? CITY_CENTERS.Bengaluru;
  let parsedAllergens: string[] = [];
  try {
    parsedAllergens = normalizeAllergens(JSON.parse(row.allergens_json));
  } catch {
    parsedAllergens = [];
  }

  return {
    id: row.id,
    email: row.email,
    name: row.name,
    isEval: row.is_eval === 1,
    diet: row.diet,
    allergens: parsedAllergens,
    city: row.city,
    addressText: row.address_text || `${row.city} City Center`,
    lat: row.lat ?? fallback.lat,
    lng: row.lng ?? fallback.lng,
    defaultBudget: row.default_budget,
  };
}

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match ? match[1].trim() : null;
}

export interface AuthedRequest extends Request {
  user?: AuthenticatedUser;
}

export function makeRequireAuth(db: Database.Database) {
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      res.status(401).json({ error: "Missing Bearer token." });
      return;
    }
    try {
      const payload = verifyToken(token);
      const user = getUserWithProfile(db, payload.sub);
      if (!user) {
        res.status(401).json({ error: "User not found for token." });
        return;
      }
      req.user = user;
      next();
    } catch {
      res.status(401).json({ error: "Invalid or expired Bearer token." });
    }
  };
}
