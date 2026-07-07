import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import {
  ReplicateApiError,
  createOfficialPrediction,
  normalizeDataImageInput,
  splitModelSlug,
} from "../_shared/replicate.ts";
import {
  encodeOperationName,
  getProviderOrder,
  normalizeProviderError,
  type MediaProvider,
  waitForRetry,
} from "../_shared/provider-errors.ts";
import {
  parseJsonLoose,
  runtimeChat,
  type RuntimeCallMeta,
} from "../_shared/runtime-client.ts";
import { scheduleUsageRecording } from "../_shared/usage-ledger.ts";
import { createZaiVideoTask } from "../_shared/zai-video.ts";
import {
  GuardError,
  enforceAbuseGuard,
  guardErrorResponse,
} from "../_shared/abuse-guard.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const VIDEO_MODEL =
  Deno.env.get("REPLICATE_VIDEO_MODEL") || "bytedance/seedance-2.0-fast";
const GOOGLE_VIDEO_MODEL = Deno.env.get("GOOGLE_VIDEO_MODEL") || "google-video";
const VIDEO_PROVIDER_PRIMARY = Deno.env.get("VIDEO_PROVIDER_PRIMARY") || "replicate";
const VIDEO_PROVIDER_FALLBACK = Deno.env.get("VIDEO_PROVIDER_FALLBACK") || "google";
const { owner: VIDEO_OWNER, name: VIDEO_NAME } = splitModelSlug(VIDEO_MODEL);

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function normalizeVideoDuration(value: unknown) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 6;
  return Math.max(5, Math.min(10, Math.round(n)));
}

function parseAspectRatio(value: unknown) {
  const allowed = new Set(["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "adaptive"]);
  const ratio = String(value || "16:9");
  return allowed.has(ratio) ? ratio : "16:9";
}

/**
 * Runtime prompt compiler (tier "prompting", feature "video.prompt").
 *
 * When the client supplies shot/plan context and requests compilation, a
 * small runtime model compiles a motion-model prompt from the storyboard
 * plan — shot action, camera language, continuity directives — instead of
 * the deterministic client-side template. The client's locally built prompt
 * is always retained as the graceful-degradation fallback.
 */
async function compileVideoPrompt(
  fallbackPrompt: string,
  shotContext: Record<string, unknown>,
  durationSeconds: number,
  aspectRatio: string,
): Promise<{
  prompt: string;
  source: "runtime" | "client-local";
  call: RuntimeCallMeta | null;
  warning: string | null;
}> {
  try {
    const { content, meta } = await runtimeChat(
      {
        messages: [
          {
            role: "system",
            content:
              "You compile storyboard shot plans into prompts for an image-to-video generation model. Return a single JSON object only.",
          },
          {
            role: "user",
            content: `Compile one video-generation prompt for the shot below. The video model animates a provided still frame, so describe MOTION and camera behavior, not static scene contents it can already see.

Shot context (from the storyboard plan):
${JSON.stringify(shotContext, null, 2)}

Target duration: ${durationSeconds} seconds. Aspect ratio: ${aspectRatio}.

Client's locally built fallback prompt (improve on it, keep its intent):
${fallbackPrompt}

Return JSON: { "prompt": "..." }

Prompt rules:
- Under 120 words, cinematic, concrete.
- Lead with the primary subject action, then camera movement, then atmosphere.
- Fold in the continuity notes and prompt directives as explicit preservation instructions.
- End with: "Preserve subject identity, composition, framing, and continuity."`,
          },
        ],
        response_format: { type: "json_object" },
        temperature: 0.4,
        max_tokens: 400,
      },
      {
        tier: "prompting",
        feature: "video.prompt",
        // Text-only feature -> exercised through /v1/responses by default,
        // with automatic per-call fallback to /v1/chat/completions.
        transport:
          (Deno.env.get("BTL_PROMPTING_TRANSPORT") || "responses").toLowerCase() === "chat"
            ? "chat"
            : "responses",
      },
    );

    const parsed = parseJsonLoose(content);
    const compiled =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? String((parsed as Record<string, unknown>).prompt || "").trim()
        : "";

    if (!compiled) {
      return {
        prompt: fallbackPrompt,
        source: "client-local",
        call: meta,
        warning: "Runtime prompt compiler returned no prompt; the client-local prompt was used.",
      };
    }

    return { prompt: compiled, source: "runtime", call: meta, warning: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : "prompt compilation failed";
    return {
      prompt: fallbackPrompt,
      source: "client-local",
      call: null,
      warning: `Runtime prompt compiler degraded to the client-local prompt (${message}).`,
    };
  }
}

async function createVideoPrediction(input: Record<string, unknown>) {
  const candidates: Array<Record<string, unknown>> = [
    input,
    { ...input, duration_seconds: input.duration, duration: undefined },
    { ...input, first_frame_image: input.image, image: undefined },
    { ...input, image_input: input.image, image: undefined },
    Object.fromEntries(Object.entries(input).filter(([key]) => key !== "resolution")),
  ];

  let lastError: unknown = null;

  for (const candidate of candidates) {
    const cleaned = Object.fromEntries(
      Object.entries(candidate).filter(([, value]) => value !== undefined),
    );

    try {
      return await createOfficialPrediction(VIDEO_OWNER, VIDEO_NAME, cleaned, {
        waitSeconds: 2,
        cancelAfter: "10m",
      });
    } catch (error) {
      lastError = error;
      if (error instanceof ReplicateApiError && error.status === 422) {
        continue;
      }
      throw error;
    }
  }

  throw lastError instanceof Error ? lastError : new Error("All video prediction variants failed");
}

async function startReplicateVideoGeneration(input: Record<string, unknown>) {
  const prediction = await createVideoPrediction(input);

  return {
    provider: "replicate" as const,
    model: VIDEO_MODEL,
    upstreamId: prediction.id,
    status: prediction.status === "succeeded" ? "done" : "processing",
  };
}

async function startGoogleVideoGeneration(_input: Record<string, unknown>) {
  throw new Error("Google video generation is not configured for this deployment.");
}

/**
 * Z.AI CogVideoX-3 renderer (the funded primary). The prompt arriving here
 * was compiled by the BTL Runtime; this call only renders it. CogVideoX-3
 * takes no duration parameter, and for image-to-video the output resolution
 * follows the input frame's ratio (size is omitted on purpose).
 */
async function startZaiVideoGeneration(input: Record<string, unknown>) {
  const task = await createZaiVideoTask({
    prompt: String(input.prompt || ""),
    imageInput: typeof input.image === "string" ? input.image : undefined,
    aspectRatio: typeof input.aspect_ratio === "string" ? input.aspect_ratio : undefined,
  });

  return {
    provider: "zai" as const,
    model: task.model,
    upstreamId: task.id,
    status: "processing" as const,
  };
}

async function startVideoGenerationWithProvider(
  provider: MediaProvider,
  input: Record<string, unknown>,
) {
  if (provider === "zai") {
    return startZaiVideoGeneration(input);
  }

  if (provider === "replicate") {
    return startReplicateVideoGeneration(input);
  }

  return startGoogleVideoGeneration(input);
}

/**
 * Provider order, funding-aware:
 *   1. VIDEO_PROVIDER_ORDER env (comma-separated) when set — full control.
 *   2. Otherwise Z.AI first when ZAI_API_KEY exists (the funded renderer),
 *      then the legacy Replicate/Google order.
 * Providers whose keys are missing are skipped up front so a dead renderer
 * never burns a demo attempt.
 */
function buildVideoProviderOrder(): { providers: MediaProvider[]; skipped: string[] } {
  const isProvider = (value: string): value is MediaProvider =>
    value === "zai" || value === "replicate" || value === "google";

  const explicit = (Deno.env.get("VIDEO_PROVIDER_ORDER") || "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(isProvider);

  const hasZaiKey = !!Deno.env.get("ZAI_API_KEY");
  const legacy = getProviderOrder(VIDEO_PROVIDER_PRIMARY, VIDEO_PROVIDER_FALLBACK);
  const preferred: MediaProvider[] =
    explicit.length > 0 ? explicit : hasZaiKey ? ["zai", ...legacy] : legacy;

  const skipped: string[] = [];
  const providers = [...new Set(preferred)].filter((provider) => {
    if (provider === "zai" && !hasZaiKey) {
      skipped.push("zai (ZAI_API_KEY not set)");
      return false;
    }
    if (provider === "replicate" && !Deno.env.get("REPLICATE_API_TOKEN")) {
      skipped.push("replicate (REPLICATE_API_TOKEN not set)");
      return false;
    }
    return true;
  });

  return { providers: providers.length > 0 ? providers : legacy, skipped };
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return json({ status: "error", error: "Method not allowed" }, 405);
  }

  try {
    // Auth + rate limits (incl. the global daily video cap) before any
    // parsing or paid render.
    const guard = await enforceAbuseGuard(req, "video");

    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return json({ status: "error", error: "Invalid JSON" }, 400);
    }

    const prompt = String(body.prompt || "").trim();
    const rawImageInput = String(body.imageInput || body.imageBase64 || "").trim();
    const duration = normalizeVideoDuration(body.durationSeconds);
    const aspectRatio = parseAspectRatio(body.aspectRatio);
    const boardId = typeof body.boardId === "string" ? body.boardId : null;

    if (!prompt) {
      return json({ status: "error", error: "Missing prompt" }, 400);
    }

    /* Optional runtime prompt compilation from storyboard plan context. */
    const shotContext =
      body.shotContext && typeof body.shotContext === "object" && !Array.isArray(body.shotContext)
        ? (body.shotContext as Record<string, unknown>)
        : null;
    const compileRequested = body.compilePrompt === true && shotContext !== null;
    const compilerAvailable = !!Deno.env.get("BTL_API_KEY");

    let finalPrompt = prompt;
    let promptSource: "runtime" | "client-local" = "client-local";
    let promptWarning: string | null = null;
    const runtimeCalls: RuntimeCallMeta[] = [];

    if (compileRequested && compilerAvailable) {
      const compiled = await compileVideoPrompt(prompt, shotContext, duration, aspectRatio);
      finalPrompt = compiled.prompt;
      promptSource = compiled.source;
      promptWarning = compiled.warning;
      if (compiled.call) runtimeCalls.push(compiled.call);
    } else if (compileRequested && !compilerAvailable) {
      promptWarning =
        "compilePrompt was requested but BTL_API_KEY is not configured; the client-local prompt was used.";
    }

    if (runtimeCalls.length > 0) {
      await scheduleUsageRecording(runtimeCalls, { boardId, userId: guard.userId });
    }

    const imageInput = rawImageInput ? normalizeDataImageInput(rawImageInput) : undefined;

    const baseInput: Record<string, unknown> = {
      prompt: finalPrompt,
      duration,
      aspect_ratio: aspectRatio,
      resolution: "720p",
    };

    if (imageInput) {
      baseInput.image = imageInput;
    }

    const { providers, skipped } = buildVideoProviderOrder();
    if (skipped.length > 0) {
      console.warn(`[generate-video] skipped providers: ${skipped.join(", ")}`);
    }
    let lastError: ReturnType<typeof normalizeProviderError> | null = null;

    for (let providerIndex = 0; providerIndex < providers.length; providerIndex += 1) {
      const provider = providers[providerIndex];
      const maxAttempts = providerIndex === 0 ? 3 : 1;

      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          const started = await startVideoGenerationWithProvider(provider, baseInput);

          return json({
            status: started.status,
            operationName: encodeOperationName(started.provider, started.upstreamId),
            provider: started.provider,
            model: started.model,
            prompt: finalPrompt,
            promptSource,
            runtime:
              runtimeCalls.length > 0
                ? runtimeCalls.map((meta) => ({
                    feature: meta.feature,
                    tier: meta.tier,
                    servedModel: meta.servedModel,
                    transport: meta.transport,
                    totalTokens: meta.usage?.totalTokens ?? 0,
                    costUsd: meta.costUsd,
                    cacheStatus: meta.cacheStatus,
                    latencyMs: meta.latencyMs,
                  }))
                : undefined,
            warnings: promptWarning ? [promptWarning] : undefined,
          });
        } catch (error) {
          const normalized = normalizeProviderError(provider, error);
          lastError = normalized;
          console.error(`[generate-video] ${provider} attempt ${attempt + 1} failed`, normalized);

          if (attempt < maxAttempts - 1 && normalized.retryable) {
            await waitForRetry(attempt, 350, 1400);
            continue;
          }

          break;
        }
      }
    }

    return json(
      {
        status: "error",
        error: lastError?.userMessage || "Video generation could not be started.",
        category: lastError?.category || "unknown",
        provider: lastError?.provider || providers[0],
        model:
          lastError?.provider === "google"
            ? GOOGLE_VIDEO_MODEL
            : lastError?.provider === "zai"
              ? Deno.env.get("ZAI_VIDEO_MODEL") || "cogvideox-3"
              : VIDEO_MODEL,
        details: {
          message: lastError?.message,
          code: lastError?.code,
        },
      },
      lastError?.statusCode || 500,
    );
  } catch (error) {
    console.error("generate-video error:", error);

    if (error instanceof GuardError) {
      return guardErrorResponse(error, corsHeaders);
    }

    if (error instanceof ReplicateApiError) {
      const normalized = normalizeProviderError("replicate", error);
      return json(
        {
          status: "error",
          error: normalized.userMessage,
          category: normalized.category,
          details: {
            message: normalized.message,
            code: normalized.code,
            raw: error.details,
          },
          provider: normalized.provider,
          model: VIDEO_MODEL,
        },
        normalized.statusCode,
      );
    }

    const normalized = normalizeProviderError("replicate", error);
    return json(
      {
        status: "error",
        error: normalized.userMessage,
        category: normalized.category,
        details: {
          message: normalized.message,
          code: normalized.code,
        },
        provider: normalized.provider,
        model: VIDEO_MODEL,
      },
      normalized.statusCode,
    );
  }
});
