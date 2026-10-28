# 0002 — Auth transport: tokens in bodies, cookies in the Next.js BFF

**Context.** D11: shared-parent-domain cookies, or a BFF that proxies API calls.

**Decision.** The API returns access and refresh tokens in JSON and accepts `Authorization: Bearer`. The Next.js apps proxy API calls through their route handlers and keep the tokens in `httpOnly` cookies, so browser JavaScript never sees them and the API needs no CSRF handling.

- **Customers:** a 15-minute access JWT (`aud: store`) and a 30-day opaque refresh token, stored hashed and rotated on every use. Reusing a rotated token revokes the whole token family.
- **Guests:** `POST /v1/store/auth/guest` issues a 30-day guest JWT. Carts and guest orders are tied to its id.
- **Staff:** a separate secret and audience (`admin`). TOTP MFA is required per role (Owner and Admin by default). A session lasts as long as the shortest session limit among the user's roles, and refreshing never extends the session's end.
- **API keys:** `sk_…`, stored hashed and limited to staff permissions the creator holds.

**Consequences.** The storefront and admin BFFs must refresh on `TOKEN_EXPIRED` and forward the `x-market`, `x-locale` and `x-channel` headers.
