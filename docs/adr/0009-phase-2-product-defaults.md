# 0009 — Phase 2 product decisions (defaults, all changeable in admin)

The plan lists D5, D8 and D20–D23 as blocking Phase 2. Each one is a setting (or tier field) with the spec's default, so nothing waits on a decision and changing it needs no deploy.

| Decision                         | Default                                                                                                         | Where to change it                                     |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| D5 Promotion evaluation order    | `layers`: automatic promotions run before code promotions, each layer by priority                               | `promotions.evaluation_order` (`layers` or `priority`) |
| D7 Refund-to-credit incentive    | 0% bonus                                                                                                        | `returns.store_credit_bonus_percent`                   |
| D8 Review moderation             | Manual: reviews wait in the moderation queue                                                                    | `reviews.auto_approve`                                 |
| D9 Account deletion grace period | 14 days, then anonymization                                                                                     | `privacy.deletion_grace_days`                          |
| D20 Reward and approval per tier | Seeded tiers: **Partner** (default; manual approval, cash) and **Friend referral** (auto-approve, store credit) | Affiliate tiers in admin                               |
| D21 Attribution                  | Last click, 30-day window                                                                                       | `affiliate.attribution_model`, `affiliate.cookie_days` |
| D22 Earning hold start           | Delivery, plus 14 days                                                                                          | `affiliate.hold_starts_at`, `affiliate.hold_days`      |
| D23 Commission basis             | Tax and shipping excluded, discounts not excluded                                                               | `affiliate.commission_basis_excludes`                  |

Other Phase 2 defaults:

- The program commission rule is 10% of the line amount (seeded; edit under affiliate commission rules).
- One promotion code per cart (`promotions.max_codes_per_cart`).
- Returns are accepted for 30 days after delivery; products tagged `final-sale` can't be returned.
- Abandoned-cart emails go only to shoppers who accepted marketing, after 60 idle minutes, once per cart.
- Affiliate terms version `2026-10`; changing it makes every affiliate accept the terms again.
- Seeded promotion: code `WELCOME10`, 10% off a customer's first order, once per customer.
