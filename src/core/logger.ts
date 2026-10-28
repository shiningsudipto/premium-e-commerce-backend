import { AsyncLocalStorage } from "node:async_hooks";
import { pino } from "pino";
import { env, isProduction } from "../config/env.js";

export const logger = pino({
  level: env.NODE_ENV === "test" ? "silent" : env.LOG_LEVEL,
  redact: ["req.headers.authorization", "req.headers.cookie", "*.password", "*.passwordHash"],
  ...(isProduction ? {} : { transport: { target: "pino-pretty", options: { singleLine: true } } }),
});

type RequestStore = { correlationId: string };

// Carries the correlation ID through async work so outbox events and logs share it.
export const requestStore = new AsyncLocalStorage<RequestStore>();

export function currentCorrelationId(): string | undefined {
  return requestStore.getStore()?.correlationId;
}
