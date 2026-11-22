import type { RequestHandler } from "express";
import { ipKeyGenerator, rateLimit, type IncrementResponse, type Options, type Store } from "express-rate-limit";
import { env } from "../config/env.js";
import { prisma } from "../lib/prisma.js";
import { actorKey } from "./actor.js";
import { DomainError } from "./errors.js";

// Postgres-backed store so limits hold across API instances.
class PostgresStore implements Store {
  windowMs = 60_000;
  prefix: string;

  constructor(prefix: string) {
    this.prefix = prefix;
  }

  init(options: Options) {
    this.windowMs = options.windowMs;
  }

  async increment(key: string): Promise<IncrementResponse> {
    const k = `${this.prefix}:${key}`;
    const rows = await prisma.$queryRaw<{ hits: number; resetAt: Date }[]>`
      INSERT INTO "RateLimitHit" ("key", "hits", "resetAt")
      VALUES (${k}, 1, now() + ${this.windowMs} * interval '1 millisecond')
      ON CONFLICT ("key") DO UPDATE SET
        "hits"    = CASE WHEN "RateLimitHit"."resetAt" <= now() THEN 1 ELSE "RateLimitHit"."hits" + 1 END,
        "resetAt" = CASE WHEN "RateLimitHit"."resetAt" <= now() THEN EXCLUDED."resetAt" ELSE "RateLimitHit"."resetAt" END
      RETURNING "hits", "resetAt"`;
    const row = rows[0]!;
    return { totalHits: row.hits, resetTime: row.resetAt };
  }

  async decrement(key: string) {
    await prisma.$executeRaw`UPDATE "RateLimitHit" SET "hits" = GREATEST("hits" - 1, 0) WHERE "key" = ${`${this.prefix}:${key}`}`;
  }

  async resetKey(key: string) {
    await prisma.rateLimitHit.deleteMany({ where: { key: `${this.prefix}:${key}` } });
  }
}

function limiter(name: string, windowMs: number, limit: number): RequestHandler {
  if (!env.RATE_LIMIT_ENABLED) return (_req, _res, next) => next();
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    store: new PostgresStore(name),
    // per actor when known, otherwise per IP
    // ipKeyGenerator groups IPv6 addresses by subnet so one client can't rotate addresses
    keyGenerator: (req) => (req.actor ? actorKey(req.actor) : `ip:${ipKeyGenerator(req.ip ?? "unknown")}`),
    handler: (_req, _res, next) => next(new DomainError("RATE_LIMITED", "Too many requests, slow down")),
  });
}

// Classes named in route definitions (spec §3.3 step 4, §12.2).
export const rateLimiters = {
  auth: limiter("auth", 15 * 60_000, 20),
  checkout: limiter("checkout", 60_000, 20),
  search: limiter("search", 60_000, 120),
  promotions: limiter("promotions", 60_000, 30),
  // newsletter sign-ups per IP: each one can send a confirmation email
  newsletter: limiter("newsletter", 15 * 60_000, 10),
  // AI suggestions cost money per call: 30 per staff member per 10 minutes
  ai: limiter("ai", 10 * 60_000, 30),
  payouts: limiter("payouts", 60 * 60_000, 10),
  // every request made with an API key (public API, spec §11.4)
  publicApi: limiter("public-api", 60_000, 600),
} satisfies Record<string, RequestHandler>;

export type RateLimitClass = keyof typeof rateLimiters;
