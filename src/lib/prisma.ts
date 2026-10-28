import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client.js";
import { env } from "../config/env.js";

const adapter = new PrismaPg({ connectionString: env.DATABASE_URL });

// Prisma's 5s default for interactive transactions is too tight for multi-step order
// operations when the database is a network hop away; row locks keep these short anyway.
export const prisma = new PrismaClient({ adapter, transactionOptions: { timeout: 20_000, maxWait: 10_000 } });
