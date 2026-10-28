# 0007 — Phase 1 product decisions (defaults, all changeable in admin)

| Decision                 | Default                                                                                                                                                         | Where to change it                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| D1 Tax display           | Set per market (`Market.taxInclusive`). The seeded Bangladesh market is tax-inclusive.                                                                          | Market settings                                              |
| D3 Guest cart at sign-in | `merge`: quantities are added together                                                                                                                          | `cart.merge_strategy`: `merge`, `replace` or `keep_customer` |
| D4 Stock reservation     | Stock is reserved when the order is placed; carts don't hold stock. Online-payment orders still unpaid after 60 minutes are cancelled and their stock released. | `orders.pending_payment_ttl_minutes` (0 turns it off)        |
| D6 Order numbers         | One global sequence starting at 1001, shown with a prefix (`#1001`)                                                                                             | `orders.number_prefix` (global or per channel)               |

The seeded VAT rate (15%, Bangladesh) and shipping rates are demo values. Replace them before launch.
