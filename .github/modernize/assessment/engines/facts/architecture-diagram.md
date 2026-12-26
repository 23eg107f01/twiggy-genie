# Architecture Diagram

The diagrams show the main service boundaries and the key component relationships for Twiggy Genie.

## Application Architecture

<!-- mermaid-checked: no \n, no em-dash/en-dash, no {} in labels, subgraphs are id["label"], arrows are -->|"label"|, all subgraphs closed by end, ids unique -->

```mermaid
flowchart TD
    subgraph Client["Client Layer"]
        Browser["Customer browser"]
    end
    subgraph Web["Web Service"]
        WebApp["Next.js App Router"]
        Routes["Genie chat and approval routes"]
    end
    subgraph Services["Commerce Services"]
        CommerceAPI["Express Commerce API"]
        MCPServer["Authenticated MCP server"]
        Commerce["CommerceService"]
        Catalog["CatalogRepository"]
        Guardrails["Deterministic guardrails"]
    end
    subgraph Data["Data Layer"]
        Prisma["Prisma 7"]
        Postgres[("PostgreSQL")]
        Files["Catalog source files"]
        Ingestion["Dataset validation and import"]
    end
    subgraph ModelProvider["External Model"]
        Groq["Groq compatible provider"]
    end

    Browser -->|"chat and commerce requests"| WebApp
    WebApp -->|"server-side requests"| Routes
    Routes -->|"profile and catalog requests"| CommerceAPI
    Routes -->|"model requests"| Groq
    Routes -->|"authenticated Streamable HTTP"| MCPServer
    CommerceAPI -->|"delegates commerce operations"| Commerce
    CommerceAPI -->|"catalog reads"| Catalog
    MCPServer -->|"delegates commerce operations"| Commerce
    MCPServer -->|"catalog reads"| Catalog
    Commerce -->|"safety decisions"| Guardrails
    Commerce -->|"database operations"| Prisma
    Catalog -->|"database queries"| Prisma
    Prisma -->|"SQL"| Postgres
    Files -->|"source records"| Ingestion
    Ingestion -->|"validated writes"| Prisma
```

### Technology Stack Summary

| Layer        | Technology                          | Version               | Purpose                                |
| ------------ | ----------------------------------- | --------------------- | -------------------------------------- |
| Web          | Next.js, React, TypeScript          | 16.5, 19, 5           | User interface and server routes       |
| Agent        | AI SDK and Groq-compatible provider | 7.1, configured model | Multi-turn orchestration and streaming |
| API          | Express and Zod                     | 5 and 4               | Authenticated commerce REST endpoints  |
| MCP          | Model Context Protocol SDK          | Workspace dependency  | Authenticated Streamable HTTP tools    |
| Data         | PostgreSQL and Prisma               | Prisma 7.10           | Persistent catalog and commerce state  |
| Shared logic | TypeScript workspace packages       | Workspace packages    | Contracts and deterministic guardrails |

### Data Storage & External Services

PostgreSQL stores users and sessions, profiles and addresses, restaurant and dish records, carts, checkout confirmations, orders, and status history. Prisma provides database access; validated JSON and CSV catalog files are imported into PostgreSQL. The web server calls the configured Groq-compatible model and the authenticated MCP service. There is no restaurant or delivery provider integration.

### Key Architectural Decisions

- MCP delegates to the existing catalog repository and `CommerceService`; it does not reimplement commerce logic.
- Server-side data and deterministic guardrails own identity, pricing, availability, dietary/allergen checks, budget limits, and checkout authorization.
- Checkout requires a fresh, user-bound server preview and explicit approval. Process-local conversation history is bounded and expires.

## Component Relationships

<!-- mermaid-checked: no \n, no em-dash/en-dash, no {} in labels, subgraphs are id["label"], arrows are -->|"label"|, all subgraphs closed by end, ids unique -->

```mermaid
flowchart LR
    subgraph Presentation["Presentation"]
        cBrowser["Customer browser"]
        cChat["Genie chat UI"]
        cRoutes["Next.js server routes"]
    end
    subgraph Business["Business Logic"]
        cAgent["Genie orchestration"]
        cApi["Commerce API routes and auth"]
        cMcp["MCP tools and auth"]
        cCommerce["CommerceService"]
        cGuard["Deterministic guardrails"]
    end
    subgraph DataAccess["Data Access"]
        cCatalog["CatalogRepository"]
        cPrisma["Prisma client"]
        cPostgres[("PostgreSQL")]
        cImport["Dataset validation and import"]
    end
    subgraph External["External Services"]
        cGroq["Groq compatible model"]
        cFiles["Catalog JSON and CSV"]
    end

    cBrowser -->|"uses"| cChat
    cChat -->|"chat and approval"| cRoutes
    cRoutes -->|"orchestrates"| cAgent
    cAgent -->|"model requests"| cGroq
    cAgent -->|"authenticated tool calls"| cMcp
    cRoutes -->|"profile and catalog calls"| cApi
    cApi -->|"delegates"| cCommerce
    cMcp -->|"delegates"| cCommerce
    cApi -->|"catalog reads"| cCatalog
    cMcp -->|"catalog reads"| cCatalog
    cCommerce -->|"evaluates"| cGuard
    cCatalog -->|"queries"| cPrisma
    cCommerce -->|"reads and writes"| cPrisma
    cPrisma -->|"SQL"| cPostgres
    cFiles -->|"source records"| cImport
    cImport -->|"validated writes"| cPrisma
```

### Component Inventory

| Component                | Layer            | Type                          | Responsibility                                                 |
| ------------------------ | ---------------- | ----------------------------- | -------------------------------------------------------------- |
| `apps/web`               | Presentation     | Next.js application           | Chat, account UI, and server routes                            |
| Genie chat UI            | Presentation     | React component               | Message history, progress, cart, preview, and approval         |
| Genie server routes      | Business Logic   | Next.js route handlers        | Session verification, streaming, MCP calls, and approval       |
| Commerce API             | Business Logic   | Express routes and middleware | Authentication, profile, catalog, cart, and order endpoints    |
| MCP server               | Business Logic   | MCP Streamable HTTP service   | Authenticated tool discovery and invocation                    |
| `CommerceService`        | Business Logic   | Domain service                | Server-priced cart, preview, order, tracking, and cancellation |
| Guardrails               | Business Logic   | Shared deterministic package  | Dietary, allergen, budget, and confirmation evaluation         |
| `CatalogRepository`      | Data Access      | Repository                    | Reads restaurant and dish records                              |
| Prisma client            | Data Access      | ORM client                    | PostgreSQL queries and transactions                            |
| PostgreSQL               | Data Access      | Relational database           | Persistent account, catalog, cart, and order state             |
| Groq-compatible provider | External Service | LLM API                       | Natural-language understanding and response generation         |
| Catalog files            | External Input   | JSON and CSV                  | Validated source records for catalog ingestion                 |
