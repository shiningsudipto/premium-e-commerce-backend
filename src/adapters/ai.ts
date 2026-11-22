import { DomainError } from "../core/errors.js";
import { logger } from "../core/logger.js";

// Google Gemini over its REST API: one structured-JSON generation with a given key and model,
// and the list of models a key can use. Which key and model to try, in what order, is decided by
// modules/ai (several keys, quota fallbacks); this file only talks to Google.

export type AiImage = { mimeType: string; data: string };
// Gemini's response schema: an OpenAPI 3.0 subset
export type AiSchema = {
  type: "OBJECT" | "ARRAY" | "STRING" | "NUMBER" | "INTEGER" | "BOOLEAN";
  description?: string;
  properties?: Record<string, AiSchema>;
  required?: string[];
  items?: AiSchema;
  maxItems?: number;
  minItems?: number;
  propertyOrdering?: string[];
};
export type AiRequest = { system: string; prompt: string; images?: AiImage[]; schema: AiSchema; temperature?: number };

const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";

// What went wrong, so the caller knows whether another key or model may do better.
//   quota: this key is rate limited or out of quota → try the next key
//   busy: the model is overloaded, slow or retired → try the next model
//   key: the key is invalid or not allowed → try the next key
//   fatal: the request itself is wrong → stop
export type AiFailure = { kind: "quota" | "busy" | "key" | "fatal"; error: DomainError };
export type AiResult = { ok: true; value: unknown } | ({ ok: false } & AiFailure);

type GeminiResponse = {
  candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  error?: { status?: string; message?: string };
};

function body(req: AiRequest) {
  return {
    systemInstruction: { parts: [{ text: req.system }] },
    contents: [
      {
        role: "user",
        parts: [{ text: req.prompt }, ...(req.images ?? []).map((i) => ({ inlineData: { mimeType: i.mimeType, data: i.data } }))],
      },
    ],
    generationConfig: {
      temperature: req.temperature ?? 0.6,
      responseMimeType: "application/json",
      responseSchema: req.schema,
    },
  };
}

export async function geminiGenerate(model: string, apiKey: string, req: AiRequest, timeoutMs: number): Promise<AiResult> {
  let res: Response;
  try {
    res = await fetch(`${ENDPOINT}/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      // the key goes in a header, never in the URL (URLs end up in logs)
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(body(req)),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    logger.warn({ model, err: (err as Error).message }, "gemini request failed");
    return { ok: false, kind: "busy", error: new DomainError("AI_FAILED", "The AI service didn't respond; try again") };
  }
  const json = (await res.json().catch(() => null)) as GeminiResponse | null;
  if (!res.ok || !json) {
    logger.warn({ model, status: res.status, error: json?.error?.status }, "gemini error");
    if (res.status === 429) {
      return { ok: false, kind: "quota", error: new DomainError("RATE_LIMITED", "Every AI key is out of quota right now; try again later or add another key") };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, kind: "key", error: new DomainError("AI_FAILED", "An AI key was refused; check the keys in Integrations") };
    }
    if (res.status === 404 || res.status >= 500) {
      return { ok: false, kind: "busy", error: new DomainError("AI_FAILED", "The AI model is busy or unavailable; try again or pick another model") };
    }
    // 400: Google reports an invalid key as INVALID_ARGUMENT
    if (/API key/i.test(json?.error?.message ?? "")) {
      return { ok: false, kind: "key", error: new DomainError("AI_FAILED", "An AI key is invalid; check the keys in Integrations") };
    }
    return { ok: false, kind: "fatal", error: new DomainError("AI_FAILED", "The AI service refused the request") };
  }
  if (json.promptFeedback?.blockReason) {
    return { ok: false, kind: "fatal", error: new DomainError("AI_FAILED", "The AI service declined this request") };
  }
  const text = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    logger.warn({ model, finishReason: json.candidates?.[0]?.finishReason }, "gemini returned unreadable output");
    return { ok: false, kind: "busy", error: new DomainError("AI_FAILED", "The AI service returned something unreadable; try again") };
  }
}

export type GeminiModel = { id: string; name: string; description?: string };

// Models the key can generate text with. Throws a DomainError when the key is refused.
export async function geminiModels(apiKey: string): Promise<GeminiModel[]> {
  let res: Response;
  try {
    res = await fetch(`${ENDPOINT}?pageSize=200`, { headers: { "x-goog-api-key": apiKey }, signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new DomainError("AI_FAILED", "Couldn't reach Google to check the key; try again");
  }
  const json = (await res.json().catch(() => null)) as {
    models?: { name: string; displayName?: string; description?: string; supportedGenerationMethods?: string[] }[];
    error?: { message?: string };
  } | null;
  if (!res.ok || !json?.models) {
    throw new DomainError("VALIDATION_FAILED", "Google refused this key; check it was copied in full", {
      fieldErrors: { key: ["Google refused this key. Check it was copied in full."] },
    });
  }
  return json.models
    .filter((m) => m.supportedGenerationMethods?.includes("generateContent"))
    .map((m) => ({ id: m.name.replace(/^models\//, ""), name: m.displayName ?? m.name, description: m.description }));
}
