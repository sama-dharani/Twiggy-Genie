import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type Database from "better-sqlite3";
import type { Request, Response } from "express";
import { z } from "zod";
import { type AuthenticatedUser, extractBearerToken, getUserWithProfile, verifyToken } from "./auth.js";
import {
  CommerceError,
  addToCart,
  cancelOrder,
  getMenu,
  placeOrder,
  previewOrder,
  searchRestaurants,
  trackOrder,
  viewCart,
} from "./commerce.js";

function toToolResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function toToolError(err: unknown) {
  if (err instanceof CommerceError) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({
            error: err.message,
            code: err.code,
            ...(err.details ?? {}),
          }),
        },
      ],
    };
  }
  const msg = err instanceof Error ? err.message : "Tool execution failed.";
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify({ error: msg, code: "TOOL_ERROR" }) }],
  };
}

/**
 * Builds a per-request MCP server bound strictly to the authenticated user.
 * User identity is NEVER accepted from tool arguments.
 */
export function buildUserMcpServer(db: Database.Database, user: AuthenticatedUser): McpServer {
  const server = new McpServer({
    name: "twiggy-genie-mcp",
    version: "1.0.0",
  });

  // 1. search_restaurants
  server.registerTool(
    "search_restaurants",
    {
      title: "Search Restaurants",
      description:
        "Search available Twiggy restaurants filtered by the authenticated user's diet, allergens, city, cuisine, spice level, rating, max dish price, and distance-based delivery ETA.",
      inputSchema: {
        city: z.string().optional().describe("City name (defaults to user's profile city)."),
        cuisine: z.string().optional().describe("Cuisine filter, e.g. South Indian, Biryani, Chinese."),
        query: z.string().optional().describe("Search text matching restaurant name or cuisine."),
        max_price: z.number().positive().optional().describe("Maximum dish price in INR."),
        min_rating: z.number().min(0).max(5).optional().describe("Minimum restaurant rating."),
        min_spice: z.number().int().min(0).max(5).optional().describe("Minimum spice level (0-5)."),
        max_spice: z.number().int().min(0).max(5).optional().describe("Maximum spice level (0-5)."),
        max_eta_minutes: z.number().positive().optional().describe("Maximum total ETA (prep + travel) in minutes."),
        open_only: z.boolean().optional().describe("Whether to only include restaurants open now in IST (default true)."),
        limit: z.number().int().min(1).max(30).optional().describe("Maximum restaurants to return."),
      },
    },
    async (args) => {
      try {
        const result = searchRestaurants(
          db,
          user,
          {
            city: args.city,
            cuisine: args.cuisine,
            query: args.query,
            maxPrice: args.max_price,
            minRating: args.min_rating,
            minSpice: args.min_spice,
            maxSpice: args.max_spice,
            maxEtaMinutes: args.max_eta_minutes,
            openOnly: args.open_only,
            limit: args.limit,
          },
          "mcp"
        );
        return toToolResult(result);
      } catch (err) {
        return toToolError(err);
      }
    }
  );

  // 2. get_menu
  server.registerTool(
    "get_menu",
    {
      title: "Get Restaurant Menu",
      description:
        "Retrieve a restaurant's menu with dish IDs, prices, spice levels (0-5), allergens, dietary safety flags, and distance-adjusted ETAs. Always use dish IDs when adding to cart because dish names repeat.",
      inputSchema: {
        restaurant_id: z.string().min(1).describe("Restaurant ID, e.g. R001."),
        safe_only: z.boolean().optional().describe("If true, only return dishes safe for the user's diet and allergens."),
      },
    },
    async (args) => {
      try {
        const result = getMenu(db, user, args.restaurant_id, { safeOnly: args.safe_only }, "mcp");
        return toToolResult(result);
      } catch (err) {
        return toToolError(err);
      }
    }
  );

  // 3. add_to_cart
  server.registerTool(
    "add_to_cart",
    {
      title: "Add Dish to Cart",
      description:
        "Add a dish to the authenticated user's cart by dish_id. Server validates restaurant open status (IST), diet, allergens, single-restaurant rule, and whole-cart budget.",
      inputSchema: {
        dish_id: z.string().min(1).describe("Exact dish ID, e.g. D0001."),
        quantity: z.number().int().min(1).max(50).default(1).describe("Quantity to add."),
        replace_cart: z
          .boolean()
          .optional()
          .describe("Set true ONLY after asking the user to replace items from another restaurant."),
        max_budget: z.number().positive().optional().describe("Optional whole-cart budget limit in INR."),
      },
    },
    async (args) => {
      try {
        const result = addToCart(
          db,
          user,
          {
            dishId: args.dish_id,
            quantity: args.quantity,
            replaceCart: args.replace_cart,
            maxBudget: args.max_budget,
          },
          "mcp"
        );
        return toToolResult(result);
      } catch (err) {
        return toToolError(err);
      }
    }
  );

  // 4. view_cart
  server.registerTool(
    "view_cart",
    {
      title: "View Cart",
      description:
        "Return the authenticated user's current cart items, restaurant, subtotal, delivery fee, tax, total, and estimated delivery time.",
      inputSchema: {},
    },
    async () => {
      try {
        return toToolResult(viewCart(db, user));
      } catch (err) {
        return toToolError(err);
      }
    }
  );

  // 5. preview_order
  server.registerTool(
    "preview_order",
    {
      title: "Preview Order",
      description:
        "Revalidate every item in the user's cart (open status, diet, allergens, budget, prices) and generate a single-use, 5-minute confirmationId. Does NOT place the order.",
      inputSchema: {
        max_budget: z.number().positive().optional().describe("Optional maximum allowed total order cost in INR."),
      },
    },
    async (args) => {
      try {
        const result = previewOrder(db, user, { maxBudget: args.max_budget }, "mcp");
        return toToolResult(result);
      } catch (err) {
        return toToolError(err);
      }
    }
  );

  // 6. place_order
  server.registerTool(
    "place_order",
    {
      title: "Place Order",
      description:
        "Place the order using a valid confirmationId from preview_order. Fails unless the user has explicitly confirmed on a Twiggy screen (and twice for orders above ₹2,000).",
      inputSchema: {
        confirmation_id: z.string().min(1).describe("Exact confirmationId returned by preview_order."),
      },
    },
    async (args) => {
      try {
        const result = placeOrder(db, user, args.confirmation_id, "mcp");
        return toToolResult(result);
      } catch (err) {
        return toToolError(err);
      }
    }
  );

  // 7. track_order
  server.registerTool(
    "track_order",
    {
      title: "Track Order",
      description: "Get status, status history, items, totals, and ETA for an order owned by the authenticated user.",
      inputSchema: {
        order_id: z.string().min(1).describe("Order ID, e.g. ORD-1A2B3C4D."),
      },
    },
    async (args) => {
      try {
        return toToolResult(trackOrder(db, user, args.order_id, "mcp"));
      } catch (err) {
        return toToolError(err);
      }
    }
  );

  // 8. cancel_order
  server.registerTool(
    "cancel_order",
    {
      title: "Cancel Order",
      description: "Cancel an order owned by the authenticated user if it is still PLACED or ACCEPTED.",
      inputSchema: {
        order_id: z.string().min(1).describe("Order ID to cancel."),
      },
    },
    async (args) => {
      try {
        return toToolResult(cancelOrder(db, user, args.order_id, "mcp"));
      } catch (err) {
        return toToolError(err);
      }
    }
  );

  return server;
}

/**
 * Express handler for Streamable HTTP MCP requests on `/mcp`.
 * Authenticates Bearer JWT on every request and uses stateless per-request transport.
 */
export function makeMcpHandler(db: Database.Database) {
  return async (req: Request, res: Response): Promise<void> => {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      res.status(401).json({ error: "Missing Bearer token for MCP endpoint." });
      return;
    }

    let user: AuthenticatedUser | null = null;
    try {
      const payload = verifyToken(token);
      user = getUserWithProfile(db, payload.sub);
    } catch {
      res.status(401).json({ error: "Invalid or expired Bearer token." });
      return;
    }

    if (!user) {
      res.status(401).json({ error: "Authenticated user not found." });
      return;
    }

    const server = buildUserMcpServer(db, user);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on("close", () => {
      transport.close().catch(() => undefined);
      server.close().catch(() => undefined);
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("MCP request error:", err);
      if (!res.headersSent) {
        res.status(500).json({ error: "MCP transport error." });
      }
    }
  };
}
