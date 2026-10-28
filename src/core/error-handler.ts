import type { ErrorRequestHandler, RequestHandler } from "express";
import { isProduction } from "../config/env.js";
import { Prisma } from "../generated/prisma/client.js";
import { DomainError } from "./errors.js";
import { logger } from "./logger.js";

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new DomainError("NOT_FOUND", `No route for ${req.method} ${req.path}`));
};

function toDomainError(err: unknown): DomainError {
  if (err instanceof DomainError) return err;
  const e = err as { type?: string; status?: number; message?: string };
  // body-parser
  if (e.type === "entity.parse.failed") return new DomainError("VALIDATION_FAILED", "Malformed JSON body");
  if (e.type === "entity.too.large") return Object.assign(new DomainError("BAD_REQUEST", "Request body too large"), { status: 413 });
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === "P2025") return new DomainError("NOT_FOUND", "Record not found");
    if (err.code === "P2002") return new DomainError("ALREADY_EXISTS", "A record with these values already exists");
    if (err.code === "P2003") return new DomainError("BAD_REQUEST", "A referenced record does not exist");
  }
  return new DomainError("INTERNAL_ERROR", isProduction ? "Internal server error" : (e.message ?? "Internal server error"));
}

// Spec §3.3 step 8: domain errors → HTTP status + stable code.
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  const domain = toDomainError(err);
  if (domain.status >= 500) logger.error({ err, path: req.path, correlationId: req.ctx?.correlationId }, "request failed");
  if (res.headersSent) return;
  res.status(domain.status).json({
    code: domain.code,
    message: domain.message,
    ...(domain.details !== undefined && (domain.status < 500 || !isProduction) ? { details: domain.details } : {}),
  });
};
