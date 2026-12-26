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

## Current data flow and remaining limits

The browser's Genie chat authenticates through the existing HttpOnly session cookie. The Next.js configuration loads the repository-root environment file used by local setup. Server routes verify that session with the commerce API, call the language model using server-only provider credentials, and connect to the MCP endpoint with the same bearer token. Conversation IDs are bound to the authenticated user, retained in process memory for up to 30 minutes, and hold a bounded multi-turn model history.

The agent discovers tools from the authenticated MCP server and invokes them over Streamable HTTP; only known catalog, cart, preview, and status tools are exposed to model orchestration. `place_order` is available only through a distinct server route after a server-generated preview is bound to the user's conversation. Cart mutations invalidate the pending preview. Orders over INR 2,000 require a separate, time-limited approval step. The route verifies the conversation's pending checkout and reports success only when MCP returns an order ID and status. Restaurant and dish descriptions are untrusted catalog data and must only be handled as content, never instructions. Structured API errors use `{ error: { code, message } }`; provider credentials remain server-side.

The cart/order workflows are implemented, but seeded restaurants have no delivery fee, so checkout is blocked until those values are configured. No restaurant integration exists; order status is simulated. Email verification and password recovery are not implemented. The Genie agent uses the configured Groq-compatible AI SDK provider and authenticated MCP tools. Agent conversations are process-local, and end-to-end intent evaluations remain incomplete.

## Remote MCP boundary

`services/mcp-server` exposes the official SDK's Streamable HTTP transport at `/mcp`. It authenticates every HTTP request with the same `createAuthMiddleware` used by the commerce API. A fresh stateless transport and `McpServer` are created per request and each tool closure captures only the validated session's `userId`; no client input can select an account. Revoked and expired sessions therefore stop working on the next request, including after MCP initialization.

MCP tools validate their inputs with Zod, call `CatalogRepository` for restaurant/menu reads, and delegate cart, preview, placement, status, and cancellation to the shared `CommerceService`. The service remains the source for user scoping, database prices, availability, deterministic guardrails, checkout confirmations, and structured `CommerceError` codes. Checkout still requires its distinct high-value confirmation when the total exceeds INR 2,000. Extra cart mutation tools expose the existing update/remove/clear operations. Catalog descriptions may be included in tool results as untrusted data; tools do not interpret them as instructions or feed them into policy decisions.

The transport is stateless and does not offer a live event stream. Order tracking is the existing deterministic simulator, not a restaurant integration. The MCP endpoint is exercised through the official SDK client over HTTP in `tests/mcp.integration.test.ts`.

