import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import * as inventory from "./inventory.service.js";

const level = z.object({
  id: z.string(),
  variantId: z.string(),
  locationId: z.string(),
  onHand: z.number(),
  reserved: z.number(),
  available: z.number(),
  incoming: z.number(),
  lowStockThreshold: z.number().nullable(),
  updatedAt: z.date(),
});

const manualReasons = z.enum(["RECEIVED", "CORRECTION", "DAMAGED", "SHRINKAGE", "CYCLE_COUNT", "RETURN_RESTOCK"]);

export const inventoryRouter = new ApiRouter("/v1/admin/inventory", "Inventory")
  .route({
    method: "get",
    path: "/variants/:id",
    summary: "Stock levels for a variant by location",
    auth: "adminOrApiKey",
    permission: "inventory.read",
    params: idParam,
    response: z.array(level.extend({ location: z.object({ id: z.string(), name: z.string(), handle: z.string() }) })),
    handler: ({ params }) => inventory.levelsForVariant(params.id),
  })
  .route({
    method: "get",
    path: "/variants/:id/history",
    summary: "Adjustment ledger for a variant",
    auth: "adminOrApiKey",
    permission: "inventory.read",
    params: idParam,
    query: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }),
    response: z.array(
      z.object({
        id: z.string(),
        locationId: z.string(),
        reason: z.string(),
        onHandDelta: z.number(),
        reservedDelta: z.number(),
        note: z.string().nullable(),
        orderId: z.string().nullable(),
        actorType: z.string(),
        actorId: z.string().nullable(),
        createdAt: z.date(),
      }),
    ),
    handler: ({ params, query }) => inventory.adjustmentHistory(params.id, query.limit),
  })
  .route({
    method: "post",
    path: "/adjustments",
    summary: "Adjust stock by a delta, or set the on-hand count (reason-coded)",
    auth: "adminOrApiKey",
    permission: "inventory.write",
    body: z
      .object({
        variantId: z.string(),
        locationId: z.string().optional(),
        delta: z.number().int().optional(),
        setOnHand: z.number().int().min(0).optional(),
        reason: manualReasons,
        note: z.string().max(500).optional(),
      })
      .refine((b) => (b.delta === undefined) !== (b.setOnHand === undefined), "Provide exactly one of delta or setOnHand"),
    response: level,
    handler: ({ actor, body }) => inventory.adjustByAdmin(actor!, body),
  })
  .route({
    method: "patch",
    path: "/levels/:id",
    summary: "Set a level's low-stock threshold (null uses the store default)",
    auth: "adminOrApiKey",
    permission: "inventory.write",
    params: idParam,
    body: z.object({ lowStockThreshold: z.number().int().min(0).nullable() }),
    response: level,
    handler: ({ actor, params, body }) => inventory.setThreshold(actor!, params.id, body.lowStockThreshold),
  });
