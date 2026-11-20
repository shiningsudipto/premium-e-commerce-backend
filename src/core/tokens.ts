import { SignJWT, decodeJwt, errors, jwtVerify } from "jose";
import { env } from "../config/env.js";
import { DomainError } from "./errors.js";

// Audiences share the token format but never a secret: customer and guest tokens use
// CUSTOMER_JWT_SECRET, admin and MFA-challenge tokens use ADMIN_JWT_SECRET (spec §3.4).
// "cart-recovery": abandoned-cart email links; "preview": shareable page/theme previews (signed by staff)
// "newsletter-confirm" / "newsletter-unsubscribe": links in newsletter emails
export type TokenAudience = "store" | "guest" | "admin" | "admin-mfa" | "cart-recovery" | "preview" | "newsletter-confirm" | "newsletter-unsubscribe";

const customerKey = new TextEncoder().encode(env.CUSTOMER_JWT_SECRET);
const adminKey = new TextEncoder().encode(env.ADMIN_JWT_SECRET);
const ISSUER = "premium-ec";

const keyFor = (aud: TokenAudience) => (aud === "admin" || aud === "admin-mfa" || aud === "preview" ? adminKey : customerKey);

export type TokenClaims = { sub: string; aud: TokenAudience; roles?: string[]; sid?: string; imp?: string };

export async function signToken(claims: TokenClaims, ttlSeconds: number): Promise<string> {
  const { sub, aud, ...rest } = claims;
  return new SignJWT(rest)
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(sub)
    .setAudience(aud)
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + ttlSeconds)
    .sign(keyFor(aud));
}

export async function verifyToken(token: string, expected: TokenAudience[]): Promise<TokenClaims> {
  let aud: unknown;
  try {
    aud = decodeJwt(token).aud;
  } catch {
    throw new DomainError("UNAUTHENTICATED", "Malformed token");
  }
  if (typeof aud !== "string" || !expected.includes(aud as TokenAudience)) {
    throw new DomainError("UNAUTHENTICATED", "Token not valid for this API");
  }
  try {
    const { payload } = await jwtVerify(token, keyFor(aud as TokenAudience), {
      issuer: ISSUER,
      audience: aud,
      algorithms: ["HS256"],
    });
    return payload as unknown as TokenClaims;
  } catch (err) {
    if (err instanceof errors.JWTExpired) throw new DomainError("TOKEN_EXPIRED", "Access token expired");
    throw new DomainError("UNAUTHENTICATED", "Invalid token");
  }
}
