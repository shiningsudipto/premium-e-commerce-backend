import { z, type ZodType } from "zod";
import { errorCodes } from "../core/errors.js";
import { routeRegistry } from "../core/http.js";

// R1: the OpenAPI document is generated from the same Zod schemas the routes validate with,
// so frontend types (openapi-typescript) can't drift from the API.

type JsonSchema = Record<string, unknown>;

function toSchema(schema: ZodType, io: "input" | "output"): JsonSchema {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, {
    io,
    unrepresentable: "any",
    override: (ctx) => {
      const def = (ctx.zodSchema as { _zod: { def: { type: string } } })._zod.def;
      if (def.type === "date") {
        ctx.jsonSchema.type = "string";
        ctx.jsonSchema.format = "date-time";
      }
    },
  }) as JsonSchema;
  return rest;
}

function parameters(schema: ZodType | undefined, where: "query" | "path") {
  if (!schema) return [];
  const json = toSchema(schema, "input");
  const props = (json.properties ?? {}) as Record<string, JsonSchema>;
  const required = new Set((json.required as string[] | undefined) ?? []);
  return Object.entries(props).map(([name, s]) => ({ name, in: where, required: where === "path" || required.has(name), schema: s }));
}

const errorSchema = {
  type: "object",
  required: ["code", "message"],
  properties: { code: { type: "string", enum: Object.keys(errorCodes) }, message: { type: "string" }, details: {} },
};

const authSecurity: Record<string, Array<Record<string, string[]>>> = {
  public: [],
  shopper: [{ bearer: [] }],
  customer: [{ bearer: [] }],
  admin: [{ bearer: [] }],
  adminOrApiKey: [{ bearer: [] }],
};

export function buildOpenApi() {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const { method, fullPath, tag, def } of routeRegistry) {
    const path = fullPath.replace(/\/$/, "").replace(/:(\w+)/g, "{$1}") || "/";
    const status = String(def.status ?? (method === "post" ? 201 : 200));
    paths[path] ??= {};
    paths[path][method] = {
      tags: [tag],
      summary: def.summary,
      operationId: `${method}_${path.replace(/[{}]/g, "").replace(/[^a-zA-Z0-9]+/g, "_")}`,
      security: authSecurity[def.auth],
      parameters: [
        ...parameters(def.params, "path"),
        ...parameters(def.query, "query"),
        ...(def.idempotency ? [{ name: "Idempotency-Key", in: "header", required: def.idempotency === "required", schema: { type: "string" } }] : []),
        { name: "x-market", in: "header", required: false, schema: { type: "string" } },
        { name: "x-locale", in: "header", required: false, schema: { type: "string" } },
      ],
      ...(def.body ? { requestBody: { required: true, content: { "application/json": { schema: toSchema(def.body, "input") } } } } : {}),
      responses: {
        [status]: def.response ? { description: "OK", content: { "application/json": { schema: toSchema(def.response, "output") } } } : { description: "OK" },
        default: { description: "Error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
      },
      "x-auth": def.auth,
      ...(def.permission ? { "x-permission": def.permission } : {}),
      ...(def.flag ? { "x-feature-flag": def.flag } : {}),
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "Premium EC API", version: "1.0.0" },
    servers: [{ url: "/" }],
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "Customer, guest or admin access token, or an sk_ API key" } },
      schemas: { Error: errorSchema },
    },
    paths,
  };
}
