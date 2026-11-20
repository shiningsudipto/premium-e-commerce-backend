import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import multer from "multer";
import { z, type ZodType } from "zod";
import { isProduction } from "../config/env.js";
import type { Actor } from "./actor.js";
import { DomainError } from "./errors.js";
import { requireFlag } from "./flags.js";
import { withIdempotency } from "./idempotency.js";
import { logger } from "./logger.js";
import { hasPermission } from "./permissions.js";
import { rateLimiters, type RateLimitClass } from "./rate-limit.js";
import type { RequestContext } from "./request-context.js";

export type RouteAuth =
  // anyone, token optional
  | "public"
  // guest token or customer token (carts, checkout)
  | "shopper"
  | "customer"
  | "admin"
  // admin user or API key with the permission as a scope
  | "adminOrApiKey";

type Method = "get" | "post" | "put" | "patch" | "delete";

export type HandlerContext<B, Q, P> = {
  body: B;
  query: Q;
  params: P;
  actor: Actor | undefined;
  ctx: RequestContext;
  req: Request;
  res: Response;
};

type Infer<T> = T extends ZodType ? z.output<T> : undefined;

export type RouteDef<B extends ZodType | undefined = undefined, Q extends ZodType | undefined = undefined, P extends ZodType | undefined = undefined> = {
  method: Method;
  path: string;
  summary: string;
  auth: RouteAuth;
  permission?: string;
  flag?: string;
  idempotency?: "required" | "optional";
  rateLimit?: RateLimitClass;
  body?: B;
  query?: Q;
  params?: P;
  response?: ZodType;
  status?: number;
  // multipart upload: one file in `field` (req.file, kept in memory), other form fields in body
  upload?: { field: string; maxBytes: number };
  handler: (c: HandlerContext<Infer<B>, Infer<Q>, Infer<P>>) => unknown | Promise<unknown>;
};

export type RegisteredRoute = { method: Method; fullPath: string; tag: string; def: RouteDef<any, any, any> };

export class HttpResult {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {}
}

// Every route registers here; the OpenAPI document is generated from this list.
export const routeRegistry: RegisteredRoute[] = [];

function parse<T extends ZodType>(schema: T, value: unknown, where: string): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new DomainError("VALIDATION_FAILED", `Invalid ${where}`, z.flattenError(result.error));
  }
  return result.data;
}

function checkAuth(def: RouteDef<any, any, any>, actor: Actor | undefined) {
  const need = def.auth;
  if (need === "public") return;
  if (!actor) throw new DomainError("UNAUTHENTICATED", "Authentication required");
  const ok =
    (need === "shopper" && (actor.type === "guest" || actor.type === "customer")) ||
    (need === "customer" && actor.type === "customer") ||
    (need === "admin" && actor.type === "admin") ||
    (need === "adminOrApiKey" && (actor.type === "admin" || actor.type === "apiKey"));
  if (!ok) throw new DomainError("FORBIDDEN", "This endpoint is not available to this account type");
  if (def.permission) {
    const granted = "permissions" in actor ? actor.permissions : [];
    if (!hasPermission(granted, def.permission)) {
      throw new DomainError("FORBIDDEN", `Missing permission ${def.permission}`);
    }
  }
}

export class ApiRouter {
  readonly router = express.Router();

  constructor(
    readonly basePath: string,
    readonly tag: string,
  ) {}

  route<B extends ZodType | undefined = undefined, Q extends ZodType | undefined = undefined, P extends ZodType | undefined = undefined>(
    def: RouteDef<B, Q, P>,
  ): this {
    routeRegistry.push({ method: def.method, fullPath: this.basePath + def.path, tag: this.tag, def });

    const middleware: RequestHandler[] = [];
    if (def.rateLimit) middleware.push(rateLimiters[def.rateLimit]);
    if (def.upload) middleware.push(uploadMiddleware(def));

    const handler = async (req: Request, res: Response, _next: NextFunction) => {
      const actor = req.actor;
      checkAuth(def, actor);
      if (def.flag) await requireFlag(def.flag, req.ctx, actor);

      const run = async () => {
        const result = await def.handler({
          body: (def.body ? parse(def.body, req.body, "body") : undefined) as Infer<B>,
          query: (def.query ? parse(def.query, req.query, "query") : undefined) as Infer<Q>,
          params: (def.params ? parse(def.params, req.params, "path parameters") : undefined) as Infer<P>,
          actor,
          ctx: req.ctx,
          req,
          res,
        });
        // a handler can answer with another status (e.g. 202 when an action waits for approval)
        if (result instanceof HttpResult) return { status: result.status, body: result.body };
        return { status: def.status ?? (def.method === "post" ? 201 : 200), body: serialize(def, result) };
      };

      const { status, body } = def.idempotency ? await withIdempotency(req, def.idempotency, run) : await run();
      if (res.headersSent) return;
      if (body === undefined) res.status(status === 200 ? 204 : status).end();
      else res.status(status).json(body);
    };

    this.router[def.method](def.path, ...middleware, handler);
    return this;
  }
}

// Reads a multipart upload, but only for callers allowed to use the route, so nobody can make
// the API buffer files without signing in first.
function uploadMiddleware(def: RouteDef<any, any, any>): RequestHandler {
  const { field, maxBytes } = def.upload!;
  const single = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxBytes, files: 1, fields: 20 } }).single(field);
  return (req, res, next) => {
    try {
      checkAuth(def, req.actor);
    } catch (err) {
      return next(err);
    }
    single(req, res, (err?: unknown) => {
      if (err instanceof multer.MulterError) {
        const message = err.code === "LIMIT_FILE_SIZE" ? `The file is larger than ${Math.round(maxBytes / 1024 / 1024)} MB` : `Upload refused: ${err.message}`;
        return next(new DomainError("VALIDATION_FAILED", message, { code: err.code }));
      }
      next(err);
    });
  };
}

// Response schemas double as an allowlist: undeclared fields are stripped, so internal
// columns (hashes, secrets) can't leak through a handler that returns a whole row.
function serialize(def: RouteDef<any, any, any>, result: unknown): unknown {
  if (result === undefined || !def.response) return result;
  const parsed = def.response.safeParse(result);
  if (!parsed.success) {
    logger.error({ path: def.path, issues: parsed.error.issues }, "response failed its schema");
    if (!isProduction) throw new DomainError("INTERNAL_ERROR", "Response did not match its schema", parsed.error.issues);
    return result;
  }
  return parsed.data;
}
