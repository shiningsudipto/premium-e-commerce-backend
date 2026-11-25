import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { onChange, startChangeListener, stopChangeListener } from "./core/change-listener.js";
import { logger } from "./core/logger.js";
import { getBoss, stopBoss } from "./core/queue.js";
import { prisma } from "./lib/prisma.js";
import { connectMongo, disconnectMongo } from "./mongo/connection.js";
import { clearCustomFieldCache } from "./modules/custom-fields/custom-fields.service.js";
import { clearPriceListCache } from "./modules/pricing/pricing.service.js";
import { clearExperimentCache } from "./modules/experiments/experiments.service.js";
import { clearDomainCache, liveDomains } from "./modules/domains/domains.service.js";

async function main() {
  // Mongo only holds logs; the API serves without it
  await connectMongo().catch((err) => logger.error({ err }, "MongoDB connection failed; audit/search logs unavailable"));
  onChange((type) => {
    if (type.startsWith("price_list.")) clearPriceListCache();
    if (type.startsWith("custom_field.")) clearCustomFieldCache();
    if (type === "experiment.updated") clearExperimentCache();
    if (type === "domain.updated") clearDomainCache();
  });
  // the origin check reads the store's addresses from memory: load them before serving
  await liveDomains().catch((err) => logger.error({ err }, "domains failed to load; retried on next request"));
  await startChangeListener();
  // start the queue client now so the first enqueue (and /health/ready) doesn't wait on it
  void getBoss().catch((err) => logger.error({ err }, "queue failed to start; retried on next use"));

  const server = createApp().listen(env.PORT, () => logger.info(`API listening on http://localhost:${env.PORT}`));

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "shutting down");
    server.close();
    await Promise.allSettled([stopChangeListener(), stopBoss(), prisma.$disconnect(), disconnectMongo()]);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  logger.fatal({ err }, "API failed to start");
  process.exit(1);
});
