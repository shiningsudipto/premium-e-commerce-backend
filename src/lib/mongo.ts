import mongoose from "mongoose";
import { env } from "../config/env.js";

export async function connectMongo() {
  if (!env.MONGODB_URI) {
    console.warn("MONGODB_URI not set, skipping MongoDB connection");
    return;
  }
  await mongoose.connect(env.MONGODB_URI);
  console.log("MongoDB connected");
}

export async function disconnectMongo() {
  await mongoose.disconnect();
}
