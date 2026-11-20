import { z, type ZodType } from "zod";
import { errorCodes } from "../core/errors.js";
import { routeRegistry } from "../core/http.js";

// R1: the OpenAPI document is generated from the same Zod schemas the routes validate with,
// so frontend types (openapi-typescript) can't drift from the API.

type JsonSchema = Record<string, unknown>;

// Recursive schemas (menus, page blocks, promotion conditions) come back with local `$defs`
// referenced as "#/$defs/…", which isn't resolvable inside an OpenAPI document. They're moved to
// components.schemas under a unique name, sharing one entry when the definition is identical.
const sharedDefs = new Map<string, { name: string; schema: JsonSchema }>();

function hoistDefs(schema: JsonSchema): JsonSchema {
  const { $defs, ...rest } = schema as JsonSchema & { $defs?: Record<string, JsonSchema> };
  if (!$defs) return rest;
  const names: Record<string, string> = {};
  for (const local of Object.keys($defs)) {
    const key = JSON.stringify($defs[local]);
    names[local] = sharedDefs.get(key)?.name ?? `Recursive${sharedDefs.size + 1}`;
  }
  const rewrite = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(rewrite);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [
          k,
          k === "$ref" && typeof v === "string" && v.startsWith("#/$defs/") ? `#/components/schemas/${names[v.slice(8)]}` : rewrite(v),
        ]),
      );
    }
    return value;
  };
  for (const [local, def] of Object.entries($defs)) {
    const key = JSON.stringify(def);
    if (!sharedDefs.has(key)) sharedDefs.set(key, { name: names[local]!, schema: rewrite(def) as JsonSchema });
  }
  return rewrite(rest) as JsonSchema;
}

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
  return hoistDefs(rest);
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
  sharedDefs.clear();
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
      ...(def.upload
        ? {
            requestBody: {
              required: true,
              content: {
                "multipart/form-data": {
                  schema: (() => {
                    const fields = (def.body ? toSchema(def.body, "input") : { type: "object", properties: {} }) as {
                      properties?: Record<string, unknown>;
                      required?: string[];
                    };
                    return {
                      type: "object",
                      properties: { ...(fields.properties ?? {}), [def.upload.field]: { type: "string", format: "binary" } },
                      required: [...(fields.required ?? []), def.upload.field],
                    };
                  })(),
                },
              },
            },
          }
        : def.body
          ? { requestBody: { required: true, content: { "application/json": { schema: toSchema(def.body, "input") } } } }
          : {}),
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
      schemas: { Error: errorSchema, ...Object.fromEntries([...sharedDefs.values()].map((d) => [d.name, d.schema])) },
    },
    paths,
  };
}
