# Architecture decision records

| #                                          | Decision                                                                       | Status                     |
| ------------------------------------------ | ------------------------------------------------------------------------------ | -------------------------- |
| [0001](0001-shared-types-openapi.md)       | Frontends get types from a generated OpenAPI document (R1)                     | Accepted                   |
| [0002](0002-auth-transport-bff.md)         | Tokens in response bodies; the Next.js BFF owns cookies (D11)                  | Superseded in part by 0012 |
| [0003](0003-job-queue-pg-boss.md)          | pg-boss for jobs and outbox subscribers (D12)                                  | Accepted                   |
| [0004](0004-mongodb-scope.md)              | MongoDB holds append-only logs only, written by the worker (D14)               | Accepted                   |
| [0005](0005-email-templates-handlebars.md) | Handlebars templates stored in Postgres (D19)                                  | Accepted                   |
| [0006](0006-pay-later-orders.md)           | Pay-later (cash on delivery) orders may ship before payment                    | Accepted                   |
| [0007](0007-phase-1-product-defaults.md)   | Defaults for D1, D3, D4 and D6, configurable as settings                       | Accepted                   |
| [0008](0008-module-layout.md)              | Module layout: routes + service + schemas                                      | Accepted                   |
| [0009](0009-phase-2-product-defaults.md)   | Defaults for D5, D7–D9, D20–D23, configurable as settings                      | Accepted                   |
| [0010](0010-phase-2-design-notes.md)       | Phase 2 design notes (promotions, affiliates, returns, pages, themes, privacy) | Accepted                   |
| [0011](0011-phase-3-4-design-notes.md)     | Phase 3–4 design notes and skipped scope                                       | Accepted                   |
| [0012](0012-api-session-cookies.md)        | Browser apps call the API directly; the API sets session cookies               | Accepted                   |
