import { Router } from "express";
import mongoose from "mongoose";
import { prisma } from "../../lib/prisma.js";

export const healthRouter = Router();

healthRouter.get("/", async (_req, res) => {
  const postgres = await prisma.$queryRaw`SELECT 1`.then(
    () => "up",
    () => "down",
  );
  const mongo = mongoose.connection.readyState === 1 ? "up" : "down";
  res.json({ status: "ok", postgres, mongo });
});
