# 0011 — Phase 3–4 design notes

Scope: the product owner deferred multi-market, multi-location inventory, loyalty/gift cards/store-credit payment, subscriptions/B2B, split shipments/local delivery/pickup, appointments/AR/live chat, and moving more data to Mongo. Everything else in A-Phase 3 and 4 is built. Two affiliate items depend on deferred work and are also left out: loyalty-points rewards and renewal commissions.

**Search (spec §5.4).** Postgres FTS is still enough (D17), so there is no external search adapter. Synonym groups, stop words (`search.stop_words`), query redirects and per-query rules (pin, boost, hide) are tables that the API caches. `buildTsQuery` in `search.engine.ts` expands synonyms into the tsquery. Pinned products come first, hidden ones are removed, and boosted ones rank above the remaining text matches. A redirect is returned as `redirect` on the search response, and the storefront navigates to it.

**Recommendations (spec §6.2).** Manual `ProductRelation` rows (related, complete the look, upsell) come first. Gaps are filled from Postgres: similar products by shared category and tag, co-purchases from orders in the last 180 days, and trending products by recent units sold. Recently viewed products are tracked by the storefront, which sends the IDs. No external adapter is needed yet.

**A/B testing (spec §5.1).** Variants are assigned by a stable hash of the experiment key and visitor ID, so there is no assignment table. The storefront stores the assignments on the cart, and checkout copies them to the order. Results join exposures (Mongo `analytics_events`) to orders by variant and report lift with a two-proportion z-test p-value against control. You can't change the variants of a running experiment, and a stopped experiment can't be restarted.

**Workflow rules (spec §10.4).** Rules subscribe to outbox events (`TRIGGERS`) and run in the worker. Each rule has conditions over a fact object (order, customer, affiliate) and a fixed set of actions. `WorkflowRun` is unique on (rule, event), so a redelivered event never acts twice. `call_webhook` only accepts public HTTPS URLs. Staff can test a rule as a dry run against a real order.

**Second approver.** This applies only to refunds for now. Above `approvals.refund_threshold_minor`, the refund route returns `202` with an `ApprovalRequest` and does not refund. A different staff member who holds `orders.refund` must approve it, and the approval then runs the refund. Requests expire after 7 days.

**Outbound webhooks (spec §11.3).** Subscriptions name the public events they want. The signing secret is encrypted at rest and shown only once. Each delivery is signed with `x-premium-signature: t=<unix>,v1=<HMAC-SHA256(secret, "t.body")>`. pg-boss handles retries, and every attempt is logged in Mongo `webhook_deliveries`, which has a TTL. After `webhooks.max_failures` consecutive failures the subscription is disabled and a `webhook.disabled` event is emitted. Staff can replay a delivery or send a test ping.

**Public API (spec §11.4).** API keys use the same admin routes, through `auth: "adminOrApiKey"` and their scopes. These routes accept keys for now: inventory, fulfillments and mark-paid. API keys have their own rate limit of 600 requests per minute.

**Affiliates (spec §7).**

- Affiliate coupon codes are `PromotionCode` rows with `affiliateId`. By default a code beats the cookie (`affiliate.code_beats_cookie`). The referred buyer's discount is the promotion attached to the code.
- Tiers change automatically every night, based on sales over `affiliate.tier_period_days`. A `tiered` commission rule pays a different percent depending on those period sales.
- The margin cap (`affiliate.margin_cap_*`) either reduces the commission or keeps it and flags it, so the line still meets the minimum margin. Lines with no cost are skipped.
- Fraud flags come from self-referral at checkout, hourly checks of refund rate and click spikes, the margin cap, and staff. If staff confirm a flag, they can suspend the affiliate.
- Payout details are encrypted and only a masked form is shown. Only the Owner can reveal the full details (audited) or export them.
- Payout batches are prepared by staff and approved by the Owner, then exported as CSV and marked paid, or sent through a `PayoutProvider` adapter. Only the manual provider exists. Affiliates may request a payout when `affiliate.payout_schedule` is `on_request`.
- Marketing assets give affiliates tracked links (`&asset=`), and downloads and clicks are counted per day.

**Reports (spec §6.12).** The builder only accepts whitelisted sources, dimensions, metrics and filters (`builder.engine.ts`), so a saved report can never contain SQL. Saved reports can be emailed daily, weekly or monthly as a CSV attachment. The funnel report uses Mongo `analytics_events`, which the storefront sends through the `/v1/store/events` beacon. The worker writes these events in batches.

**Real-time dashboard.** `/v1/admin/dashboard` compares today with the same time yesterday and lists live alerts. Behind the `realtime_dashboard` flag, `/stream` pushes a fresh summary over Server-Sent Events, at most every 2 seconds, driven by the change listener. WebSockets are not needed for a one-way feed.
