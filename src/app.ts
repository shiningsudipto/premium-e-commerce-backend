import cookieParser from "cookie-parser";
import cors from "cors";
import express, { type RequestHandler } from "express";
import * as helmetModule from "helmet";
import type { HelmetOptions } from "helmet";
import { pinoHttp } from "pino-http";
import { buildOpenApi } from "./contracts/openapi.js";
import { env, isProduction } from "./config/env.js";
import { authenticate } from "./core/authenticate.js";
import { isAllowedOrigin, requireAllowedOrigin } from "./core/csrf.js";
import { errorHandler, notFoundHandler } from "./core/error-handler.js";
import { logger } from "./core/logger.js";
import { connectMongo } from "./mongo/connection.js";
import { rateLimiters } from "./core/rate-limit.js";
import { correlationId, resolveMarket } from "./core/request-context.js";
import { resolveTenant } from "./core/tenant-context.js";
import { healthRouter } from "./modules/health/health.routes.js";
import { routers } from "./routes.js";

// helmet ships separate CommonJS and ESM builds. Some compilers (Vercel's TypeScript build) read the
// CommonJS types, where the middleware is only on `.default`; take it from wherever it is.
// The type is spelled out rather than taken from the module, which those compilers also misread.
const helmet = ((helmetModule as unknown as { default?: unknown }).default ?? helmetModule) as (options?: HelmetOptions) => RequestHandler;

declare module "express-serve-static-core" {
  interface Request {
    // raw body for webhook signature verification
    rawBody?: Buffer;
  }
}

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  // behind a proxy/load balancer in every deployed environment
  app.set("trust proxy", 1);

  // middleware chain (spec §3.3; order matters)
  app.use(correlationId);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as express.Request).ctx.correlationId,
      autoLogging: { ignore: (req) => req.url?.startsWith("/health") ?? false },
    }),
  );
  app.use(helmet());
  app.use(
    cors({
      // configured origins plus the store's own addresses (core/csrf.ts)
      origin: (origin, cb) => cb(null, !origin || isAllowedOrigin(origin)),
      credentials: true,
      exposedHeaders: ["x-request-id", "ratelimit", "ratelimit-policy"],
    }),
  );
  // product imports carry the file in the body (up to 8 MB); everything else keeps the small limit
  app.use("/v1/admin/imports", express.json({ limit: "9mb" }));
  app.use(
    express.json({
      limit: env.BODY_LIMIT,
      verify: (req, _res, buf) => {
        if ((req as express.Request).url.startsWith("/v1/webhooks")) (req as express.Request).rawBody = buf;
      },
    }),
  );

  app.use("/health", healthRouter);
  if (!isProduction) {
    app.get("/v1/openapi.json", (_req, res) => {
      res.json(buildOpenApi());
    });
  }

  app.use(cookieParser());
  app.use(resolveTenant);
  app.use(authenticate);
  app.use(requireAllowedOrigin);
  // API keys share one per-key budget across every route they can reach
  app.use((req, res, next) => (req.actor?.type === "apiKey" ? rateLimiters.publicApi(req, res, next) : next()));
  app.use(resolveMarket);
  for (const r of routers) app.use(r.basePath, r.router);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

// Serverless entry (Vercel looks for a default-exported Express app in src/app.ts). There,
// src/server.ts never runs, so connect MongoDB (audit and delivery logs only) in the background
// here; requests don't wait for it. Locally and on long-running hosts, server.ts starts the app.
if (process.env.VERCEL) {
  void connectMongo().catch((err) => logger.error({ err }, "MongoDB connection failed; audit/search logs unavailable"));
}

const app = createApp();
export default app;
