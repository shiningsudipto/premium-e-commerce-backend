import pg from "pg";
import { env } from "../config/env.js";
import { roleCache } from "./authenticate.js";
import { clearFlagCache } from "./flags.js";
import { logger } from "./logger.js";
import { OUTBOX_CHANNEL } from "./outbox.js";
import { topologyCache } from "./request-context.js";
import { clearSettingsCache } from "./settings.js";

// Each API instance keeps settings, flags, roles and markets in memory. Outbox NOTIFYs tell
// every instance when one of those changed, so an admin edit applies everywhere at once.
const invalidators: Array<{ match: (type: string) => boolean; clear: () => void }> = [
  { match: (t) => t === "setting.updated", clear: clearSettingsCache },
  { match: (t) => t === "flag.updated", clear: clearFlagCache },
  { match: (t) => t === "role.updated", clear: () => roleCache.clear() },
  { match: (t) => t === "market.updated", clear: () => topologyCache.clear() },
];

const extra: Array<(type: string) => void> = [];

// Modules with their own caches (price lists, custom fields) register here.
export function onChange(handler: (type: string) => void) {
  extra.push(handler);
}

let client: pg.Client | undefined;
let stopped = false;

export async function startChangeListener() {
  stopped = false;
  const connect = async (attempt = 0): Promise<void> => {
    if (stopped) return;
    try {
      client = new pg.Client({ connectionString: env.DATABASE_URL });
      client.on("notification", (msg) => {
        try {
          const { type } = JSON.parse(msg.payload ?? "{}") as { type?: string };
          if (!type) return;
          for (const inv of invalidators) if (inv.match(type)) inv.clear();
          for (const handler of extra) handler(type);
        } catch {
          // malformed payload: ignore
        }
      });
      client.on("error", (err) => {
        logger.warn({ err }, "change listener connection lost; reconnecting");
        void client?.end().catch(() => {});
        setTimeout(() => void connect(attempt + 1), Math.min(30_000, 1000 * 2 ** attempt));
      });
      await client.connect();
      await client.query(`LISTEN ${OUTBOX_CHANNEL}`);
    } catch (err) {
      logger.warn({ err }, "change listener failed to connect; retrying");
      setTimeout(() => void connect(attempt + 1), Math.min(30_000, 1000 * 2 ** attempt));
    }
  };
  await connect();
}

export async function stopChangeListener() {
  stopped = true;
  await client?.end().catch(() => {});
}
