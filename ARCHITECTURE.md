# Architecture

## Boundaries

- `apps/web` is the Next.js App Router UI. Its customer-facing Genie chat calls server routes for conversation streaming and checkout approval.
- `services/commerce-api` is the Express HTTP boundary for authentication, profile, catalog, cart, checkout, and order workflows.
- `services/commerce-api/src/commerce.ts` contains reusable commerce operations; HTTP routes only validate transport input and map structured service errors.
- `services/mcp-server` is the authenticated remote MCP service using Streamable HTTP transport. It registers catalog and commerce tools backed by the existing repositories and services.
- `packages/shared` contains transport-safe domain types and request/response schemas.
- `packages/guardrails` contains shared deterministic dish and cart safety evaluation.
- `packages/database` owns the Prisma schema, generated client, migrations, and dataset ingestion.
- `scripts/evals`, `tests`, and `data` hold evaluation entry points, tests, and the supplied dataset.

## Authentication and profile flow

Signup and login validate request bodies with Zod. The API normalizes email addresses and hashes passwords with bcrypt cost 12. A successful login creates an opaque random bearer token, stores only its SHA-256 hash with a 30-day expiry, and returns the raw token once. Authentication middleware hashes each presented token and checks that its session exists, is unrevoked, and has not expired. Logout revokes the active session. Password changes revoke the account's other sessions.

`User` stores account email, name, phone, and password hash. `UserProfile` stores diet, allergens, city, budget, and a delivery-address reference. `Address` and `UserProfile` use a composite ownership relation. All cart and order routes derive user ID from verified middleware, not request bodies.

`POST /api/eval/token` remains available as a compatibility alias for credential-based login and returns the same session shape. It does not bypass normal authentication or create a special shared token.

## Deterministic safety flow

`packages/guardrails` exports shared pure functions for dish eligibility and cart totals. They use typed dietary classifications, canonical allergen aliases, known-metadata flags, profile limits, server-side paise prices, and the high-value threshold. Restaurant and dish descriptions are absent from policy inputs, so prompt-injection text cannot alter decisions.

The authenticated cart safety preflight loads profile and dish data from PostgreSQL. Order preview and placement call the same evaluator and add only the server-loaded delivery fee as an additional charge. A checkout confirmation is separate from the high-value confirmation: orders above INR 2,000 require both the cart-preview confirmation ID and a second user confirmation token. Both are user-bound, single-use, and expire after five minutes. Placement atomically consumes both after recalculating current values.

## Cart and order flow

Each user can have one active cart, enforced by a PostgreSQL partial unique index. A cart may contain dishes from one restaurant only. Cart mutation touches the owned active cart row, loads dish/restaurant data from Prisma, and rejects unavailable dishes, closed restaurants, invalid quantities, or another restaurant's dishes.

Order preview locks and loads the active cart, verifies an owned delivery address, recalculates item prices and fees, and evaluates safety policies. Checkout confirmation records bind the authenticated user, cart ID, dish IDs, quantities, unit prices, total, and delivery-address snapshot. Order placement rechecks the cart, current prices, restaurant state, address, profile policies, and both confirmations inside a serializable transaction. It snapshots item names, quantities, unit prices, totals, restaurant name, delivery details, and timestamps; it also marks the cart checked out and writes the initial status history. Conditional confirmation consumption and cart locking prevent replay and duplicate concurrent placement.

The status endpoint uses a deterministic local simulator. It advances one state per minute through `PLACED`, `ACCEPTED`, `PREPARING`, `OUT_FOR_DELIVERY`, and `DELIVERED`, recording every transition. It is simulated tracking, not live restaurant integration. Cancellation is available through `PREPARING` and is scoped to the authenticated user.

Delivery fee data is absent from the supplied dataset. Preview returns a null fee and blocks checkout until an operator configures a fee; the application does not invent one. ETA uses maximum preparation minutes plus estimated travel time from available coordinates (straight-line distance multiplied by 1.25 at 25 km/h). Missing coordinates produce a null ETA.

## API and MCP Request Flow

1. The browser sends chat requests with the existing HttpOnly session cookie to the Next.js server route.
2. The server verifies the session through the Commerce API, calls the configured model, and uses the same authenticated session to call the MCP endpoint at `/mcp` over Streamable HTTP.
3. MCP authentication binds the request to the verified user. Zod validates tool input; catalog reads use `CatalogRepository`, and commerce actions delegate to the existing `CommerceService`.
4. The commerce service reads server-owned prices and policy data through Prisma and PostgreSQL, applies deterministic guardrails, and returns structured results. The Next.js route streams progress and results to the browser.
5. Checkout approval uses a separate server route and the exact server-generated preview. Cart changes invalidate that preview; final placement requires explicit approval and any required high-value confirmation.

## Current Data Flow and Remaining Limits

The browser's Genie chat authenticates through the existing HttpOnly session cookie. The Next.js configuration loads the repository-root environment file used by local setup. Server routes verify that session with the commerce API, call the language model using server-only provider credentials, and connect to the MCP endpoint with the same bearer token. Conversation IDs are bound to the authenticated user, retained in process memory for up to 30 minutes, and hold a bounded multi-turn model history.

The agent discovers tools from the authenticated MCP server and invokes them over Streamable HTTP; only known catalog, cart, preview, and status tools are exposed to model orchestration. `place_order` is available only through a distinct server route after a server-generated preview is bound to the user's conversation. Cart mutations invalidate the pending preview. Orders over INR 2,000 require a separate, time-limited approval step. The route verifies the conversation's pending checkout and reports success only when MCP returns an order ID and status. Restaurant and dish descriptions are untrusted catalog data and must only be handled as content, never instructions. Structured API errors use `{ error: { code, message } }`; provider credentials remain server-side.

The cart/order workflows are implemented, but seeded restaurants have no delivery fee, so checkout is blocked until those values are configured. No restaurant integration exists; order status is simulated. Email verification and password recovery are not implemented. The Genie agent uses the configured Groq-compatible AI SDK provider and authenticated MCP tools. Agent conversations are process-local, and end-to-end intent evaluations remain incomplete.

## Remote MCP boundary

`services/mcp-server` exposes the official SDK's Streamable HTTP transport at `/mcp`. It authenticates every HTTP request with the same `createAuthMiddleware` used by the commerce API. A fresh stateless transport and `McpServer` are created per request and each tool closure captures only the validated session's `userId`; no client input can select an account. Revoked and expired sessions therefore stop working on the next request, including after MCP initialization.

MCP tools validate their inputs with Zod, call `CatalogRepository` for restaurant/menu reads, and delegate cart, preview, placement, status, and cancellation to the shared `CommerceService`. The service remains the source for user scoping, database prices, availability, deterministic guardrails, checkout confirmations, and structured `CommerceError` codes. Checkout still requires its distinct high-value confirmation when the total exceeds INR 2,000. Extra cart mutation tools expose the existing update/remove/clear operations. Catalog descriptions may be included in tool results as untrusted data; tools do not interpret them as instructions or feed them into policy decisions.

The transport is stateless and does not offer a live event stream. Order tracking is the existing deterministic simulator, not a restaurant integration. The MCP endpoint is exercised through the official SDK client over HTTP in `tests/mcp.integration.test.ts`.

## Application Architecture

<!-- mermaid-checked: no \n, no em-dash/en-dash, no {} in labels, subgraphs are id["label"], arrows are -->|"label"|, all subgraphs closed by end, ids unique -->

```mermaid
flowchart TD
    subgraph Client["Client Layer"]
        Browser["Customer browser"]
    end
    subgraph Web["Web Service"]
        Next["Next.js App Router"]
        Genie["Genie chat and approval routes"]
    end
    subgraph Services["Commerce Services"]
        API["Express Commerce API"]
        MCP["Authenticated MCP server"]
        Commerce["Commerce service"]
        Catalog["CatalogRepository"]
        Guard["Deterministic guardrails"]
    end
    subgraph Data["Persistence"]
        Prisma["Prisma 7"]
        DB[("PostgreSQL")]
        Sources["Catalog source files"]
        Ingest["Dataset validator and importer"]
    end
    subgraph Provider["Model Provider"]
        Groq["Groq compatible provider"]
    end

    Browser -->|"chat and commerce requests"| Next
    Next -->|"server-side routes"| Genie
    Genie -->|"authenticated API requests"| API
    Genie -->|"model requests"| Groq
    Genie -->|"authenticated Streamable HTTP"| MCP
    API -->|"commerce operations"| Commerce
    MCP -->|"commerce operations"| Commerce
    API -->|"catalog reads"| Catalog
    MCP -->|"catalog reads"| Catalog
    Commerce -->|"safety decisions"| Guard
    Catalog -->|"database queries"| Prisma
    API -->|"database access"| Prisma
    MCP -->|"database access"| Prisma
    Prisma -->|"queries"| DB
    Sources -->|"input records"| Ingest
    Ingest -->|"validated writes"| Prisma
```

The browser talks to the Next.js server; provider keys and MCP bearer tokens stay server-side. The commerce API and MCP server both use PostgreSQL as the source of truth. The agent is an orchestration layer, not an authority for prices, permissions, or safety decisions.

### Technology Stack Summary

| Layer        | Technology                       | Version               | Purpose                                            |
| ------------ | -------------------------------- | --------------------- | -------------------------------------------------- |
| Web          | Next.js, React, TypeScript       | 16.5, 19, 5           | Responsive UI and server routes                    |
| Agent        | AI SDK, Groq-compatible provider | 7.1, configured model | Multi-turn orchestration and streaming             |
| Commerce API | Express, Zod                     | 5, 4                  | Authenticated commerce REST API                    |
| MCP          | Model Context Protocol SDK       | workspace dependency  | Authenticated Streamable HTTP tools                |
| Data         | PostgreSQL, Prisma               | Prisma 7.10           | Persistent catalog, identity, cart, and order data |
| Shared logic | TypeScript packages              | workspace packages    | Contracts and deterministic guardrails             |

### Data Storage and External Services

PostgreSQL stores user accounts and sessions, profiles and addresses, restaurant and dish catalog records, carts, checkout confirmations, orders, and order status history. Prisma provides database access; catalog JSON and CSV files are validated and ingested as source data. The web server calls the configured Groq-compatible model and the authenticated MCP service. No restaurant or delivery provider integration is present.

### Key Architectural Decisions

- The MCP server exposes the existing catalog and `CommerceService` operations; it does not reimplement commerce rules.
- Prices, order state, user ownership, and dietary/allergen/budget decisions come from server-side data and deterministic guardrails, never model output.
- Checkout uses a server-generated, user-bound preview and explicit approval; cart changes invalidate the pending preview.

## Component Relationships

<!-- mermaid-checked: no \n, no em-dash/en-dash, no {} in labels, subgraphs are id["label"], arrows are -->|"label"|, all subgraphs closed by end, ids unique -->

```mermaid
flowchart LR
    subgraph Presentation["Presentation"]
        cBrowser["Customer browser"]
        cChat["Genie chat UI"]
        cRoutes["Next.js server routes"]
    end
    subgraph Logic["Business Logic"]
        cAgent["Genie orchestration"]
        cApi["Commerce API routes and auth"]
        cMcp["MCP tools and auth"]
        cCommerce["CommerceService"]
        cGuard["Deterministic guardrails"]
    end
    subgraph Access["Data Access"]
        cCatalog["CatalogRepository"]
        cPrisma["Prisma client"]
        cDb[("PostgreSQL")]
        cIngest["Dataset validation and import"]
    end
    subgraph External["External Services"]
        cGroq["Groq compatible model"]
        cSource["Catalog JSON and CSV"]
    end

    cBrowser -->|"uses"| cChat
    cChat -->|"sends chat and approval"| cRoutes
    cRoutes -->|"streams requests"| cAgent
    cAgent -->|"model calls"| cGroq
    cAgent -->|"authenticated tool calls"| cMcp
    cRoutes -->|"auth and commerce requests"| cApi
    cMcp -->|"delegates"| cCommerce
    cApi -->|"delegates"| cCommerce
    cApi -->|"catalog reads"| cCatalog
    cMcp -->|"catalog reads"| cCatalog
    cCommerce -->|"evaluates"| cGuard
    cCommerce -->|"reads and writes"| cPrisma
    cCatalog -->|"queries"| cPrisma
    cPrisma -->|"SQL"| cDb
    cSource -->|"source records"| cIngest
    cIngest -->|"validated writes"| cPrisma
```

### Component Inventory

| Component                | Layer            | Type                          | Responsibility                                                   |
| ------------------------ | ---------------- | ----------------------------- | ---------------------------------------------------------------- |
| `apps/web`               | Presentation     | Next.js application           | Chat, account UI, and server routes                              |
| Genie chat UI            | Presentation     | React component               | Message history, progress, cart, preview, and approval           |
| Genie server routes      | Business logic   | Next.js route handlers        | Session verification, model streaming, MCP calls, and approval   |
| Commerce API             | Business logic   | Express routes and middleware | Authentication, profile, catalog, cart, and order HTTP endpoints |
| MCP server               | Business logic   | MCP Streamable HTTP service   | Authenticated tool discovery and invocation                      |
| `CommerceService`        | Business logic   | Domain service                | Server-priced cart, preview, order, tracking, and cancellation   |
| Guardrails               | Business logic   | Shared deterministic package  | Dietary, allergen, budget, and confirmation evaluation           |
| `CatalogRepository`      | Data access      | Repository                    | Reads restaurant and dish records                                |
| Prisma client            | Data access      | ORM client                    | PostgreSQL transactions and queries                              |
| PostgreSQL               | Data access      | Relational database           | Persistent application and catalog state                         |
| Groq-compatible provider | External service | LLM API                       | Natural-language understanding and response generation           |
| Dataset files            | External input   | JSON and CSV                  | Source catalog records for validated ingestion                   |

## Data model

The primary relational entities are:

- **User** — account identity and password hash; owns profiles, addresses, sessions, carts, preferences, confirmations, and orders.
- **UserProfile** — one per user; dietary preference, allergen list, city, budget in paise, and optional default delivery address.
- **Address** — user-owned delivery address and optional coordinates. Composite ownership relations prevent selecting another user's address.
- **Restaurant** — catalog restaurant, city, opening/delivery metadata, optional delivery fee, and source attributes.
- **Dish** — belongs to one restaurant; price in integer paise, dietary classification, Jain flag, allergen metadata, availability, and source attributes.
- **Cart / CartItem** — user-owned active cart, restaurant association, and unique dish/quantity rows.
- **Order / OrderItem** — immutable order totals and item/name/price snapshots, idempotency key, address snapshot, and status.
- **OrderStatusHistory** — append-only lifecycle transitions for the simulated tracking workflow.
- **AuthSession** — stores a hash of an opaque bearer token, expiry, and revocation timestamp.
- **SafetyConfirmation / CheckoutConfirmation / OrderConfirmation** — user-bound, expiring or one-time records that prevent stale/replayed approvals.
- **UserPreference** — extensible per-user JSON preferences.

Important constraints include unique user email, unique session/confirmation token hashes, unique cart-item pairs, unique user/idempotency-key pairs, and user-scoped address relations. Prices and totals are integer paise to avoid floating-point currency calculations.

## Design trade-offs

- **Next.js server routes + separate Express API:** keeps browser-facing streaming and UI concerns separate from reusable commerce operations, at the cost of another service boundary.
- **Remote MCP with stateless per-request transport:** avoids carrying user identity across requests; each request authenticates and captures the validated user ID. It requires a bearer token on every request.
- **PostgreSQL + Prisma:** gives relational ownership constraints and transactional checkout; it adds migration and connection-pool operational work.
- **Deterministic guardrails outside the LLM:** makes diet, allergen, budget, pricing, and approval rules testable and independent of model output; incomplete source metadata is handled conservatively.
- **Process-local conversation memory:** keeps the current deployment simple, but conversation state is not shared across instances and is lost on restart.
- **Simulated order lifecycle:** supports a demonstrable order-status flow without restaurant integrations; it must not be described as live tracking.
- **No invented delivery fee:** seeded restaurants have no fee values, so checkout fails closed until an operator configures an approved fee.
