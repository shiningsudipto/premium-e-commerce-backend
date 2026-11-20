# premium-ec-backend

Express 5 + TypeScript API and background worker for Premium EC. It implements Phases 0–2 of [the implementation plan](../premium-ecommerce-implementation-plan.md): platform foundations, core commerce, and growth features (promotions, affiliates, returns, reviews, page builder, themes, segments, import/export, reports).

- **PostgreSQL** (Prisma 7, `@prisma/adapter-pg`) holds all transactional data.
- **MongoDB** (Mongoose) holds the audit log and search logs only ([ADR 0004](docs/adr/0004-mongodb-scope.md)).
- **pg-boss** on Postgres runs jobs, outbox subscribers and schedules ([ADR 0003](docs/adr/0003-job-queue-pg-boss.md)).

## Running it

```bash
npm install                # also generates the Prisma client
cp .env.example .env       # set DATABASE_URL, MONGODB_URI and the three secrets
npm run db:migrate         # prisma migrate deploy
npm run db:seed            # demo store; prints the Owner login
npm run dev                # API on http://localhost:4000
npm run dev:worker         # worker: outbox, emails, audit log, schedules
```

The seeded Owner must enroll in TOTP MFA at first sign-in (`POST /v1/admin/auth/login` returns `mfa_enrollment_required`). Emails go through Brevo when `BREVO_API_KEY` is set (`EMAIL_FROM` must be a sender verified in Brevo), else through `SMTP_URL`; with neither they are written to the worker log. Mail to reserved test domains (`example.com`, `.test`, …) is always logged, never sent. `npm run email:templates` adds any missing customer email templates (English and Bangla) without overwriting edited ones. Media uploads go to Cloudinary when `CLOUDINARY_URL` is set (`POST /v1/admin/media/upload`, multipart field `file`), else to S3 when `S3_BUCKET` is set; with neither they return `STORAGE_NOT_CONFIGURED`.

| Script                                        | What it does                                                      |
| --------------------------------------------- | ----------------------------------------------------------------- |
| `npm run dev` / `dev:worker`                  | API / worker with reload                                          |
| `npm run build` then `start` / `start:worker` | Production build in `dist/`                                       |
| `npm test`                                    | Unit and integration tests                                        |
| `npm run test:unit`                           | Pure engines and core logic; no database needed                   |
| `npm run test:integration`                    | The real app against `DATABASE_URL` and `MONGODB_URI` (see below) |
| `npm run typecheck`, `lint`, `format`         | `tsc`, ESLint (including module boundaries), Prettier             |
| `npm run openapi`                             | Writes `openapi.json` for the frontends' typed clients            |
| `npm run db:migrate`, `db:seed`               | Apply migrations, seed the demo store                             |

### Integration tests

They run against whatever `DATABASE_URL` and `MONGODB_URI` point to, and refuse to start if the URL looks like production. Each run creates uniquely named staff, customers, products and orders, then deletes them. Cleanup also deletes **every** outbox event created during the run, so don't run the tests against a database whose worker is processing real traffic.

### Frontend end-to-end tests

`src/scripts/e2e-staff.ts` creates temporary staff with a known password and TOTP secret for the admin's Playwright tests in `premium-ec`: `create [role] [--no-mfa]`, `delete <id>`, and `cleanup`, which removes every user the script created. It refuses to run against a production database.

## API surface

The full contract is `openapi.json` (also served at `/v1/openapi.json` outside production).

| Prefix                                                                                                                                                          | Who                                | Highlights                                                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/v1/store/auth`                                                                                                                                                | public                             | guest token, register, login, refresh (rotating), password reset                                                                                                                                                                                            |
| `/v1/store/session`, `/v1/admin/session`                                                                                                                        | browser apps                       | cookie sessions (ADR 0012): sign-in, MFA, refresh, sign-out set httpOnly cookies; cookie-authenticated writes must come from `CORS_ORIGINS`                                                                                                                 |
| `/v1/store/products`, `/categories`, `/collections`, `/search`                                                                                                  | public                             | filters (`option.Color=Tan`, `attr.material=leather`, `vendor`, price, `inStock`), facets, sort, typo-tolerant search, typeahead                                                                                                                            |
| `/v1/store/carts`, `/checkout`                                                                                                                                  | guest or customer                  | repriced cart, shipping quotes, tax, guest→customer merge, idempotent order placement                                                                                                                                                                       |
| `/v1/store/account`, `/orders`                                                                                                                                  | customer                           | profile, addresses, order history (own data only)                                                                                                                                                                                                           |
| `/v1/store/pages`, `/menus`, `/redirects`, `/sitemap/:kind`, `/flags`, `/config`                                                                                | public                             | content and storefront configuration                                                                                                                                                                                                                        |
| `/v1/store/carts/:id/promotion-codes`, `/carts/recover`                                                                                                         | guest or customer                  | promotion codes (the cart explains applied and rejected promotions), abandoned-cart recovery links                                                                                                                                                          |
| `/v1/store/orders/:id/returns`, `/account/store-credit`, `/account/export`, `/account/deletion`                                                                 | customer (guests: their own order) | returns and exchanges, store credit, privacy center                                                                                                                                                                                                         |
| `/v1/store/products/:handle/reviews`, `/questions`, `/theme`, `/affiliate/apply`, `/affiliate/click`                                                            | public or customer                 | reviews and Q&A (flags `reviews`, `qna`), active theme, affiliate application and click beacon (flag `affiliates`)                                                                                                                                          |
| `/v1/affiliate/*`                                                                                                                                               | affiliates                         | own stats, codes, attributed orders (no buyer details), earnings ledger, balance, payouts                                                                                                                                                                   |
| `/v1/admin/auth`                                                                                                                                                | staff                              | login → MFA verify or enroll, refresh, `me` (permissions for UI gating)                                                                                                                                                                                     |
| `/v1/admin/...`                                                                                                                                                 | staff (permission per route)       | products, variants, prices, categories, collections, attributes, inventory, orders (fulfil, mark paid, refund, cancel, hold), customers, shipping, tax, markets, media, content, notification templates, settings, flags, staff, roles, API keys, audit log |
| `/v1/admin/promotions`, `/affiliates`, `/returns`, `/moderation`, `/segments`, `/pages`, `/blocks`, `/themes`, `/imports`, `/exports`, `/data-jobs`, `/reports` | staff (permission per route)       | Phase 2 back office: promotion builder + simulator, affiliate approvals/ledger/payouts, returns queue, review moderation, segments, page builder with versions and previews, themes, import/export, reports                                                 |
| `/v1/store/recommendations`, `/experiments`, `/events`                                                                                                          | public                             | recommendation placements, A/B variant assignments, analytics beacon (funnel and experiment exposures)                                                                                                                                                      |
| `/v1/affiliate/payout-methods`, `/payouts/request`, `/coupon-codes`, `/assets`                                                                                  | affiliates                         | encrypted payout details (shown masked), payout requests, own coupon codes, marketing assets with tracked links and stats                                                                                                                                   |
| `/v1/admin/search`, `/experiments`, `/workflows`, `/approvals`, `/webhooks`, `/affiliate-program`, `/report-builder`, `/dashboard`                              | staff (permission per route)       | Phase 3–4: search tuning, A/B tests, workflow rules, second-approver refunds, outbound webhooks, affiliate fraud queue, payout batches and assets, report builder with scheduled emails, live dashboard (SSE)                                               |
| `/v1/admin/inventory`, `/orders/:id/fulfillments`, `/orders/:id/mark-paid`                                                                                      | staff or API key (scopes)          | public API for 3PL/ERP integrations, 600 requests/min per key                                                                                                                                                                                               |
| `/v1/webhooks/payouts/:provider`                                                                                                                                | providers                          | payout status callbacks (manual provider only for now)                                                                                                                                                                                                      |
| `/v1/webhooks/payments/:provider`                                                                                                                               | providers                          | signature-verified, idempotent callbacks (none in Phase 1: manual payments only)                                                                                                                                                                            |
| `/health/live`, `/health/ready`                                                                                                                                 | probes                             | readiness checks Postgres and the queue; Mongo only degrades it                                                                                                                                                                                             |

Errors always have the shape `{ "code": "INSUFFICIENT_STOCK", "message": "...", "details": ... }`. The codes are listed in `src/core/errors.ts`.

## Layout

```
prisma/schema/*.prisma     data model, split by domain
prisma/migrations/         SQL migrations (search column, GIN indexes and order sequence added by hand)
src/server.ts, worker.ts   process entry points
src/app.ts                 middleware chain (spec §3.3)
src/routes.ts              every router, by surface
src/core/                  auth, permissions, route helper, errors, outbox, audit, settings, flags,
                           idempotency, rate limits, queue, cache invalidation
src/contracts/             shared schemas, settings registry, OpenAPI builder
src/adapters/              payment (manual), email (Brevo, SMTP or log), storage (Cloudinary or S3)
src/modules/<module>/      *.routes, *.service, *.schemas, *.engine, *.states (ADR 0008)
src/jobs/                  outbox dispatcher and subscribers (audit → Mongo, revalidation, emails)
src/mongo/                 Mongo connection and models
src/scripts/               seed, OpenAPI generator
test/                      integration tests
docs/adr/                  decisions made while building
```

## Conventions

- Money is integer minor units plus a 3-letter currency. Mutable admin entities carry a `version` that updates must send back (`VERSION_CONFLICT` on mismatch).
- Code checks permissions, never role names. Roles live in the database and the Owner can edit them.
- Every admin mutation writes an audit event in the same transaction. Domain events go through the transactional outbox (`writeEvent`).
- Order placement and refunds require an `Idempotency-Key` header.
- Business settings are declared in `src/contracts/settings.ts` and resolve market → channel → global → default.
