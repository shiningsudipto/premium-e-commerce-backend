import mongoose from "mongoose";
import { env } from "../config/env.js";
import { logger } from "../core/logger.js";

// MongoDB holds append-only, high-volume, non-transactional data only (D14, spec §3.7).
// Writes happen from the worker; the API reads (audit view, reports).
export async function connectMongo(): Promise<boolean> {
  if (!env.MONGODB_URI) {
    logger.warn("MONGODB_URI not set; audit log and search logs are unavailable");
    return false;
  }
  if (mongoose.connection.readyState === 1) return true;
  await mongoose.connect(env.MONGODB_URI);
  logger.info("MongoDB connected");
  return true;
}

export async function disconnectMongo() {
  await mongoose.disconnect();
}

export const mongoReady = () => mongoose.connection.readyState === 1;
