# 0010 — Phase 2 design notes

Choices made while building Phase 2 that a reader of the spec or plan wouldn't assume.

**Promotions (spec §8).** The engine is `src/modules/promotions/promotions.engine.ts`, a pure function rather than the `engine/` folder the plan names, so the module-boundary lint rule (`*.engine.ts`) covers it. Discounts compound: each promotion sees what earlier ones left. Order-level discounts are computed once on the total and then allocated across lines, so line discounts always add up exactly; refunds, tax and commission use those per-line amounts. Usage limits are claimed with a conditional `UPDATE` inside the order transaction, so two orders can't both take the last use (`PROMOTION_LIMIT_REACHED`). SCHEDULED and EXPIRED (spec §14.8) are derived from `startsAt`/`endsAt` rather than stored. Not built yet: bundle price, free gift and bonus-points actions (the last two need loyalty and line injection, Phase 3).

**Affiliates (spec §7).** An affiliate's referral codes are `AffiliateLink` rows; `?ref=` deep links and sub-IDs are built by the storefront. The storefront keeps first and last referral in a cookie and sends them on the cart (`PATCH /v1/store/carts/:id { referral }`); the API picks one by the attribution model and snapshots the result, including rejections such as `SELF_REFERRAL`, on the order. Commission resolution adds an _affiliate_ scope between category and tier (the spec lists per-affiliate overrides but leaves them out of the resolution order). Reversals: unpaid earnings that are fully reversed are marked REVERSED; everything else gets a negative REVERSAL entry, so paid history is never rewritten. Store-credit rewards are credited when approved and clawed back the same way. Payouts are manual (prepare → Owner approves → mark paid with a reference); batches and payout providers are Phase 3–4.

**Returns (spec §6.5).** Stock is handled at inspection (restock or write-off), so the refund issued when a return completes never restocks again. Exchanges create a linked zero-priced order that reserves stock like any other. Store-credit returns count the units as refunded on the order line.

**Pages (spec §9.1).** The `Page` row is the working draft; publishing snapshots it as a numbered `PageVersion`, and the storefront reads only the published version, so editing a live page is safe. Phase 1 pages were migrated to version 1. Global sections are pages of kind `SECTION`, referenced by a `section_ref` block. Blocks with a `permission` in the registry (custom HTML) can't be added or edited by staff without it.

**Themes (spec §9.2).** Tokens are validated JSON; the API returns ready-made CSS variables and WCAG AA contrast warnings. Custom CSS needs `theme.css.write` and may not contain `<style>` or `<script>` tags, since the storefront inlines it.

**Privacy (spec §5.8).** Anonymization keeps orders for accounting but strips names, contact details and addresses (country is kept for tax reporting), closes any affiliate profile and archives the account. Deletion is refused while the customer has approved, unpaid affiliate earnings.

**Store credit.** Phase 2 has the ledger and balance views; spending credit at checkout arrives with gift cards in Phase 3.

**Imports (spec §6.2).** The file travels in the request body (up to 8 MB; that route alone has a larger body limit) and is kept on the job row, so no storage bucket is needed yet. Imports always run in the worker; a dry run validates every row and writes nothing.
