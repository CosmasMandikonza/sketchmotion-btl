/**
 * Gemini image editing — server-side polish renderer.
 *
 * Role: a RENDERER fallback for polish-sketch. When Replicate is unfunded or
 * failing, the polish loop renders on Gemini's image-edit model instead of
 * falling back to the client-side Gemini path — which would bypass the BTL
 * director and verifier entirely. With this module, the flow stays:
 * BTL directs -> (Replicate or Gemini) renders -> BTL verifies.
 *
 * REST: POST /v1beta/models/{model}:generateContent with the sketch as
 * inlineData + the edit prompt; the edited image comes back as an
 * inlineData part. Env-neutral for tests.
 */

import { defaultEnvReader, type EnvReader } from "./runtime-client.ts";

export class GeminiImageError extends Error {
  status: number;
  details?: unknown;

  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.name = "GeminiImageError";
    this.status = status;
    this.details = details;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/* ------------------------------------------------------------------ */
/* Pure helpers (unit-tested)                                          */
/* ------------------------------------------------------------------ */

export interface DataUrlParts {
  mimeType: string;
  base64: string;
}

/** Split a data URL into mime + raw base64; null for anything else. */
export function splitImageDataUrl(value: string): DataUrlParts | null {
  const match = value
    .trim()
    .match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
  if (!match) return null;
  return { mimeType: match[1], base64: match[2].trim() };
}

/**
 * Extract the first image part from a generateContent response.
 * Accepts both camelCase (inlineData/mimeType) and snake_case
 * (inline_data/mime_type) since proto-JSON allows either.
 */
export function extractGeminiImageDataUrl(body: unknown): string | null {
  if (!isRecord(body)) return null;
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];

  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    const content = isRecord(candidate.content) ? candidate.content : null;
    const parts = content && Array.isArray(content.parts) ? content.parts : [];

    for (const part of parts) {
      if (!isRecord(part)) continue;
      const inline = isRecord(part.inlineData)
        ? part.inlineData
        : isRecord(part.inline_data)
          ? part.inline_data
          : null;
      if (!inline) continue;

      const data = typeof inline.data === "string" ? inline.data.trim() : "";
      if (!data) continue;

      const mime =
        typeof inline.mimeType === "string" && inline.mimeType.trim()
          ? inline.mimeType.trim()
          : typeof inline.mime_type === "string" && inline.mime_type.trim()
            ? inline.mime_type.trim()
            : "image/png";

      return `data:${mime};base64,${data}`;
    }
  }

  return null;
}

/** Pull a human-readable failure reason out of a no-image response. */
export function extractGeminiFailureReason(body: unknown): string {
  if (!isRecord(body)) return "Gemini returned no image.";

  const feedback = isRecord(body.promptFeedback) ? body.promptFeedback : null;
  if (feedback && typeof feedback.blockReason === "string" && feedback.blockReason) {
    return `Gemini blocked the request (${feedback.blockReason}).`;
  }

  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  const first = isRecord(candidates[0]) ? candidates[0] : null;
  if (first && typeof first.finishReason === "string" && first.finishReason !== "STOP") {
    return `Gemini finished without an image (${first.finishReason}).`;
  }

  const content = first && isRecord(first.content) ? first.content : null;
  const parts = content && Array.isArray(content.parts) ? content.parts : [];
  for (const part of parts) {
    if (isRecord(part) && typeof part.text === "string" && part.text.trim()) {
      return `Gemini returned text instead of an image: ${part.text.trim().slice(0, 200)}`;
    }
  }

  return "Gemini returned no image.";
}

/* ------------------------------------------------------------------ */
/* Network                                                             */
/* ------------------------------------------------------------------ */

export interface GeminiEditResult {
  dataUrl: string;
  model: string;
}

export async function geminiEditImage(
  params: { prompt: string; imageDataUrl: string },
  env: EnvReader = defaultEnvReader,
): Promise<GeminiEditResult> {
  const apiKey = env("GEMINI_API_KEY");
  if (!apiKey) {
    throw new GeminiImageError(
      "GEMINI_API_KEY is not configured as an edge-function secret.",
      500,
    );
  }

  const model = env("GEMINI_POLISH_MODEL") || "gemini-2.5-flash-image";
  const image = splitImageDataUrl(params.imageDataUrl);
  if (!image) {
    throw new GeminiImageError(
      "Gemini polish rendering requires the sketch as a base64 data URL.",
      400,
    );
  }

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              { text: params.prompt },
              { inlineData: { mimeType: image.mimeType, data: image.base64 } },
            ],
          },
        ],
        generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
      }),
    },
  );

  const rawText = await response.text();
  let body: unknown = null;
  try {
    body = rawText ? JSON.parse(rawText) : null;
  } catch {
    body = null;
  }

  if (!response.ok) {
    const message =
      isRecord(body) && isRecord(body.error) && typeof body.error.message === "string"
        ? body.error.message
        : rawText.slice(0, 300) || "Gemini image request failed";
    throw new GeminiImageError(message, response.status, body ?? rawText);
  }

  const dataUrl = extractGeminiImageDataUrl(body);
  if (!dataUrl) {
    throw new GeminiImageError(extractGeminiFailureReason(body), 502, body);
  }

  return { dataUrl, model };
}
