# Twiggy Genie — Architecture

## 1. System Overview

Twiggy Genie is built as **one deployable Node + TypeScript + SQLite service** with clear logical separation between:
1. **Commerce & Safety Core** (`src/safety.ts`, `src/commerce.ts`, `src/auth.ts`, `src/db.ts`)
2. **REST Commerce API** (`src/server.ts`)
3. **Remote MCP Server** (`src/mcp.ts` — Streamable HTTP at `/mcp`)
4. **Genie Web Agent & UI** (`src/agent.ts` + `public/*`)

The central design principle is:
> **The AI interprets what the user wants. The backend decides what is safe, open, affordable, and confirmed.**

```mermaid
flowchart LR
    U["User (Web Browser)"] --> UI["Genie Web App (public/)"]
    EXT["External MCP Client (Claude / Cursor / Inspector)"] -->|Bearer JWT| MCP["/mcp Streamable HTTP (src/mcp.ts)"]
    UI -->|SSE + Bearer JWT| CHAT["/api/chat (Rate Limited)"]
    UI -->|REST + Bearer JWT| API["Commerce REST API (/api/*)"]
    CHAT --> AGENT["Genie Agent (src/agent.ts)"]
    AGENT -->|Uses EXACT same MCP tools| MCP
    AGENT -.->|Optional tool-calling| LLM["Gemini API (GEMINI_API_KEY)"]
    MCP --> CORE["Shared Safety & Commerce Core (src/commerce.ts, src/safety.ts)"]
    API --> CORE
    CORE --> DB[("SQLite (WAL + Foreign Keys)")]
```

## 2. Data Model

All state lives in SQLite (`WAL` mode, `foreign_keys = ON`, `busy_timeout = 5000`):

- `users`: accounts (`id`, `email`, `password_hash`, `name`, `is_eval`, `created_at`)
- `user_profiles`: per-user `diet` (`veg` | `jain` | `eggetarian` | `nonveg`), normalized `allergens_json`, `city`, `address_text`, `lat`, `lng`, `default_budget`
- `restaurants`: 120 seeded restaurants (`R001`–`R120`), `open_hours`, `is_open`, `has_prompt_injection`
- `dishes`: 3,000 seeded dishes (`D0001`–`D3000`), `veg_type`, `jain_friendly`, `spice_level` (`0`–`5`), `allergens_json`, `allergens_known`, `price`, `prep_minutes`, `rating`
- `carts`: one isolated cart per user (`user_id` UNIQUE), single `restaurant_id`, monotonic `version`
- `cart_items`: keyed by `(cart_id, dish_id)` (never by dish name, since 739 duplicate dish-name pairs exist)
- `order_confirmations`: SHA-256 `token_hash` (never plaintext token), `user_id`, `cart_version`, `items_snapshot_json`, `requires_second_confirm`, `screen_confirmed_at`, `second_confirmed_at`, `expires_at`, `consumed_at`
- `orders`, `order_items`, `order_status_history`: immutable snapshots + status timeline (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` or `CANCELLED`)
- `audit_logs`: every search, cart mutation, preview, block, and order decision scoped by `user_id`

## 3. Confirmation & Security Flow

```mermaid
sequenceDiagram
    participant A as Assistant / MCP Client
    participant M as /mcp Server
    participant S as Twiggy Screen (REST)
    participant D as SQLite Transaction

    A->>M: preview_order()
    M->>D: Revalidate diet, allergens, open IST, prices
    D-->>M: Mint random confirmationId (store SHA-256 hash, TTL 5 min)
    M-->>A: Return preview + requiresSecondConfirm (total > ₹2000)

    A->>M: place_order(confirmationId) [before user confirms]
    M-->>A: 403 SCREEN_CONFIRMATION_REQUIRED

    S->>D: POST /api/orders/confirm-screen (step 1)
    Note over S,D: If total > ₹2,000, user must also complete step 2
    A->>M: place_order(confirmationId)
    M->>D: BEGIN IMMEDIATE: verify hash, user, TTL, unconsumed, cart version, prices, open IST, diet, allergens
    D-->>M: Consume token, insert order, clear cart
    M-->>A: PLACED order summary
```

## 4. Key Trade-Offs

| Choice | Why | Trade-off |
|---|---|---|
| **SQLite (single service)** | Zero external DB latency, simple single-container deploy, atomic `BEGIN IMMEDIATE` transactions | Single-node writes; fine for hackathon/demo scale, swap to Postgres for horizontal scaling |
| **Stateless Streamable HTTP MCP** | Authenticates Bearer JWT on every request, zero leaked sessions on cloud restarts | Slightly more setup overhead per tool call, negligible at demo scale |
| **Restaurant `description` stripped** | Eliminates the 8 dataset prompt injections at the boundary before reaching any LLM | Assistant describes structured fields (cuisine, rating, dishes) instead of marketing blurbs |
| **Optional Gemini + deterministic MCP fallback** | App and evals work out of the box even without an API key; switching to Gemini only needs `GEMINI_API_KEY` | Deterministic router handles structured intents; Gemini handles richer conversational phrasing |
| **Haversine ETA (`prep + travel`)** | Deterministic, zero external map API cost (`22 km/h` avg + `4 min` pickup buffer) | Does not model live traffic spikes |
| **Allergen normalization** | Maps `"peanuts"` → `"peanut"`, `"tree nuts"` → `"tree_nut"`, etc. so dataset mismatches don't bypass guards | Cross-contamination disclaimer always shown since kitchens share equipment |
