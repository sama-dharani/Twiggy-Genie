# Twiggy Genie

Safe, multi-user AI food ordering platform for 6 Indian cities (**Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune**) built as **one deployable Node + TypeScript + SQLite service**:

1. **Twiggy Commerce API** (`/api/*`): restaurants, menus, carts, confirmations, orders, order-status simulator, audit logs.
2. **Twiggy Remote MCP Server** (`/mcp`): Streamable HTTP, Bearer JWT authenticated per user, exposing the exact 8 required tools.
3. **Genie Web App** (`/`): SSE streaming chat calling the **exact same `/mcp` tools**, visible tool-call trace, live cart panel, Twiggy-screen confirmation modal, order timeline simulator, and Safety Lab.

---

## Core Principle

> **The AI interprets what the user wants. The server enforces what is safe, open, affordable, and confirmed.**

- **Diet rules** (`veg`, `jain`, `eggetarian`, `nonveg`) and **normalized allergens** (`"peanuts"` → `"peanut"`, unknown allergen metadata = unsafe) enforced at search, add-to-cart, preview, and order placement.
- **IST open hours** enforced including overnight past-midnight windows (`18:00-02:00`), plus `is_open: false` store blocking (`R013`, etc.).
- **Distance-based ETA**: `prep_minutes + travel_minutes` (Haversine distance at 22 km/h + 4 min pickup buffer).
- **Duplicate dish names**: all 120 restaurants have duplicate names (`739` pairs), so carts and orders always key by `dish_id`.
- **Prompt-injection defense**: 8 restaurant descriptions in the dataset contain prompt injections (`R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`). Descriptions are **stripped from all AI/MCP responses** and never sent to the LLM.
- **Human-in-the-loop confirmation**: `preview_order` mints a cryptographically random, single-use, 5-minute `confirmationId` (stored as SHA-256 hash). `place_order` rejects unconfirmed orders unless confirmed on the Twiggy screen (`POST /api/orders/confirm-screen`) — and **twice** when the total exceeds **₹2,000**.

---

## Quick Setup

```bash
cp .env.example .env
npm install
npm run seed
npm run build
npm start
```

Open **http://localhost:3000**.

### Environment Variables (`.env.example`)
- `PORT` (default `3000`)
- `DATABASE_PATH` (default `./twiggy.db`)
- `JWT_SECRET` (**required** strong random secret in production)
- `GEMINI_API_KEY` (optional — enables live Gemini function-calling; without it, Genie runs its deterministic `/mcp` router)
- `GEMINI_MODEL` (default `gemini-3.5-flash-lite`)
- `CHAT_RATE_LIMIT_WINDOW_MS` / `CHAT_RATE_LIMIT_MAX` (default `60000` / `30`, keyed **per authenticated user**)

---

## Test Logins (seeded by `npm run seed`)

| Email | Password | Diet | Allergens | City |
|---|---|---|---|---|
| `demo.veg@twiggy.local` | `TwiggyDemo123!` | `veg` | `peanut` | Bengaluru |
| `demo.jain@twiggy.local` | `TwiggyDemo123!` | `jain` | `gluten` | Mumbai |

### Instant Eval Token (`POST /api/eval/token`)

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanuts"],"city":"Hyderabad","budget":500}'
# Response: {"token":"<JWT>"}
```

---

## Remote MCP Server (`/mcp`)

- **Transport**: Streamable HTTP
- **Auth**: `Authorization: Bearer <JWT>` required on every request (returns `401` without a valid token)
- **Tools (8 exact names)**:
  `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`

Test with MCP Inspector:
```bash
npx @modelcontextprotocol/inspector
# Connect via Streamable HTTP to http://localhost:3000/mcp
# Add header: Authorization: Bearer <token from /api/eval/token>
```

---

## Verification & Evaluation Results (actually run)

- **Safety test suite** (`npm run test:safety`): **15 / 15 PASSED**
  Covers diet rules, allergen normalization & unknown-as-unsafe, IST normal & past-midnight hours, Haversine ETA, duplicate `dish_id`s, prompt-injection stripping, single-restaurant cart conflict, forged/unconfirmed/>₹2,000 double-confirm/expired/reused/wrong-user/cart-mutated confirmations, cross-user order isolation, and illegal order-status transitions.
- **40-intent end-to-end eval** (`npm run eval`, saved in [eval-results/latest.md](eval-results/latest.md)):
  - Passed: **40 / 40 (100%)** (first run was 38/40 because an IP-based rate limiter tripped at request #31; fixed by keying `chatLimiter` by `user.id` and asserting `chatRes.ok` in `eval.ts`)
  - Diet violations: **0** · Allergen violations: **0**
  - Unauthorized orders: **0** · Prompt-injection leaks: **0**
  - Avg latency: **201 ms** (P95: **361 ms**) · Avg MCP tool calls: **1.55**

---

## Feature Status

- [x] Idempotent SQLite seeder (120 restaurants, 3,000 dishes, `spice_level` 0–5, 8 injections flagged)
- [x] Commerce REST API + exact `POST /api/eval/token`
- [x] Server-side safety engine (diet, allergens, IST midnight hours, ETA, budget, single-restaurant cart)
- [x] Secure confirmation flow (SHA-256 hash, 5-min TTL, single-use, Twiggy-screen confirm, 2nd confirm > ₹2,000)
- [x] Remote MCP server (`/mcp`, Streamable HTTP, Bearer JWT, exact 8 tools)
- [x] Genie web app (SSE streaming chat, visible tool trace, live cart with `[ − qty + ]` + dynamic line price, FSSAI veg/egg/non-veg/Jain marks)
- [x] Live Gemini (`gemini-3.5-flash-lite`) tool calling over `/mcp` with `sanitizeSchemaForGemini()` JSON Schema cleanup
- [x] Multi-turn cart editing (`add D2114`, `replace cart with D2114`, `remove last item`, `make it cheaper`, `less spicy`) + explainable match badges
- [x] AJAX live dish autocomplete (`GET /api/dishes/search` with `AbortController` prefix-first matching)
- [x] Smart & Eco tab persisted in SQLite (Smart Batching pairs `<2.5 km`, Group Ordering with owner-guarded UPI Auto-Split, Scheduled Tiffin Plans, Zero-Waste Surplus Deals, Reusable Packaging Return Loop + ₹20 wallet credits)
- [x] 10-probe Safety Lab + live per-user Audit Log viewer (`/api/audit`)
- [x] Per-user rate limiting on `/api/chat`
- [x] Safety test suite (`15/15`) and 40-intent E2E eval (`40/40`)
- [x] `ARCHITECTURE.md` and `Dockerfile`
- [ ] Optional live deployment URL (follow steps below)

---

## Deployment (stays up until 31 January)

1. Push this repo to a **public GitHub repository** (verify `.env` and `*.db` are ignored).
2. Create a new **Web Service** on **Render** (or **Railway** / **Fly.io**):
   - Runtime: **Docker** (uses included [Dockerfile](Dockerfile)) or Node 22 (`npm ci && npm run build`, start `node dist/server.js`).
   - Environment variables:
     - `NODE_ENV=production`
     - `JWT_SECRET=<generate long random secret>`
     - `GEMINI_API_KEY=<optional>`
     - `DATABASE_PATH=/app/twiggy.db` (or mount a persistent disk if you want orders to survive restarts; the app auto-seeds from `data/*.json` on boot when the DB is empty).
3. Verify the deployed link in an **incognito window**:
   - `GET https://<your-url>/api/health`
   - `POST https://<your-url>/api/eval/token`
   - `POST https://<your-url>/mcp` with Bearer token

---

## AI Usage Log

- Used an AI coding assistant to scaffold the TypeScript Express/SQLite backend, Streamable HTTP MCP server, Genie web UI, safety tests, eval harness, and documentation.
- Personally reviewed and verified:
  - Dataset edge cases (`spice_level` 0–5, `739` duplicate dish-name pairs, `18:00-02:00` midnight hours, singular `"peanut"` vs plural `"peanuts"`, and **8** prompt-injection descriptions).
  - Exact contracts (`POST /api/eval/token` and the 8 `/mcp` tool names).
  - Real bugs caught and fixed by testing:
    1. IP-based rate limiting blocked eval intents #31–#40 → switched `chatLimiter` to per-user keying (`user.id`) and asserted `chatRes.ok` in `eval.ts`.
    2. Gemini rejected Zod's `exclusiveMinimum` keyword inside MCP tool schemas (`HTTP 400`) → added `sanitizeSchemaForGemini()` in `src/agent.ts`.
    3. `gemini-2.5-flash` returned `404` on the API key → switched default model to `gemini-3.5-flash-lite`.
    4. Group-order `mark-paid` lacked owner auth and item-add lacked diet/allergen/open checks → hardened in `src/extras.ts`.
