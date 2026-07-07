/**
 * Z.AI video provider — CogVideoX-3 image-to-video rendering.
 *
 * Role in the architecture: a RENDERER, exactly like Replicate's Seedance.
 * All reasoning (including the prompt this renderer receives) comes from the
 * BTL Runtime; this module only turns a finished prompt + frame image into
 * pixels. It exists because video is the expensive render path and the
 * team's funded balance lives on Z.AI ($0.20/video on CogVideoX-3 vs $0.75
 * on Seedance).
 *
 * API (verified against docs.z.ai):
 *   create : POST {base}/videos/generations   -> { id, task_status }
 *   poll   : GET  {base}/async-result/{id}    -> { task_status: PROCESSING|SUCCESS|FAIL,
 *                                                  video_result: [{ url, cover_image_url }] }
 *   image_url: URL or base64, png/jpeg/jpg, max 5MB.
 *
 * Env-neutral (Deno edge + Node tests) via the shared EnvReader.
 */

import { defaultEnvReader, type EnvReader } from "./runtime-client.ts";

export class ZaiApiError extends Error {
  status: number;
  details?: unknown;

  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.name = "ZaiApiError";
    this.status = status;
    this.details = details;
  }
}

export interface ZaiVideoConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  quality: "speed" | "quality";
  withAudio: boolean;
  fps: number;
}

export function getZaiVideoConfig(env: EnvReader = defaultEnvReader): ZaiVideoConfig {
  const apiKey = env("ZAI_API_KEY");
  if (!apiKey) {
    throw new ZaiApiError(
      "Missing ZAI_API_KEY. Set the Z.AI key as an edge-function secret to enable the CogVideoX renderer.",
      500,
    );
  }

  const quality = (env("ZAI_VIDEO_QUALITY") || "speed").toLowerCase();
  return {
    apiKey,
    baseUrl: (env("ZAI_VIDEO_API_BASE_URL") || "https://api.z.ai/api/paas/v4").replace(/\/+$/, ""),
    model: env("ZAI_VIDEO_MODEL") || "cogvideox-3",
    // "speed" renders faster (better for live demos) and is required for
    // first/last-frame mode; overridable for final-quality exports.
    quality: quality === "quality" ? "quality" : "speed",
    withAudio: (env("ZAI_VIDEO_WITH_AUDIO") || "false").toLowerCase() === "true",
    fps: env("ZAI_VIDEO_FPS") === "60" ? 60 : 30,
  };
}

/* ------------------------------------------------------------------ */
/* Pure helpers (unit-tested)                                          */
/* ------------------------------------------------------------------ */

export const ZAI_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** Approximate decoded byte size of a base64 string. */
export function estimateBase64Bytes(base64: string): number {
  const trimmed = base64.trim();
  if (!trimmed) return 0;
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

export interface ZaiImageInput {
  kind: "url" | "base64";
  /** What goes into the API's image_url field. */
  payload: string;
  /** Decoded size estimate for base64 inputs; null for URLs. */
  approxBytes: number | null;
}

/**
 * Normalize a frame image for the image_url field.
 * - http(s) URLs pass through.
 * - data URLs are stripped to raw base64 (Z.AI's documented form).
 * - bare base64 passes through.
 */
export function normalizeZaiImageInput(raw: string): ZaiImageInput {
  const value = raw.trim();

  if (value.startsWith("http://") || value.startsWith("https://")) {
    return { kind: "url", payload: value, approxBytes: null };
  }

  const dataUrlMatch = value.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/s);
  if (dataUrlMatch) {
    const base64 = dataUrlMatch[1].trim();
    return { kind: "base64", payload: base64, approxBytes: estimateBase64Bytes(base64) };
  }

  return { kind: "base64", payload: value, approxBytes: estimateBase64Bytes(value) };
}

export interface ZaiVideoStatus {
  status: "processing" | "done" | "failed";
  videoUrl: string | null;
  coverImageUrl: string | null;
  message: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function extractZaiErrorMessage(body: unknown, fallback: string): string {
  if (isRecord(body)) {
    const nested = isRecord(body.error) ? body.error : null;
    const candidates = [nested?.message, body.message, body.msg];
    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    }
  }
  return fallback;
}

/** Map an async-result payload to the app's normalized status shape. */
export function mapZaiTaskStatus(body: unknown): ZaiVideoStatus {
  const record = isRecord(body) ? body : {};
  const taskStatus = String(record.task_status ?? "").toUpperCase();

  if (taskStatus === "SUCCESS") {
    const results = Array.isArray(record.video_result) ? record.video_result : [];
    const first = isRecord(results[0]) ? results[0] : null;
    const videoUrl = typeof first?.url === "string" && first.url.trim() ? first.url.trim() : null;

    if (!videoUrl) {
      return {
        status: "failed",
        videoUrl: null,
        coverImageUrl: null,
        message: "Z.AI reported success but returned no video URL.",
      };
    }

    return {
      status: "done",
      videoUrl,
      coverImageUrl:
        typeof first?.cover_image_url === "string" && first.cover_image_url.trim()
          ? first.cover_image_url.trim()
          : null,
      message: null,
    };
  }

  if (taskStatus === "FAIL") {
    return {
      status: "failed",
      videoUrl: null,
      coverImageUrl: null,
      message: extractZaiErrorMessage(record, "Z.AI video generation failed."),
    };
  }

  // PROCESSING or any unrecognized transitional state polls again.
  return { status: "processing", videoUrl: null, coverImageUrl: null, message: null };
}

/** Map the app aspect ratio to a documented text-to-video size, else omit. */
export function zaiSizeForAspectRatio(aspectRatio: string | undefined): string | null {
  switch ((aspectRatio || "").trim()) {
    case "16:9":
      return "1280x720";
    case "9:16":
      return "720x1280";
    case "1:1":
      return "1024x1024";
    default:
      // Image-to-video: omit size so output follows the input frame's ratio
      // (documented default). Unknown ratios: let the API default apply.
      return null;
  }
}

/* ------------------------------------------------------------------ */
/* Network                                                             */
/* ------------------------------------------------------------------ */

async function zaiFetch(
  config: ZaiVideoConfig,
  path: string,
  init: RequestInit,
): Promise<{ ok: boolean; status: number; body: unknown; rawText: string }> {
  const response = await fetch(`${config.baseUrl}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });

  const rawText = await response.text();
  let body: unknown = null;
  try {
    body = rawText ? JSON.parse(rawText) : null;
  } catch {
    body = null;
  }

  return { ok: response.ok, status: response.status, body, rawText };
}

export interface ZaiVideoTask {
  id: string;
  model: string;
}

/**
 * Create a CogVideoX video task. Image-to-video when imageInput is provided
 * (raw base64 first — the documented form — with a one-shot data-URL retry
 * if the API rejects the image field), text-to-video otherwise.
 */
export async function createZaiVideoTask(
  params: { prompt: string; imageInput?: string; aspectRatio?: string },
  env: EnvReader = defaultEnvReader,
): Promise<ZaiVideoTask> {
  const config = getZaiVideoConfig(env);

  let image: ZaiImageInput | null = null;
  if (params.imageInput?.trim()) {
    image = normalizeZaiImageInput(params.imageInput);
    if (image.approxBytes != null && image.approxBytes > ZAI_IMAGE_MAX_BYTES) {
      throw new ZaiApiError(
        `Frame image is ~${(image.approxBytes / (1024 * 1024)).toFixed(1)}MB, above Z.AI's 5MB image limit. The provider chain will try the next renderer.`,
        413,
      );
    }
  }

  const buildBody = (imagePayload: string | null): Record<string, unknown> => {
    const body: Record<string, unknown> = {
      model: config.model,
      prompt: params.prompt,
      quality: config.quality,
      with_audio: config.withAudio,
      fps: config.fps,
    };
    if (imagePayload) {
      body.image_url = imagePayload;
    } else {
      const size = zaiSizeForAspectRatio(params.aspectRatio);
      if (size) body.size = size;
    }
    return body;
  };

  const attemptPayloads: Array<string | null> = image ? [image.payload] : [null];
  // If the raw-base64 form is rejected as an image problem, retry once as a
  // full data URL — covers both interpretations of "URL or Base64".
  if (image && image.kind === "base64") {
    attemptPayloads.push(`data:image/png;base64,${image.payload}`);
  }

  let lastError: ZaiApiError | null = null;

  for (let index = 0; index < attemptPayloads.length; index += 1) {
    const { ok, status, body, rawText } = await zaiFetch(config, "/videos/generations", {
      method: "POST",
      body: JSON.stringify(buildBody(attemptPayloads[index])),
    });

    if (ok && isRecord(body) && typeof body.id === "string" && body.id.trim()) {
      return { id: body.id.trim(), model: config.model };
    }

    const message = extractZaiErrorMessage(
      body,
      rawText.slice(0, 300) || "Z.AI video task creation failed",
    );
    lastError = new ZaiApiError(message, ok ? 502 : status, body ?? rawText);

    const imageShapeIssue =
      status === 400 &&
      index === 0 &&
      attemptPayloads.length > 1 &&
      /image|url|base64|format/i.test(message);
    if (!imageShapeIssue) break;
  }

  throw lastError ?? new ZaiApiError("Z.AI video task creation failed", 502);
}

export async function getZaiVideoResult(
  id: string,
  env: EnvReader = defaultEnvReader,
): Promise<ZaiVideoStatus> {
  const config = getZaiVideoConfig(env);
  const { ok, status, body, rawText } = await zaiFetch(
    config,
    `/async-result/${encodeURIComponent(id)}`,
    { method: "GET" },
  );

  if (!ok) {
    throw new ZaiApiError(
      extractZaiErrorMessage(body, rawText.slice(0, 300) || "Z.AI result polling failed"),
      status,
      body ?? rawText,
    );
  }

  return mapZaiTaskStatus(body);
}
