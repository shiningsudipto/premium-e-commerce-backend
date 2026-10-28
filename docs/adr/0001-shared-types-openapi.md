# 0001 — Shared types through a generated OpenAPI document

**Context.** The spec assumes a monorepo with a `packages/contracts` package. The backend and storefront are separate projects.

**Decision.** Every route is declared once with `ApiRouter.route()` (`src/core/http.ts`), carrying Zod schemas for its params, query, body and response. That one declaration validates requests, filters responses, and feeds `buildOpenApi()` (`src/contracts/openapi.ts`). `npm run openapi` writes `openapi.json`, and non-production servers also serve it at `/v1/openapi.json`. Frontends generate a typed client from it with `openapi-typescript` and `openapi-fetch`.

Response schemas double as an allowlist: fields they don't declare are stripped before sending, so a handler that returns a whole Prisma row can't leak hashes or costs. Routes without a response schema (mostly admin detail views) return their object as-is.

**Consequences.** No package publishing between repos. Moving to a monorepo later only changes where the schemas live.
