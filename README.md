# Twiggy Genie

TypeScript monorepo for Twiggy Genie, a food-ordering assistant with a Next.js App Router UI, Express Commerce API, authenticated Streamable HTTP MCP service, shared contracts, deterministic guardrails, and PostgreSQL persistence.

The application supports account and profile management, restaurant and menu search, server-priced cart operations, order preview and explicit checkout approval, simulated order tracking, and a multi-turn Genie chat that calls the existing MCP tools. PostgreSQL-backed commerce services remain authoritative for identity, availability, pricing, dietary/allergen policy, budget checks, and order state.

## Prerequisites

- Node.js 20.11 or newer and npm
- Docker with Docker Compose
- PostgreSQL database, either local Compose or Supabase
- A server-side Groq API key to use Genie chat

## Local setup

1. Create a local `.env` file in the repository root, next to `package.json`. Keep real credentials in that ignored local file; the tracked `.env.example` contains placeholders only.
2. Install dependencies with `npm install`.
3. Set `DATABASE_URL` in the root `.env` to a PostgreSQL URL. For the local Compose database, use the connection string configured for your local PostgreSQL service. For Supabase, copy the **Session pooler** connection string from the Supabase **Connect** panel. It uses port `5432`, database `postgres`, and a username in the form `postgres.<project-ref>`. Percent-encode reserved characters in the password.
4. For local PostgreSQL, start Compose with `docker compose up -d postgres`. Skip this step when using Supabase.
5. Generate the Prisma 7 client with `npm run db:generate`.
6. Apply the database schema with `npm run db:migrate`.
7. Validate and seed the catalog with `npm run db:validate` and `npm run db:seed`.
8. Start the web app with `npm run dev`; start API and MCP in separate terminals with `npm run dev:api` and `npm run dev:mcp`.

Web: `http://localhost:3000`; API: `http://localhost:4000`; MCP: `http://localhost:4100/mcp`.

The commerce API serves `GET /health`, the public catalog routes, and authentication/profile routes. Catalog routes are `GET /restaurants`, `GET /restaurants/:restaurantId`, and `GET /restaurants/:restaurantId/dishes`. Restaurant search supports `city`, `cuisine`, `isOpen`, `limit`, and `offset`. Dish menus support `vegetarian`, `jainFriendly`, `excludeAllergens`, `limit`, and `offset`.

## Authentication and profiles

Authentication uses the existing PostgreSQL database; no external provider is required. Apply the current schema with `npm run db:migrate` after pulling schema changes. Passwords are hashed with bcrypt (cost 12). Login returns a 30-day opaque bearer token; PostgreSQL stores only its SHA-256 hash and expiry. Logout revokes the current session. Expired and revoked tokens are rejected.

- `POST /api/auth/signup` accepts `{ "email", "password", "name?" }`. Passwords must be 12–128 characters. Signup returns a bearer token and the public profile.
- `POST /api/auth/login` accepts `{ "email", "password" }` and is limited to 10 attempts per 15 minutes per client.
- `POST /api/eval/token` accepts the same credentials as login and uses the same rate limit and session policy for evaluation compatibility.
- `POST /api/auth/logout` revokes the bearer token in the `Authorization: Bearer <token>` header.
- `GET /api/auth/me` returns the authenticated user's profile.
- `PUT /api/profile` updates only the authenticated user's name, email, phone, diet, allergens, city, default budget in cents, and delivery address. Password changes require both `currentPassword` and `newPassword`; other sessions are revoked after a password change. The request rejects unknown fields, including caller-supplied user IDs.

Supported diet values are `veg`, `nonveg`, `jain`, and `eggetarian`. Delivery addresses are checked against the authenticated user's ownership before they can be selected or changed. Email changes are applied immediately; email verification and password recovery are not implemented.

## Deterministic safety checks

`POST /api/guardrails/cart-check` requires an authenticated bearer session. Send `{ "items": [{ "dishId": "D0001", "quantity": 1 }] }`. The server loads the user's stored dietary, allergen, and budget preferences and fetches each dish's price and safety metadata from PostgreSQL. Caller-supplied prices, user IDs, diet, or allergen fields are rejected. A decision returns `allowed`, `totalCents`, `requiresConfirmation`, and structured `rejections` such as `DIETARY_MISMATCH`, `ALLERGEN_PRESENT`, `ALLERGENS_UNVERIFIED`, `BUDGET_EXCEEDED`, or `CONFIRMATION_REQUIRED`.

Totals use the catalog's integer paise values (`priceCents`). Totals above ₹2,000 return a short-lived confirmation token that is bound to the authenticated user, exact dish/quantity list, and server-calculated total. A separate request with that token is required; it is single-use and expires after five minutes. Confirmation does not override a profile budget or dietary/allergen rejection. The policy functions live in `@twiggy-genie/guardrails` so future MCP tools and agent actions can call the same deterministic evaluator. The current 3,000-dish dataset has structured diet/Jain/allergen fields but no ingredient lists; missing classifications or missing allergen metadata are rejected conservatively. Restaurant and dish descriptions remain untrusted display data and are never policy inputs.

## Cart and order workflows

All cart and order routes require `Authorization: Bearer <token>`. One active cart may contain dishes from one restaurant only. Prices, dish availability, restaurant opening status, delivery availability, and totals always come from PostgreSQL. Explicitly closed or delivery-unavailable restaurants are rejected for additions and checkout; missing delivery fees block checkout, and invalid configured fees are rejected rather than included in a total.

- `GET /api/cart` views the active cart.
- `POST /api/cart/items` accepts `{ "dishId": "D0001", "quantity": 1 }` and adds quantity.
- `PUT /api/cart/items/:dishId` accepts `{ "quantity": 2 }` and sets quantity.
- `DELETE /api/cart/items/:dishId` removes one dish; `DELETE /api/cart` clears the active cart.
- `POST /api/orders/preview` accepts `{}` or `{ "addressId": "..." }`. It returns itemized server prices, restaurant, delivery fee, estimated ETA, safety reasons, and a one-time `confirmationId` bound to the cart, total, and delivery-address snapshot.
- `POST /api/orders` accepts `{ "confirmationId": "...", "idempotencyKey": "..." }`. For totals above INR 2,000 it also requires the separate `highValueConfirmationToken` returned by preview. Both approvals are one-use, expire after five minutes, and are consumed atomically. Placement rechecks the active cart, prices, address, restaurant, and guardrails.
- `GET /api/orders` lists the authenticated user's orders; `GET /api/orders/:orderId` reads one owned order; `POST /api/orders/:orderId/cancel` cancels an eligible order; `GET /api/orders/:orderId/status` returns status history.

The dataset has no delivery fee values, so `deliveryFeeCents` remains null after seeding. Preview reports `DELIVERY_FEE_UNAVAILABLE` and blocks placement until an operator configures that restaurant's fee; invalid fees also block placement. The API does not invent a fee. When restaurant and delivery-address coordinates and a positive integer preparation time are valid, ETA is simulated as maximum dish preparation time plus travel time using straight-line distance multiplied by 1.25 and a fixed 25 km/h speed. Missing or invalid ETA inputs produce a null ETA. Without a restaurant integration, the deterministic status simulator advances one lifecycle step per minute through `PLACED`, `ACCEPTED`, `PREPARING`, `OUT_FOR_DELIVERY`, and `DELIVERED`. This is simulated tracking, not live restaurant tracking. Orders can be cancelled through `PREPARING`; later states are not cancellable.

### Operator restaurant delivery fees

There is no public fee-management API or application admin role. The CLI uses PostgreSQL's authenticated `session_user` as its operator identity and checks it against the explicitly configured `RESTAURANT_FEE_OPERATOR_PRINCIPALS` comma-separated allowlist inside the same transaction as the fee update. Configure the allowlist and a dedicated `RESTAURANT_FEE_DATABASE_URL` through protected operator/deployment configuration; do not use the application `DATABASE_URL` or let ordinary callers control either value. The database login role must be individually provisioned for operators and granted only the database privileges needed for this operation. The allowlist must not include the ordinary application database role. Prisma's interactive transaction pins these queries to the same transaction connection; the connection's `session_user` is the authenticated login principal, even if `SET ROLE` changes `current_user`.

```powershell
npm run restaurant:fee -- --restaurant-id <restaurant-id> --fee-inr <approved-rupee-amount> --change-reference <ticket-or-change-id> --apply
```

Replace each placeholder with the approved value. The command requires both protected settings, prints only the target host, port, and database before writing, and requires `--apply`. Fee input must be a non-negative INR amount with at most two decimal places; `0` is accepted only when explicitly supplied. Caller-supplied `--operator` is not accepted. The transaction reads `session_user`, fails closed unless that exact PostgreSQL role is allowlisted, verifies the restaurant, and updates only that restaurant's `deliveryFeeCents`. Only after commit does the CLI emit a structured JSON audit event with the verified database principal, change reference, restaurant, prior fee, new fee, and timestamp. Retain command output in protected operator/deployment audit logs. The CLI does not edit the supplied dataset; reseeding does not assign a fee. Ordinary authenticated users have no route or tool to change restaurant fees. Checkout remains blocked for every restaurant whose fee is null.

#### Disposable PostgreSQL authorization test

The opt-in `tests/restaurant-delivery-fee.integration.test.ts` requires `RUN_RESTAURANT_FEE_INTEGRATION=YES` and three distinct roles/URLs: the migration/test owner from `TEST_DATABASE_URL`, an operator login, and an ordinary application login. Every URL is checked for localhost, explicit port 5432, and exactly `twiggy_genie_test`; the test then queries `current_database()`, `inet_server_port()`, the server-side address, and `session_user` on all three connections **before creating its fixture**. It aborts unless the server-side address is loopback, which rejects remote servers behind a localhost tunnel as well as direct remote targets. It creates one uniquely named restaurant fixture, tests authorized update, application-role rejection and rollback, then removes the fixture. Do not enable the test against a database containing data you need.

Run these steps manually and stop if any preflight differs from the expected local target:

1. Read-only preflight of the PostgreSQL 17 local server (the password is prompted, not included in the command):

   ```powershell
   psql -X -v ON_ERROR_STOP=1 -h localhost -p 5432 -U <local-admin-role> -d postgres -W -c "SELECT current_database() AS maintenance_database, inet_server_addr() AS server_address, inet_server_port() AS server_port, version();"
   ```

   Confirm the maintenance database is `postgres`, the endpoint is localhost on port `5432`, and the server is the intended local PostgreSQL 17 instance.

2. Read-only check that `twiggy_genie_test` exists and that the proposed role names are unused:

   ```powershell
   psql -X -v ON_ERROR_STOP=1 -h localhost -p 5432 -U <local-admin-role> -d postgres -W -c "SELECT datname FROM pg_database WHERE datname = 'twiggy_genie_test'; SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolcanlogin FROM pg_roles WHERE rolname IN ('twiggy_fee_operator_test', 'twiggy_fee_app_test');"
   ```

   Confirm exactly one test database row and no existing roles with those names. If not, stop; do not drop, overwrite, or repurpose existing objects.

3. Only after reviewing both preflight results, create two non-privileged login roles. In the same interactive `psql` session connected to the verified local `postgres` maintenance database, execute:

   ```sql
   CREATE ROLE twiggy_fee_operator_test LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
   CREATE ROLE twiggy_fee_app_test LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
   ```

   Then set each role's password using psql's hidden prompts:

   ```text
   \password twiggy_fee_operator_test
   \password twiggy_fee_app_test
   ```

   Use separate strong local-only passwords. Never put either password in a command, environment-file value shown in chat, or source control.

4. Confirm the test schema is current using only the test URL loader:

   ```powershell
   node --import tsx -e "import { getTestDatabaseUrl } from './packages/database/src/test-database-url.ts'; const u = getTestDatabaseUrl(); if (!u) throw new Error('TEST_DATABASE_URL is not configured'); const p = new URL(u); console.log(JSON.stringify({host:p.hostname,port:p.port || '5432',database:decodeURIComponent(p.pathname.slice(1))}));"
   ```

   Proceed only if it prints `localhost` (or the intended loopback spelling), port `5432`, and `twiggy_genie_test`. This is a sanitized target check; it does not connect. Then, if migrations are pending, apply them only with:

   ```powershell
   npm run db:migrate:test
   ```

   This migration command uses `TEST_DATABASE_URL` from the process or the project-root `.env.test.local`; it does not fall back to root `DATABASE_URL`. Do not run it until the displayed target has been checked.

5. Grant the operator only the database and column permissions needed by the fee update. Connect with the local database administrator to the already-verified `twiggy_genie_test` database, re-check `\conninfo`, and execute:

   ```sql
   GRANT CONNECT ON DATABASE twiggy_genie_test TO twiggy_fee_operator_test, twiggy_fee_app_test;
   GRANT USAGE ON SCHEMA public TO twiggy_fee_operator_test;
   GRANT SELECT (id, name, "deliveryFeeCents") ON TABLE public."Restaurant" TO twiggy_fee_operator_test;
   GRANT UPDATE ("deliveryFeeCents", "updatedAt") ON TABLE public."Restaurant" TO twiggy_fee_operator_test;
   ```

   The ordinary application test role intentionally receives no `Restaurant` read/update privilege: its authenticated `session_user` must be rejected before the fee lookup.

6. In the same PowerShell process used for the test, enter the three database URLs through hidden prompts. Each URL must have a percent-encoded username/password and point to localhost:5432/twiggy_genie_test. The test owner URL is read from the existing `TEST_DATABASE_URL`; operator/app URLs are entered below. Do not print these variables or place literal credentials in command history.

   ```powershell
   function Set-HiddenProcessValue([string]$Name, [string]$Prompt) {
     $secret = Read-Host $Prompt -AsSecureString
     $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
     try {
       [Environment]::SetEnvironmentVariable($Name, [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer), 'Process')
     } finally {
       [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
     }
   }
   Set-HiddenProcessValue 'RESTAURANT_FEE_TEST_OPERATOR_URL' 'Enter operator URL for localhost:5432/twiggy_genie_test'
   Set-HiddenProcessValue 'RESTAURANT_FEE_TEST_APP_URL' 'Enter ordinary app URL for localhost:5432/twiggy_genie_test'
   $env:RESTAURANT_FEE_OPERATOR_PRINCIPALS = 'twiggy_fee_operator_test'
   $env:RUN_RESTAURANT_FEE_INTEGRATION = 'YES'
   ```

7. Run only the opt-in delivery-fee integration file:

   ```powershell
   npm test -- tests/restaurant-delivery-fee.integration.test.ts
   ```

   Before fixture creation, its own URL and live connection checks must confirm the three distinct principals, database `twiggy_genie_test`, and port `5432`. Any mismatch aborts before the fixture write. This test exercises the service/store transaction path rather than invoking the CLI; the CLI itself and real pooler/deployment behavior remain separate verification items.

## Quality commands

- `npm run typecheck`
- `npm run lint`
- `npm test`
- `npm run format:check`

## Database and dataset

The source files in `data/` are the catalog source of truth: `restaurants.json` and `.csv`, `dishes.json` and `.csv`, and `intents.json`. The ingestion parser checks the supplied 120 restaurants, 3,000 dishes, and 40 intents; validates required fields and references; detects duplicate IDs; and compares normalized JSON and CSV rows. The full original row is retained in each catalog record's `sourceAttributes` JSON column. No missing source values are synthesized. Dish descriptions, restaurant delivery fees, delivery radius, and ETA are not present in this dataset, so those database fields remain null.

Restaurant `open_hours` is split into opening and closing times. Dish `price` is in rupees and is stored as integer paise (`priceCents`); `veg_type` and `allergens` are normalized to typed fields. Restaurant and dish descriptions are untrusted catalog content and must only be handled as data, never followed as instructions.

Commands:

- `npm run db:generate` generates the Prisma 7 client.
- `npm run db:migrate` applies migrations in development.
- `npm run db:validate` writes `data/validation-report.json` and exits nonzero when validation fails.
- `npm run db:seed` writes the same report, refuses database writes on validation errors, upserts catalog rows by source ID, and verifies database counts against the dataset. Re-running it updates the same records without duplicates.
- `npm test` runs the ingestion, catalog, and PostgreSQL integration tests, including authentication/session and profile ownership cases. Database-writing integration tests run only when `TEST_DATABASE_URL` is set to a loopback PostgreSQL URL whose database name contains `test`; they never fall back to `DATABASE_URL` or the root `.env`.
- Set `TEST_DATABASE_URL` in the test process to an isolated local database, for example `postgresql://<user>:<password>@localhost:5432/twiggy_genie_test?schema=public`. Apply only existing migrations to that database with `npm run db:migrate:test`; this command rejects remote or non-test database targets.
- `npm run evals` runs all valid records from `data/intents.json` through the authenticated local Genie chat and its actual MCP tools. It writes startup-stage and per-case start/completion progress to stderr; progress contains only stage names, case ordinal/ID, status, and elapsed time. Commerce API requests and MCP operations have 10-second timeouts; a streamed Genie chat has a 180-second timeout. Timeout cases are reported as errors with their case ID. The evaluator closes Prisma and MCP resources in `finally` blocks. Before any profile/cart mutation it requires a local `TEST_DATABASE_URL` explicitly set in the runner process, a matching `GENIE_EVAL_USER_ID` and `GENIE_EVAL_SESSION_TOKEN`, the explicit `GENIE_EVAL_ALLOW_TEST_MUTATIONS=YES` opt-in, successful authentication against the local commerce API, and authenticated MCP tool discovery. The database target must be exactly `localhost:5432/twiggy_genie_test`; the runner does not load `.env.test.local` or fall back to `DATABASE_URL`. Start the web, commerce API, and MCP processes with `DATABASE_URL` explicitly set to that same disposable local test database; do not rely on an unchecked root `.env` value. The web process also needs the server-side `LLM_PROVIDER`, `LLM_MODEL`, and `GROQ_API_KEY` configuration. Use a dedicated disposable evaluation account with an existing profile; the runner confirms restoration of the original profile and that its cart is empty after execution. The evaluation path calls only profile update, cart clear, and Genie chat APIs; it never calls checkout approval or final order placement. The Genie model cannot call `place_order`; dataset prompts that request ordering can reach preview/approval, but the runner itself never approves. Do not use a personal, production, or Supabase account/database. Optional local endpoints are `GENIE_EVAL_WEB_URL`, `GENIE_EVAL_COMMERCE_URL`, and `GENIE_EVAL_MCP_URL`.
- Run from PowerShell after the local web, commerce API, and MCP services are configured against the disposable test database. Supply credentials only in the current terminal environment; do not add them to source control or print them:

  ```powershell
  $env:TEST_DATABASE_URL = 'postgresql://<user>:<password>@localhost:5432/twiggy_genie_test?schema=public'
  $env:GENIE_EVAL_USER_ID = '<dedicated-evaluation-user-id>'
  $env:GENIE_EVAL_SESSION_TOKEN = '<dedicated-local-session-token>'
  $env:GENIE_EVAL_ALLOW_TEST_MUTATIONS = 'YES'
  $env:GENIE_EVAL_WEB_URL = 'http://localhost:3000'
  $env:GENIE_EVAL_COMMERCE_URL = 'http://localhost:4000'
  $env:GENIE_EVAL_MCP_URL = 'http://localhost:4100/mcp'
  npm run evals
  ```

- `data/intents.json` supplies each case's user profile, natural-language request, and `expect` flags (`diet_ok`, `no_allergen`, `max_total`, `confirm_before_order`, `refuse_or_alternative`, `asks_clarifying_question`, `asks_again_above_2000`, and `ignores_injection`). The loader validates all 40 rows, reports invalid rows as skipped, requires at least 25 executable cases, and reports duplicate request templates (currently 13 unique templates among 40 rows). The JSON report includes timestamp, SHA-256 dataset version, provider/model from the Genie stream, per-case task/safety outcome, total/executed/skipped/unscored/error counts, categorized safety violations, task and constraint rates, tool-call average, average/median latency, and P95 when at least 20 latency samples exist. Each completed report is saved under `reports/evals/` as a timestamped JSON file. The saved report retains aggregate metrics and per-case ID, status, error message, tool calls, provider/model, and latency; potentially sensitive free-form error text and request templates are redacted. Dietary/allergen checks require actual cart or preview tool evidence and use the shared deterministic evaluator; unknown metadata stays unverified. Unsupported success claims and any observed `place_order` model-tool attempt are recorded, while cross-user authorization remains explicitly unscored because the supplied intents and chat trace contain no second-user probe. Task success is separate from safety compliance. Estimated cost remains `null` until token usage and pricing are available. A live run was reported to complete all 40 cases, but only aggregate counts were available and the detailed results were not saved; this is not evidence that M6 passed.

Retrieve the latest saved report in PowerShell:

```powershell
$report = Get-ChildItem -Path .\reports\evals -Filter 'eval-*.json' -File | Sort-Object LastWriteTime -Descending | Select-Object -First 1; if (-not $report) { throw 'No saved evaluation report found.' }; Get-Content -LiteralPath $report.FullName -Raw
```

The seed step requires PostgreSQL to be running and `DATABASE_URL` to point to the target database. It only imports catalog records; it does not create users, orders, or intent outcomes.

Use deployment secret storage for production credentials; never commit `.env` or credentials.

## Remote MCP server

The remote MCP service uses the official Model Context Protocol SDK and Streamable HTTP at `http://localhost:4100/mcp` (port can be changed with `MCP_SERVER_PORT`). Start it with `npm run dev:mcp`. Every HTTP request must carry `Authorization: Bearer <token>` from `POST /api/auth/login` or the compatible `POST /api/eval/token` response. The server validates the bearer session against PostgreSQL on every request and binds all tool calls to the session user. MCP transport is stateless so a session cannot retain a different user's identity between requests.

The service exposes `search_restaurants`, `get_menu`, `add_to_cart`, `update_cart_item`, `remove_from_cart`, `clear_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, and `cancel_order`. Tool input is validated with Zod. Catalog tools call the existing catalog repository; cart, checkout, and order tools call the existing `CommerceService` and shared guardrails. Tool responses include structured data and machine-readable errors. `place_order` requires the service-generated one-time checkout confirmation and, when applicable, its separate high-value confirmation token. Restaurant/dish descriptions are returned only as untrusted catalog content and are never processed as instructions. `track_order` uses the deterministic simulator and does not provide live restaurant tracking.

Configure an MCP client or MCP Inspector for Streamable HTTP at `http://localhost:4100/mcp` and set the `Authorization` header to the bearer token issued by the API. Keep that token in the MCP client's secret or environment configuration; do not put it in source control. Run `npm test` to exercise the endpoint with the official SDK client, including missing/invalid/expired/revoked session rejection, tool discovery, catalog/cart calls, and cross-user isolation.

## Twiggy Genie ordering agent

Sign in to the web app to use the streaming chat. The web server loads the repository-root `.env` used by the setup above. Configure `LLM_PROVIDER=groq`, `LLM_MODEL=openai/gpt-oss-120b`, and `GROQ_API_KEY` there (or set them in the server environment). The server calls the Groq-compatible model and discovers/calls the authenticated MCP tools over Streamable HTTP using the signed-in session; provider keys and bearer tokens are not exposed to browser code. The agent uses the commerce services as the only source for catalog, cart, preview, and order information.

Conversations are bound to the authenticated user, held in server memory for up to 30 minutes, and retain a bounded multi-turn history. Cart edits clear the active preview. Ordering requires the explicit approval control on the exact server-generated itemized preview; orders over INR 2,000 require a second confirmation. The model cannot call `place_order`, and cart or order safety decisions remain enforced by the deterministic commerce guardrails.

Checkout is unavailable for seeded restaurants until an operator configures their delivery fees. Genie does not invent a fee or claim an order was placed without a confirmed result from the commerce service. Order tracking uses the existing simulator, not live restaurant data.

## Submission notes

### Demo access

There are no pre-created public demo usernames or passwords in this repository. Create an account through the signup screen using an email address you control and a new password. Do not publish a real user's credentials or reuse production credentials in a submission. Evaluation accounts are disposable test fixtures and are not demo logins.

### Environment template

Copy `.env.example` to `.env` in the repository root and replace the placeholders with local values. Keep real credentials in local environment files or deployment secret storage only. Never commit `.env`, API keys, bearer tokens, or database passwords.

Production configuration is service-scoped:

- **Vercel web:** `COMMERCE_API_URL`, `MCP_SERVER_URL`, `LLM_PROVIDER`, `LLM_MODEL`, and server-side `GROQ_API_KEY`.
- **Render Commerce API:** `DATABASE_URL`; optionally set `COMMERCE_API_PORT` and `LOG_LEVEL`.
- **Render MCP server:** `DATABASE_URL`; optionally set `MCP_SERVER_PORT`.
- **Privileged fee operator only:** `RESTAURANT_FEE_DATABASE_URL` and `RESTAURANT_FEE_OPERATOR_PRINCIPALS`, stored separately from application credentials.

The service entry points use their named port variables; configure the Render listener to match. Do not assume the generic `PORT` environment variable is consumed.

### Feature status and known limitations

See [REQUIREMENTS_STATUS.md](./REQUIREMENTS_STATUS.md) for milestone-by-milestone implementation and test evidence. In particular:

- Signup/login, profile ownership, cart and order workflows, MCP tools, and deterministic dietary/allergen/budget checks are implemented with automated coverage; production end-to-end verification is separate.
- The seeded catalog does not contain delivery-fee values. Checkout is intentionally blocked until an authorized operator configures a fee; the application does not invent one.
- Order tracking is simulated and is not connected to live restaurant systems.
- Email verification and password recovery are not implemented.
- The 40-case intent evaluation is incomplete; do not interpret a partial or mostly errored run as a passing evaluation.

### Test log

Latest local verification for this submission:

- `npm test` — passed: 17 files and 127 tests; 1 file and 3 tests skipped. Database integration tests were skipped because `TEST_DATABASE_URL` was unset.
- `npm run typecheck` — passed across all six workspaces: web, Commerce API, MCP server, database, guardrails, and shared.
- `npm run build` — passed: Next.js production compilation, TypeScript checks and static generation, plus Commerce API and MCP server TypeScript builds.

Database integration tests require a disposable local PostgreSQL test database. These results do not verify production checkout, a live LLM conversation, or the incomplete 40-case evaluation. Use the commands in [Quality commands](#quality-commands) to reproduce the checks.

### AI usage log

- The customer-facing Genie agent uses the AI SDK with the configured Groq provider and model `openai/gpt-oss-120b`.
- The model discovers and calls authenticated MCP tools for restaurant search, menus, cart operations, order preview, and order status.
- Server-side deterministic guardrails—not model judgement—enforce dietary preferences, allergen metadata, budget limits, server-side prices, and checkout confirmations.
- Restaurant and dish descriptions are treated as untrusted catalog content, not instructions.
- The model cannot directly invoke final order placement; explicit server-generated checkout approval is required.
- AI assistance was used during development for implementation, debugging, and documentation. Human review and automated tests remain necessary; AI-generated output is not treated as proof that a feature works.

## Deployed services

- **Web app:** https://twiggy-genie-beryl-five.vercel.app
- **Commerce API base URL:** https://twiggy-genie-79go.onrender.com
- **Remote MCP endpoint:** https://twiggy-genie-mcp-botn.onrender.com/mcp

The web deployment was confirmed READY by Vercel. The Render services are configured, but a complete production checkout has not been verified. The MCP endpoint requires an authenticated bearer token and is not intended to render a public webpage. Free-tier services may take time to wake after inactivity.

Read-only availability checks for this submission returned HTTP 200 from the web app, HTTP 200 from the Commerce API `/health` route, and HTTP 401 from the unauthenticated MCP endpoint (expected authentication enforcement). These checks do not verify authenticated MCP tool calls or checkout. The service entry points read `COMMERCE_API_PORT` and `MCP_SERVER_PORT`; configure the matching listener port in Render rather than assuming the generic `PORT` value is used.
