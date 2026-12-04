import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import * as ai from "./ai.service.js";

const keyView = z.object({
  id: z.string(),
  provider: z.string(),
  name: z.string(),
  last4: z.string(),
  lastUsedAt: z.date().nullable(),
  lastError: z.string().nullable(),
  lastErrorAt: z.date().nullable(),
  createdAt: z.date(),
});

// AI keys (Integrations → AI) and the models they can use (product editor's model picker).
export const aiRouter = new ApiRouter("/v1/admin/ai", "AI")
  .route({
    method: "get",
    path: "/keys",
    summary: "List AI API keys (never the keys themselves, only their last 4 characters)",
    auth: "admin",
    permission: "settings.read",
    response: z.object({ keys: z.array(keyView), envKey: z.boolean(), defaultModel: z.string(), fallbackModel: z.string() }),
    handler: () => ai.listKeys(),
  })
  .route({
    method: "post",
    path: "/keys",
    summary: "Add an AI API key (Gemini or TokenHarbor, checked then stored encrypted)",
    auth: "admin",
    permission: "settings.secrets.write",
    status: 201,
    body: z.object({
      provider: z.enum(["gemini", "tokenharbor"]).default("gemini"),
      name: z.string().trim().min(1).max(60),
      key: z.string().trim().min(10).max(200),
    }),
    response: keyView,
    handler: ({ actor, body }) => ai.addKey(actor!, body),
  })
  .route({
    method: "delete",
    path: "/keys/:id",
    summary: "Remove an AI API key",
    auth: "admin",
    permission: "settings.secrets.write",
    params: idParam,
    status: 204,
    handler: async ({ actor, params }) => {
      await ai.removeKey(actor!, params.id);
    },
  })
  .route({
    method: "get",
    path: "/models",
    summary: "Text models the AI keys can use, and the keys staff can pick (names only)",
    auth: "admin",
    permission: "products.write",
    response: z.object({
      models: z.array(z.object({ id: z.string(), name: z.string(), description: z.string().optional() })),
      defaultModel: z.string(),
      keys: z.array(z.object({ id: z.string(), provider: z.string(), name: z.string(), last4: z.string(), failing: z.boolean() })),
    }),
    handler: () => ai.listModels(),
  });
