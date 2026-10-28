import type { Request } from "express";
import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { actorKey } from "./actor.js";
import { sha256 } from "./crypto.js";
import { DomainError } from "./errors.js";

const TTL_HOURS = 24;

type Result = { status: number; body: unknown };

// Idempotency-Key handling (spec §3.3): the first request claims the key by inserting
// a row; retries with the same key and body replay the stored response.
export async function withIdempotency(req: Request, mode: "required" | "optional", run: () => Promise<Result>): Promise<Result> {
  const key = req.header("idempotency-key");
  if (!key) {
    if (mode === "required") throw new DomainError("IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key header is required");
    return run();
  }
  if (key.length > 255) throw new DomainError("BAD_REQUEST", "Idempotency-Key too long");

  const scope = actorKey(req.actor);
  const requestHash = sha256(`${req.method} ${req.originalUrl}\n${JSON.stringify(req.body ?? null)}`);

  try {
    await prisma.idempotencyKey.create({
      data: {
        key,
        scope,
        method: req.method,
        path: req.originalUrl,
        requestHash,
        expiresAt: new Date(Date.now() + TTL_HOURS * 3600_000),
      },
    });
  } catch (err) {
    if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
    const existing = await prisma.idempotencyKey.findUnique({ where: { key_scope: { key, scope } } });
    if (!existing) throw new DomainError("IDEMPOTENCY_IN_PROGRESS", "Retry shortly");
    if (existing.requestHash !== requestHash) {
      throw new DomainError("IDEMPOTENCY_KEY_REUSED", "Idempotency-Key was used with a different request");
    }
    if (existing.statusCode === null) {
      throw new DomainError("IDEMPOTENCY_IN_PROGRESS", "The original request is still being processed");
    }
    return { status: existing.statusCode, body: existing.responseBody ?? undefined };
  }

  try {
    const result = await run();
    await prisma.idempotencyKey.update({
      where: { key_scope: { key, scope } },
      data: { statusCode: result.status, responseBody: (result.body ?? Prisma.JsonNull) as Prisma.InputJsonValue },
    });
    return result;
  } catch (err) {
    if (err instanceof DomainError && err.status < 500) {
      // a definite business answer is stored and replayed like a success
      const body = { code: err.code, message: err.message, details: err.details };
      await prisma.idempotencyKey.update({
        where: { key_scope: { key, scope } },
        data: { statusCode: err.status, responseBody: body as Prisma.InputJsonValue },
      });
    } else {
      // unexpected failure: release the key so the client can retry
      await prisma.idempotencyKey.delete({ where: { key_scope: { key, scope } } }).catch(() => {});
    }
    throw err;
  }
}
