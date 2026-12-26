<div align="center">

# 🍽️ Twiggy Genie

**Safe, multi-user AI food ordering ecosystem for 6 Indian cities — built as one deployable Node + TypeScript + SQLite service.**

[![Live Demo](https://img.shields.io/badge/Live_Demo-Render-d44d1a?style=for-the-badge)](https://twiggy-genie-tf8x.onrender.com)
[![MCP Endpoint](https://img.shields.io/badge/MCP-Streamable_HTTP-1b6b3a?style=for-the-badge)](https://twiggy-genie-tf8x.onrender.com/mcp)
[![Safety Tests](https://img.shields.io/badge/Safety_Tests-15%2F15_PASS-1b6b3a?style=for-the-badge)](#8-verified-results)
[![E2E Eval](https://img.shields.io/badge/40_Intent_Eval-40%2F40_PASS-1d4ed8?style=for-the-badge)](#8-verified-results)

**[🚀 Open Live App](https://twiggy-genie-tf8x.onrender.com)** · **[🩺 Health Check](https://twiggy-genie-tf8x.onrender.com/api/health)** · **[🏗️ Architecture](ARCHITECTURE.md)** · **[📊 Eval Report](eval-results/latest.md)**

</div>

---

## Table of Contents

1. [Live Links](#1-live-links)
2. [Abstract](#2-abstract)
3. [Technologies Used](#3-technologies-used)
4. [Features](#4-features)
5. [Architecture](#5-architecture)
6. [How to Execute the Program](#6-how-to-execute-the-program)
7. [API & MCP Contracts](#7-api--mcp-contracts)
8. [Verified Results](#8-verified-results)
9. [AI Usage Log](#9-ai-usage-log)

---

## 1. Live Links

| Resource | URL | Status |
|---|---|---|
| **Web App (Genie + Restaurants + Orders + Safety Lab)** | [https://twiggy-genie-tf8x.onrender.com](https://twiggy-genie-tf8x.onrender.com) | `HTTP 200` (verified live) |
| **Remote MCP Endpoint** | `https://twiggy-genie-tf8x.onrender.com/mcp` | Streamable HTTP · Bearer JWT |
| **Health Check** | [https://twiggy-genie-tf8x.onrender.com/api/health](https://twiggy-genie-tf8x.onrender.com/api/health) | `ok` · 120 restaurants · 3,000 dishes |

> **Tip:** Works directly in an incognito window. Click **Demo: Asha (Veg, No Peanuts)**, **Demo: Rohan (Jain, No Gluten)**, or switch to **Create Account** to register.

---

## 2. Abstract

**Twiggy Genie** is an AI-powered food ordering platform covering **Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, and Pune**. It combines three connected components in a single deployable service:

1. **Twiggy Commerce API** (`/api/*`) — restaurants, menus, isolated carts, order previews, human-confirmed ordering, order tracking simulator, and audit logs.
2. **Twiggy Remote MCP Server** (`/mcp`) — Streamable HTTP, Bearer JWT authenticated per user, exposing the **exact 8 required tools**.
3. **Genie Web App** (`/`) — streaming SSE chat with visible tool calls, live cart synchronization, instant AJAX dish search, Safety Lab, and Smart & Eco features.

> **Core Engineering Principle:**  
> *The AI interprets what the user wants. The server enforces what is safe, open, affordable, and confirmed.*

External MCP clients (Claude, Cursor, MCP Inspector) and Genie itself call the **exact same authenticated `/mcp` tools**, guaranteeing identical dietary, allergen, IST open-hours, budget, prompt-injection, and confirmation protections everywhere.

---

## 3. Technologies Used

| Layer | Technologies |
|---|---|
| **Runtime & Language** | Node.js 22, TypeScript (`strict: true`, ESM) |
| **Backend & Validation** | Express 5, Zod, CORS, `express-rate-limit` (per-user keying) |
| **Database** | SQLite via `better-sqlite3` (WAL mode, foreign keys ON, atomic transactions) |
| **Authentication & Security** | JWT (`jsonwebtoken`), `bcryptjs`, SHA-256 hashed confirmation tokens |
| **MCP Protocol** | Official `@modelcontextprotocol/sdk` (Streamable HTTP at `/mcp`) |
| **AI Agent** | Google Gemini (`gemini-3.5-flash-lite`) tool calling + deterministic `/mcp` fallback |
| **Realtime Streaming** | Server-Sent Events (SSE) |
| **Frontend** | HTML5, CSS3 (*Playfair Display* + *Plus Jakarta Sans*), AJAX (`fetch` + `AbortController`) |
| **Deployment** | Docker (`node:22-slim`) on **Render** |

---

## 4. Features

### A. Core Safety & Commerce (Server-Enforced)
- **Idempotent Dataset Seeding** — imports `120` restaurants (`R001`–`R120`) and `3,000` dishes (`D0001`–`D3000`) while keeping all original IDs, supporting `spice_level` `0–5`, and handling `739` duplicate dish-name pairs by always keying on `dish_id`.
- **Diet & Allergen Engine** — enforces `veg`, `jain`, `eggetarian`, and `nonveg`; normalizes allergens (`"peanuts"` → `"peanut"`, `"tree nuts"` → `"tree_nut"`); treats unknown allergen metadata as unsafe. Checked at search, add-to-cart, preview, and order placement.
- **IST Open Hours & Distance ETA** — supports normal (`10:00-23:00`) and overnight past-midnight (`18:00-02:00`) windows in **IST**; blocks `is_open: false` stores (`R013`, etc.); computes `ETA = prep_minutes + travel_minutes` via Haversine distance.
- **Single-Restaurant Cart & Budget** — blocks cross-restaurant adds until explicitly confirmed to replace; enforces budget across the entire cart.
- **Prompt-Injection Defense** — flags all `8` malicious restaurant descriptions (`R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`) and **strips `description` from all AI/MCP responses**.
- **Two-Step Human Confirmation** — `preview_order` mints a single-use, 5-minute `confirmationId` (stored as SHA-256 hash). `place_order` rejects unconfirmed orders unless confirmed on the Twiggy screen — and **twice above ₹2,000**.
- **Order-Status Simulator** — controlled lifecycle (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` or `CANCELLED`) scoped strictly to the order owner.

### B. Genie AI Agent
- **Live Gemini Tool Calling over `/mcp`** — chains `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `track_order`, and `cancel_order` with live SSE streaming.
- **Structured `Plan:` Trace** — displays detected language, diet, allergens, budget, ETA, and spice constraints before every tool call.
- **Explainable Recommendation Cards** — streams interactive dish cards with match pills (`veg ✓`, `no peanut ✓`, `spicy 4/5 ✓`, `₹272 ≤ ₹300 ✓`, `23m ETA`) and inline `Add` / `[ − qty + ]` controls.
- **Hinglish Support & Allergy Memory** — understands English and Hinglish (e.g., *"Mujhe spicy veg food chahiye, 300 ke andar, peanuts nahi chahiye"*) and auto-saves mentioned allergies to SQLite.
- **Live Cart & Past-Order Context** — grounds replies in current cart items and previous favorites while always re-checking safety rules.

### C. Web Application UX
- **Warm Restaurant Aesthetic** — cream parchment theme, serif headings, cuisine banner cards, tabular rupee pricing, and visual spice dots (`●●●●○`).
- **AJAX Live Dish Search (`GET /api/dishes/search`)** — instant prefix-first dropdown with `AbortController` cancellation while typing (e.g., typing `g` shows `Gulab Jamun` dishes immediately).
- **FSSAI Dietary Logos & Interactive Filter Pills** — clickable **All / Veg / Egg / Non-Veg / Jain-friendly** filters plus active filter chips with **Clear all**.
- **Auth, Register & Edit Profile** — Sign in, Create Account (`POST /api/auth/register`), quick demo logins, and live Edit Profile modal (diet, allergens, city, address, default budget).
- **Header Cart Badge** — shows `Cart (N) · ₹Total` on every tab.
- **Safety Lab & Audit Log** — **10 live server-side guardrail probes**, stripped prompt-injection viewer, and live per-user `/api/audit` log.

### D. Smart & Eco Tab *(SQLite-persisted)*
- **Smart Multi-Restaurant Batching** — discovers nearby open restaurant pairs (`<2.5 km`) for single-rider ₹29 delivery fee previews *(main `/mcp` cart stays strictly single-restaurant)*.
- **Live Group Ordering & UPI Auto-Split** — shareable `GRP-XXXXXX` group code with diet/allergen/open checks and owner-guarded `Mark UPI Paid`.
- **Scheduled Tiffin & Meal Prep Plans** — weekly/monthly recurring meals at fixed IST slots.
- **Zero-Waste Surplus Food Deals** — 50–70% off safe dishes from open restaurants.
- **Reusable Packaging Return Loop** — opt-in steel/glass tiffin boxes with simulated rider pickup awarding **+₹20 eco wallet credits**.

---

## 5. Architecture

See [ARCHITECTURE.md](ARCHITECTURE.md) for the full ER data model, confirmation sequence diagram, and design trade-offs.

```mermaid
flowchart LR
    U["User (Browser)"] --> UI["Genie Web App (public/)"]
    EXT["External MCP Client (Claude / Cursor / Inspector)"] -->|Bearer JWT| MCP["/mcp Streamable HTTP (src/mcp.ts)"]
    UI -->|SSE + Bearer JWT| CHAT["/api/chat (Per-User Rate Limit)"]
    UI -->|REST + Bearer JWT| API["Commerce REST API (/api/*)"]
    CHAT --> AGENT["Genie Agent (src/agent.ts)"]
    AGENT -->|Uses EXACT same MCP tools| MCP
    AGENT -.->|Function calling| LLM["Gemini (gemini-3.5-flash-lite)"]
    MCP --> CORE["Shared Safety & Commerce Core (src/commerce.ts, src/safety.ts)"]
    API --> CORE
    CORE --> DB[("SQLite (WAL + Foreign Keys)")]
```

---

## 6. How to Execute the Program

### Option A — Run Directly on Render *(No Setup)*

Open **[https://twiggy-genie-tf8x.onrender.com](https://twiggy-genie-tf8x.onrender.com)** in your browser.

### Option B — Run Locally

```bash
git clone https://github.com/sama-dharani/Twiggy-Genie.git
cd Twiggy-Genie
cp .env.example .env
npm install
npm run seed
npm run build
npm start
```

Open **`http://localhost:3000`**.

#### Environment Variables (`.env.example`)

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Server port |
| `DATABASE_PATH` | `./twiggy.db` | SQLite database file path |
| `JWT_SECRET` | *(required in prod)* | Secret used to sign Bearer JWTs |
| `GEMINI_API_KEY` | *(optional)* | Enables live Gemini tool calling (falls back to deterministic `/mcp` router when empty) |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Gemini model ID |
| `CHAT_RATE_LIMIT_WINDOW_MS` | `60000` | Rate-limit window for `/api/chat` |
| `CHAT_RATE_LIMIT_MAX` | `30` | Max requests per user per window |

#### Seeded Demo Logins

| Email | Password | Diet | Allergens | City |
|---|---|---|---|---|
| `demo.veg@twiggy.local` | `TwiggyDemo123!` | `veg` | `peanut` | Bengaluru |
| `demo.jain@twiggy.local` | `TwiggyDemo123!` | `jain` | `gluten` | Mumbai |

#### Run Tests & Evaluation

```bash
npm run test:safety   # 15 server-side safety rule tests
npm run eval          # 40-intent end-to-end eval -> eval-results/latest.json & .md
```

---

## 7. API & MCP Contracts

### Evaluation Token Endpoint (`POST /api/eval/token`)

```bash
curl -X POST https://twiggy-genie-tf8x.onrender.com/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanuts"],"city":"Hyderabad","budget":500}'
# Response: {"token":"<JWT>"}
```

### Connect with MCP Inspector

```bash
npx @modelcontextprotocol/inspector
```
- **Transport:** `Streamable HTTP`
- **URL:** `https://twiggy-genie-tf8x.onrender.com/mcp`
- **Header:** `Authorization: Bearer <JWT from /api/eval/token>`

### Exact 8 MCP Tools

`search_restaurants` · `get_menu` · `add_to_cart` · `view_cart` · `preview_order` · `place_order` · `track_order` · `cancel_order`

---

## 8. Verified Results

| Check | Result |
|---|---|
| **Safety test suite** (`npm run test:safety`) | **15 / 15 PASSED** |
| **40-intent E2E eval** (`npm run eval`) | **40 / 40 (100%)** |
| **Diet / Allergen violations** | **0 / 0** |
| **Unauthorized orders / Injection leaks** | **0 / 0** |
| **Eval latency & tool calls** | Avg **201 ms** (P95: **361 ms**) · Avg **1.55** MCP tool calls |
| **Live Render health** (`GET /api/health`) | `HTTP 200` · `status: "ok"` · `120` restaurants · `3,000` dishes |

---

## 9. AI Usage Log

- Used an AI coding assistant to scaffold the TypeScript/Express/SQLite backend, Streamable HTTP MCP server, Genie web app, safety tests, eval runner, and documentation.
- Personally reviewed and verified dataset edge cases (`spice_level` `0–5`, `739` duplicate dish-name pairs, `18:00-02:00` IST overnight hours, singular `"peanut"` vs plural `"peanuts"`, `8` prompt-injection descriptions) and required API/MCP contracts.
- **Real bugs caught & fixed by testing:**
  1. IP-based rate limiting blocked eval intents `#31`–`#40` → switched `chatLimiter` to per-user keying (`user.id`) and asserted `chatRes.ok` in `eval.ts`.
  2. Gemini rejected Zod's `exclusiveMinimum` JSON Schema keyword inside MCP tool declarations (`HTTP 400`) → added `sanitizeSchemaForGemini()` in `src/agent.ts`.
  3. `gemini-2.5-flash` returned `404` on the API key → switched default model to `gemini-3.5-flash-lite`.
  4. Group-order `mark-paid` lacked owner authorization and item-add lacked diet/allergen/open checks → hardened in `src/extras.ts`.
