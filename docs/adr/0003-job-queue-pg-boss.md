# 0003 — pg-boss for background jobs

**Decision (D12).** Use pg-boss on the same Postgres database. The worker (`src/worker.ts`) claims outbox events with `FOR UPDATE SKIP LOCKED`, so several workers can run at once. For each event it sends one job per matching subscriber, then marks the event dispatched. Each subscriber has its own queue with 5 retries, exponential backoff, and a shared `dead-letter` queue. `EventReceipt` rows ensure a subscriber handles each event once.

`writeEvent()` calls `pg_notify` inside the transaction, so the worker wakes when it commits; the worker also polls every 5 seconds. API instances listen on the same channel and clear their cached settings, flags, roles and markets.

**Consequences.** No Redis. pg-boss creates its own `pgboss` schema.
