# 0004 — MongoDB scope

**Decision (D14).** MongoDB stores append-only, high-volume data that never takes part in an order or payment transaction.

| Collection    | Written by                                                           | Retention                               |
| ------------- | -------------------------------------------------------------------- | --------------------------------------- |
| `audit_logs`  | the `audit-to-mongo` subscriber, from `audit.recorded` outbox events | `AUDIT_RETENTION_DAYS` (TTL index)      |
| `search_logs` | the `search-log` queue job                                           | `SEARCH_LOG_RETENTION_DAYS` (TTL index) |

Phase 2 adds `affiliate_clicks`, and Phase 3 adds `webhook_deliveries`.

Only the worker writes to Mongo. Audit entries travel through the outbox, so an entry exists exactly when the change it describes was committed. The API reads Mongo for `/v1/admin/audit` and for search suggestions.

**Consequences.** The API and worker both start without Mongo (`MONGODB_URI` empty or unreachable). Audit and search-log writes then wait in the queue and retry.
