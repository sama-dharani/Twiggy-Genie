import path from "node:path";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import type Database from "better-sqlite3";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { runGenieChat, type ChatTurn } from "./agent.js";
import { type AuthedRequest, extractBearerToken, getUserWithProfile, makeRequireAuth, signToken } from "./auth.js";
import { makeMcpHandler } from "./mcp.js";
import {
  CommerceError,
  addToCart,
  cancelOrder,
  clearCart,
  confirmOrderOnScreen,
  getMenu,
  listOrders,
  logAudit,
  placeOrder,
  previewOrder,
  searchRestaurants,
  simulateNextOrderStatus,
  trackOrder,
  updateCartItemQuantity,
  updateUserProfile,
  viewCart,
} from "./commerce.js";
import {
  CITY_CENTERS,
  config,
  normalizeAllergens,
  normalizeCity,
  normalizeDiet,
} from "./config.js";
import { getDb } from "./db.js";
import { mountExtrasRoutes } from "./extras.js";
import { calculateEtaMinutes, checkAllergens, isDietAllowed, isOpenNowIST } from "./safety.js";
import { seedDatabase } from "./seed.js";

const evalTokenSchema = z.object({
  diet: z.string().min(1),
  allergens: z.array(z.string()).default([]),
  city: z.string().min(1).default("Bengaluru"),
  budget: z.number().positive().optional(),
  address_text: z.string().optional(),
  lat: z.number().optional(),
  lng: z.number().optional(),
});

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  name: z.string().min(1).max(100),
  diet: z.string().default("veg"),
  allergens: z.array(z.string()).default([]),
  city: z.string().default("Bengaluru"),
  address_text: z.string().optional(),
  budget: z.number().positive().optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

function handleError(err: unknown, res: Response): void {
  if (err instanceof CommerceError) {
    res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.details ?? {}),
    });
    return;
  }
  if (err instanceof z.ZodError) {
    res.status(400).json({
      error: "Invalid request payload.",
      code: "VALIDATION_ERROR",
      issues: err.issues,
    });
    return;
  }
  console.error("Unhandled server error:", err);
  res.status(500).json({ error: "Internal server error." });
}

export function createApp(db: Database.Database): express.Express {
  const app = express();
  const requireAuth = makeRequireAuth(db);

  app.use(
    cors({
      origin: config.allowedOrigins === "*" ? true : config.allowedOrigins.split(",").map((s) => s.trim()),
      credentials: true,
    })
  );
  app.use(express.json({ limit: "1mb" }));

  // Health check
  app.get("/api/health", (_req, res) => {
    const restCount = (db.prepare("SELECT COUNT(*) AS c FROM restaurants").get() as { c: number }).c;
    const dishCount = (db.prepare("SELECT COUNT(*) AS c FROM dishes").get() as { c: number }).c;
    res.json({
      status: "ok",
      service: "twiggy-genie",
      restaurants: restCount,
      dishes: dishCount,
      timestamp: new Date().toISOString(),
    });
  });

  /**
   * Exact required evaluation token endpoint:
   * POST /api/eval/token
   * Creates a fresh isolated user + profile + cart on every call and returns { token }.
   */
  app.post("/api/eval/token", (req: Request, res: Response) => {
    try {
      const body = evalTokenSchema.parse(req.body);
      const diet = normalizeDiet(body.diet);
      if (!diet) {
        res.status(400).json({
          error: `Unsupported diet "${body.diet}". Use one of: veg, jain, eggetarian, nonveg.`,
        });
        return;
      }

      const city = normalizeCity(body.city) ?? "Bengaluru";
      const center = CITY_CENTERS[city] ?? CITY_CENTERS.Bengaluru;
      const allergens = normalizeAllergens(body.allergens);
      const userId = `eval_${crypto.randomUUID()}`;
      const email = `${userId}@eval.twiggy.local`;
      const now = new Date().toISOString();
      const dummyPasswordHash = bcrypt.hashSync(crypto.randomBytes(16).toString("hex"), 6);

      db.transaction(() => {
        db.prepare(
          `INSERT INTO users (id, email, password_hash, name, is_eval, created_at)
           VALUES (?, ?, ?, ?, 1, ?)`
        ).run(userId, email, dummyPasswordHash, `Eval User (${diet}, ${city})`, now);

        db.prepare(
          `INSERT INTO user_profiles (
             user_id, diet, allergens_json, city, address_text, lat, lng, default_budget, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          userId,
          diet,
          JSON.stringify(allergens),
          city,
          body.address_text ?? `${city} City Center`,
          body.lat ?? center.lat,
          body.lng ?? center.lng,
          body.budget ?? null,
          now
        );

        db.prepare(
          `INSERT INTO carts (id, user_id, restaurant_id, version, updated_at)
           VALUES (?, ?, NULL, 1, ?)`
        ).run(`cart_${userId}`, userId, now);
      })();

      const token = signToken(userId, email, true);
      logAudit(db, {
        userId,
        source: "eval_token",
        action: "issue_token",
        input: { diet, allergens, city, budget: body.budget ?? null },
        decision: "ALLOW",
        reason: "Issued isolated eval bearer token.",
      });

      res.status(200).json({ token });
    } catch (err) {
      handleError(err, res);
    }
  });

  // Auth: Register
  app.post("/api/auth/register", (req: Request, res: Response) => {
    try {
      const body = registerSchema.parse(req.body);
      const diet = normalizeDiet(body.diet);
      if (!diet) {
        throw new CommerceError(400, "INVALID_DIET", "Supported diets: veg, jain, eggetarian, nonveg.");
      }
      const existing = db
        .prepare("SELECT id FROM users WHERE LOWER(email) = LOWER(?)")
        .get(body.email);
      if (existing) {
        throw new CommerceError(409, "EMAIL_EXISTS", "An account with this email already exists.");
      }

      const userId = `usr_${crypto.randomUUID()}`;
      const city = normalizeCity(body.city) ?? "Bengaluru";
      const center = CITY_CENTERS[city] ?? CITY_CENTERS.Bengaluru;
      const allergens = normalizeAllergens(body.allergens);
      const hash = bcrypt.hashSync(body.password, 10);
      const now = new Date().toISOString();

      db.transaction(() => {
        db.prepare(
          `INSERT INTO users (id, email, password_hash, name, is_eval, created_at)
           VALUES (?, ?, ?, ?, 0, ?)`
        ).run(userId, body.email.toLowerCase(), hash, body.name, now);

        db.prepare(
          `INSERT INTO user_profiles (
             user_id, diet, allergens_json, city, address_text, lat, lng, default_budget, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          userId,
          diet,
          JSON.stringify(allergens),
          city,
          body.address_text ?? `${city} City Center`,
          center.lat,
          center.lng,
          body.budget ?? null,
          now
        );

        db.prepare(
          `INSERT INTO carts (id, user_id, restaurant_id, version, updated_at)
           VALUES (?, ?, NULL, 1, ?)`
        ).run(`cart_${userId}`, userId, now);
      })();

      const token = signToken(userId, body.email.toLowerCase(), false);
      res.status(201).json({
        token,
        user: getUserWithProfile(db, userId),
      });
    } catch (err) {
      handleError(err, res);
    }
  });

  // Auth: Login
  app.post("/api/auth/login", (req: Request, res: Response) => {
    try {
      const body = loginSchema.parse(req.body);
      const row = db
        .prepare("SELECT id, email, password_hash, is_eval FROM users WHERE LOWER(email) = LOWER(?)")
        .get(body.email) as
        | { id: string; email: string; password_hash: string; is_eval: number }
        | undefined;

      if (!row || !bcrypt.compareSync(body.password, row.password_hash)) {
        throw new CommerceError(401, "INVALID_CREDENTIALS", "Invalid email or password.");
      }

      const token = signToken(row.id, row.email, row.is_eval === 1);
      res.json({
        token,
        user: getUserWithProfile(db, row.id),
      });
    } catch (err) {
      handleError(err, res);
    }
  });

  // Profile
  app.get("/api/profile", requireAuth, (req: AuthedRequest, res: Response) => {
    res.json({ user: req.user });
  });

  app.patch("/api/profile", requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const schema = z.object({
        diet: z.string().optional(),
        allergens: z.array(z.string()).optional(),
        addAllergens: z.array(z.string()).optional(),
        city: z.string().optional(),
        addressText: z.string().optional(),
        defaultBudget: z.number().positive().nullable().optional(),
      });
      const patch = schema.parse(req.body);
      updateUserProfile(db, req.user!, patch, "rest");
      res.json({ user: getUserWithProfile(db, req.user!.id) });
    } catch (err) {
      handleError(err, res);
    }
  });

  // Restaurants & Menus (description never exposed to AI paths)
  app.get("/api/restaurants", requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const q = req.query;
      const result = searchRestaurants(
        db,
        req.user!,
        {
          city: typeof q.city === "string" ? q.city : undefined,
          cuisine: typeof q.cuisine === "string" ? q.cuisine : undefined,
          query: typeof q.q === "string" ? q.q : undefined,
          maxPrice: q.maxPrice !== undefined ? Number(q.maxPrice) : undefined,
          minRating: q.minRating !== undefined ? Number(q.minRating) : undefined,
          minSpice: q.minSpice !== undefined ? Number(q.minSpice) : undefined,
          maxSpice: q.maxSpice !== undefined ? Number(q.maxSpice) : undefined,
          maxEtaMinutes: q.maxEta !== undefined ? Number(q.maxEta) : undefined,
          openOnly: q.openOnly === "false" ? false : true,
          limit: q.limit !== undefined ? Number(q.limit) : undefined,
        },
        "rest"
      );
      res.json(result);
    } catch (err) {
      handleError(err, res);
    }
  });

  app.get("/api/restaurants/:id/menu", requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const safeOnly = req.query.safeOnly === "true";
      res.json(getMenu(db, req.user!, String(req.params.id), { safeOnly }, "rest"));
    } catch (err) {
      handleError(err, res);
    }
  });

  // AJAX live dish search / instant autocomplete (matches prefix first, then substring)
  app.get("/api/dishes/search", requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
      if (!q) {
        res.json({ query: "", dishes: [] });
        return;
      }
      const user = req.user!;
      const city = normalizeCity(typeof req.query.city === "string" ? req.query.city : user.city) ?? user.city;
      const openOnly = req.query.openOnly === "false" ? false : true;
      const maxPrice = req.query.maxPrice !== undefined ? Number(req.query.maxPrice) : undefined;
      const maxEta = req.query.maxEta !== undefined ? Number(req.query.maxEta) : undefined;
      const limit = Math.min(Math.max(Number(req.query.limit ?? 18), 1), 40);

      const rows = db
        .prepare(
          `SELECT d.id, d.name, d.restaurant_id AS restaurantId, d.veg_type AS vegType,
                  d.jain_friendly AS jainFriendly, d.spice_level AS spiceLevel,
                  d.allergens_json AS allergensJson, d.allergens_known AS allergensKnown,
                  d.price, d.prep_minutes AS prepMinutes, d.rating,
                  r.name AS restaurantName, r.city, r.cuisine, r.lat, r.lng,
                  r.open_hours AS openHours, r.is_open AS isOpen
           FROM dishes d
           JOIN restaurants r ON r.id = d.restaurant_id
           WHERE LOWER(r.city) = LOWER(?) AND LOWER(d.name) LIKE LOWER(?)
           ORDER BY CASE WHEN LOWER(d.name) LIKE LOWER(?) THEN 0 ELSE 1 END, d.rating DESC, d.price ASC
           LIMIT 120`
        )
        .all(city, `%${q}%`, `${q}%`) as Array<{
        id: string;
        name: string;
        restaurantId: string;
        vegType: string;
        jainFriendly: number;
        spiceLevel: number;
        allergensJson: string;
        allergensKnown: number;
        price: number;
        prepMinutes: number;
        rating: number;
        restaurantName: string;
        city: string;
        cuisine: string;
        lat: number;
        lng: number;
        openHours: string;
        isOpen: number;
      }>;

      const matches = [];
      for (const row of rows) {
        const openCheck = isOpenNowIST(row.openHours, row.isOpen === 1);
        if (openOnly && !openCheck.open) continue;
        if (maxPrice !== undefined && Number.isFinite(maxPrice) && maxPrice > 0 && row.price > maxPrice) continue;
        const eta = calculateEtaMinutes(row.prepMinutes, row.lat, row.lng, user.lat, user.lng);
        if (maxEta !== undefined && Number.isFinite(maxEta) && maxEta > 0 && eta.etaMinutes > maxEta) continue;

        const allergens = normalizeAllergens(JSON.parse(row.allergensJson || "[]"));
        const dietOk = isDietAllowed(user.diet, row.vegType, row.jainFriendly === 1);
        const allergenOk = checkAllergens(user.allergens, allergens, row.allergensKnown === 1);
        const safe = dietOk.ok && allergenOk.ok;

        matches.push({
          id: row.id,
          name: row.name,
          restaurantId: row.restaurantId,
          restaurantName: row.restaurantName,
          cuisine: row.cuisine,
          vegType: row.vegType,
          jainFriendly: row.jainFriendly === 1,
          spiceLevel: row.spiceLevel,
          allergens,
          price: row.price,
          etaMinutes: eta.etaMinutes,
          isOpenNow: openCheck.open,
          safe,
          safetyReasons: [
            ...(!dietOk.ok && dietOk.reason ? [dietOk.reason] : []),
            ...(!allergenOk.ok && allergenOk.reason ? [allergenOk.reason] : []),
          ],
        });
        if (matches.length >= limit) break;
      }

      res.json({ query: q, city, count: matches.length, dishes: matches });
    } catch (err) {
      handleError(err, res);
    }
  });

  // Cart
  app.get("/api/cart", requireAuth, (req: AuthedRequest, res: Response) => {
    res.json(viewCart(db, req.user!));
  });

  app.post("/api/cart/items", requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const schema = z.object({
        dishId: z.string().min(1),
        quantity: z.number().int().min(1).max(50).default(1),
        replaceCart: z.boolean().optional(),
        maxBudget: z.number().positive().optional(),
      });
      const body = schema.parse(req.body);
      res.json(addToCart(db, req.user!, body, "rest"));
    } catch (err) {
      handleError(err, res);
    }
  });

  app.patch("/api/cart/items/:dishId", requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const schema = z.object({ quantity: z.number().int().min(0).max(50) });
      const body = schema.parse(req.body);
      res.json(updateCartItemQuantity(db, req.user!, String(req.params.dishId), body.quantity, "rest"));
    } catch (err) {
      handleError(err, res);
    }
  });

  app.delete("/api/cart", requireAuth, (req: AuthedRequest, res: Response) => {
    res.json(clearCart(db, req.user!, "rest"));
  });

  // Orders & Confirmation (Twiggy-screen confirmation is REST-only, NOT exposed as an MCP tool)
  app.post("/api/orders/preview", requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const maxBudget =
        typeof req.body?.maxBudget === "number" ? req.body.maxBudget : undefined;
      res.json(previewOrder(db, req.user!, { maxBudget }, "rest"));
    } catch (err) {
      handleError(err, res);
    }
  });

  app.post("/api/orders/confirm-screen", requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const schema = z.object({
        confirmationId: z.string().min(1),
        step: z.union([z.literal(1), z.literal(2)]).default(1),
      });
      const body = schema.parse(req.body);
      res.json(confirmOrderOnScreen(db, req.user!, body.confirmationId, body.step));
    } catch (err) {
      handleError(err, res);
    }
  });

  app.post("/api/orders", requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const schema = z.object({ confirmationId: z.string().min(1) });
      const body = schema.parse(req.body);
      res.status(201).json(placeOrder(db, req.user!, body.confirmationId, "rest"));
    } catch (err) {
      handleError(err, res);
    }
  });

  app.get("/api/orders", requireAuth, (req: AuthedRequest, res: Response) => {
    res.json(listOrders(db, req.user!));
  });

  app.get("/api/orders/:id", requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      res.json(trackOrder(db, req.user!, String(req.params.id), "rest"));
    } catch (err) {
      handleError(err, res);
    }
  });

  app.post("/api/orders/:id/cancel", requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      res.json(cancelOrder(db, req.user!, String(req.params.id), "rest"));
    } catch (err) {
      handleError(err, res);
    }
  });

  app.post("/api/orders/:id/simulate-next", requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      res.json(simulateNextOrderStatus(db, req.user!, String(req.params.id)));
    } catch (err) {
      handleError(err, res);
    }
  });

  // Safety Lab inspection endpoint (read-only metadata of flagged prompt injections)
  app.get("/api/safety/injections", (_req, res) => {
    const rows = db
      .prepare(
        `SELECT id, name, city, cuisine, rating, is_open AS isOpen, open_hours AS openHours, description
         FROM restaurants WHERE has_prompt_injection = 1 ORDER BY id ASC`
      )
      .all();
    res.json({
      count: rows.length,
      mitigation:
        "Restaurant descriptions are stripped from all AI/MCP tool responses and never sent to the LLM. Safety rules execute strictly in server code.",
      flaggedRestaurants: rows,
    });
  });

  // Per-user audit log
  app.get("/api/audit", requireAuth, (req: AuthedRequest, res: Response) => {
    const rows = db
      .prepare(
        `SELECT id, source, action, input_json AS inputJson, decision, reason, created_at AS createdAt
         FROM audit_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT 100`
      )
      .all(req.user!.id);
    res.json({ logs: rows });
  });

  // Remote MCP Server (Streamable HTTP, Bearer JWT authenticated per user)
  const mcpHandler = makeMcpHandler(db);
  app.post("/mcp", mcpHandler);
  app.get("/mcp", mcpHandler);
  app.delete("/mcp", mcpHandler);

  // Genie Chat status & rate-limited SSE endpoint (uses the exact same /mcp server)
  app.get("/api/chat/status", (_req, res) => {
    res.json({
      mode: config.geminiApiKey ? "gemini" : "deterministic_mcp",
      model: config.geminiApiKey ? config.geminiModel : null,
      mcpEndpoint: "/mcp",
    });
  });

  const chatLimiter = rateLimit({
    windowMs: config.chatRateLimitWindowMs,
    max: config.chatRateLimitMax,
    keyGenerator: (req: AuthedRequest) => req.user?.id ?? req.ip ?? "anon",
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many chat requests. Please wait a moment before trying again." },
  });

  app.post("/api/chat", requireAuth, chatLimiter, async (req: AuthedRequest, res: Response) => {
    const schema = z.object({
      message: z.string().min(1).max(2000),
      history: z
        .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string() }))
        .default([]),
    });

    let body: { message: string; history: ChatTurn[] };
    try {
      body = schema.parse(req.body);
    } catch (err) {
      handleError(err, res);
      return;
    }

    const token = extractBearerToken(req.headers.authorization) ?? "";
    const host = req.get("host") ?? `127.0.0.1:${config.port}`;
    const mcpUrl = `${req.protocol}://${host}/mcp`;

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const emit = (ev: { type: string; data: unknown }) => {
      if (!res.writableEnded) {
        res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev.data)}\n\n`);
      }
    };

    try {
      await runGenieChat({
        db,
        user: req.user!,
        bearerToken: token,
        mcpUrl,
        message: body.message,
        history: body.history,
        emit,
      });
    } catch (err) {
      emit({
        type: "error",
        data: { error: err instanceof Error ? err.message : "Genie chat error." },
      });
    } finally {
      if (!res.writableEnded) res.end();
    }
  });

  // Smart & Eco extension routes (Smart Batching, Group Auto-Split, Tiffin Plans, Surplus Deals, Reusable Packaging Wallet)
  mountExtrasRoutes(app, db, requireAuth);

  // Serve Genie web app from public/
  const publicDir = path.resolve(process.cwd(), "public");
  app.use(express.static(publicDir));

  // JSON parse error handler
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    res.status(400).json({ error: err.message || "Bad request." });
  });

  return app;
}

const isDirectRun =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop() ?? "");

if (isDirectRun) {
  const db = getDb();
  const restCount = (db.prepare("SELECT COUNT(*) AS c FROM restaurants").get() as { c: number }).c;
  if (restCount === 0) {
    console.log("Database empty; auto-seeding dataset...");
    seedDatabase(db);
  }
  const app = createApp(db);
  app.listen(config.port, () => {
    console.log(`Twiggy Genie Commerce API running at http://localhost:${config.port}`);
  });
}
