/**
 * polish-sketch — self-verifying sketch polish.
 *
 * The BTL Runtime is the director and the reviewer; Replicate (FLUX Kontext)
 * is the renderer. Three stages:
 *
 *   1. DIRECT  (runtime, tier "vision", feature polish.director)
 *      A vision model inspects the actual sketch and authors a tailored FLUX
 *      edit prompt plus explicit invariants ("umbrella in left hand",
 *      "low-angle two-shot") that must survive the polish.
 *
 *   2. RENDER  (Replicate, FLUX Kontext — unchanged candidates flow)
 *
 *   3. VERIFY  (runtime, tier "vision", feature polish.verify)
 *      A vision model compares sketch vs. output against the invariants and
 *      scores composition / subjects / camera / style-upgrade 0-100. If the
 *      check fails, the loop regenerates once with the model's corrective
 *      prompt appended, then re-verifies.
 *
 * Every runtime stage degrades gracefully: if the runtime is unavailable, the
 * function falls back to the legacy static prompt and skips verification,
 * reporting the degradation in `warnings` instead of failing the feature.
 */

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import {
  ReplicateApiError,
  createOfficialPrediction,
  fetchRemoteAssetAsDataUrl,
  getPrediction,
  normalizeDataImageInput,
  normalizePredictionErrorMessage,
  normalizePredictionOutputUrl,
  sleep,
  splitModelSlug,
} from "../_shared/replicate.ts";
import {
  parseJsonLoose,
  runtimeChat,
  summarizeRuntimeCalls,
  type RuntimeCallMeta,
} from "../_shared/runtime-client.ts";
import { scheduleUsageRecording } from "../_shared/usage-ledger.ts";
import { GeminiImageError, geminiEditImage } from "../_shared/gemini-image.ts";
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

const POLISH_MODEL =
  Deno.env.get("REPLICATE_POLISH_MODEL") || "black-forest-labs/flux-kontext-pro";
const { owner: POLISH_OWNER, name: POLISH_NAME } = splitModelSlug(POLISH_MODEL);

function envFlag(name: string, defaultValue: boolean): boolean {
  const raw = Deno.env.get(name)?.trim().toLowerCase();
  if (!raw) return defaultValue;
  return !["disabled", "off", "false", "0"].includes(raw);
}

function envInt(name: string, min: number, max: number, fallback: number): number {
  const n = Number(Deno.env.get(name));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/* Legacy static prompt — retained as the graceful-degradation fallback. */
function buildPolishPrompt(stylePrompt?: string) {
  const style = stylePrompt?.trim()
    ? `Style direction: ${stylePrompt.trim()}.`
    : "Style direction: polished professional storyboard frame, clean digital illustration, strong readability.";

  return [
    "Edit this storyboard sketch into a polished production-quality frame.",
    style,
    "Keep the exact same composition, subject placement, camera angle, silhouette, and scene layout.",
    "Preserve story intent and readability.",
    "Upgrade line quality, color, shading, and lighting while keeping the frame recognizable.",
    "Do not add extra characters, props, text, or major layout changes.",
    "Return only the edited image.",
  ].join(" ");
}

async function parseBody(req: Request) {
  try {
    return (await req.json()) as Record<string, unknown>;
  } catch {
    throw json({ status: "error", error: "Invalid JSON" }, 400);
  }
}

async function createPolishPrediction(imageInput: string, prompt: string) {
  const candidates: Array<Record<string, unknown>> = [
    {
      prompt,
      input_image: imageInput,
      aspect_ratio: "match_input_image",
      output_format: "png",
      safety_tolerance: 2,
    },
    {
      prompt,
      input_image: imageInput,
      output_format: "png",
      safety_tolerance: 2,
    },
    {
      prompt,
      image: imageInput,
      aspect_ratio: "match_input_image",
      output_format: "png",
    },
  ];

  let lastError: unknown = null;

  for (const input of candidates) {
    try {
      return await createOfficialPrediction(POLISH_OWNER, POLISH_NAME, input, {
        waitSeconds: 30,
        cancelAfter: "90s",
      });
    } catch (error) {
      lastError = error;
      if (error instanceof ReplicateApiError && error.status === 422) {
        continue;
      }
      throw error;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("All polish prediction variants failed");
}

async function renderPolishedImage(imageInput: string, prompt: string) {
  let prediction = await createPolishPrediction(imageInput, prompt);
  const terminalStates = new Set(["succeeded", "failed", "canceled"]);

  for (let attempt = 0; !terminalStates.has(prediction.status) && attempt < 24; attempt += 1) {
    await sleep(2500);
    prediction = await getPrediction(prediction.id);
  }

  if (prediction.status !== "succeeded") {
    throw new ReplicateApiError(normalizePredictionErrorMessage(prediction), 502, prediction);
  }

  const outputUrl = normalizePredictionOutputUrl(prediction.output);
  if (!outputUrl) {
    throw new ReplicateApiError("Replicate returned no output image URL", 502, prediction);
  }

  return outputUrl;
}

/**
 * Render with the funded chain: Replicate FLUX when a token is configured,
 * otherwise (or on Replicate failure) server-side Gemini image editing.
 * Either way the render stays INSIDE this function, so the BTL director's
 * prompt goes in and the BTL verifier scores what comes out — the whole
 * point of the polish pipeline.
 */
async function renderPolishedImageWithFallback(
  imageInput: string,
  prompt: string,
): Promise<{
  outputUrl: string;
  outputDataUrl: string;
  provider: "replicate" | "google";
  model: string;
  warnings: string[];
}> {
  const warnings: string[] = [];
  const hasReplicate = !!Deno.env.get("REPLICATE_API_TOKEN");
  const hasGemini = !!Deno.env.get("GEMINI_API_KEY");

  if (hasReplicate) {
    try {
      const outputUrl = await renderPolishedImage(imageInput, prompt);
      // Verification compares data URLs, never the remote URL — gateway
      // vision models are not guaranteed to fetch external links.
      const outputDataUrl = await fetchRemoteAssetAsDataUrl(outputUrl, "image/png");
      return { outputUrl, outputDataUrl, provider: "replicate", model: POLISH_MODEL, warnings };
    } catch (error) {
      if (!hasGemini) throw error;
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(
        `Replicate render failed (${message.slice(0, 140)}); rendered on Gemini instead.`,
      );
      console.warn("[polish-sketch] replicate failed; falling back to gemini:", message);
    }
  } else if (hasGemini) {
    warnings.push("REPLICATE_API_TOKEN not set; rendering polish on Gemini.");
  }

  if (!hasGemini) {
    throw new Error(
      "No polish renderer is configured. Set REPLICATE_API_TOKEN or GEMINI_API_KEY as an edge-function secret.",
    );
  }

  const gemini = await geminiEditImage({ prompt, imageDataUrl: imageInput });
  return {
    outputUrl: gemini.dataUrl,
    outputDataUrl: gemini.dataUrl,
    provider: "google",
    model: gemini.model,
    warnings,
  };
}

/* ------------------------------------------------------------------ */
/* Stage 1 — runtime director                                          */
/* ------------------------------------------------------------------ */

interface DirectionOutcome {
  prompt: string;
  source: "runtime" | "template";
  sceneDescription: string | null;
  invariants: string[];
  call: RuntimeCallMeta | null;
  warning: string | null;
}

async function directPolish(
  imageInput: string,
  stylePrompt: string,
): Promise<DirectionOutcome> {
  const fallback: DirectionOutcome = {
    prompt: buildPolishPrompt(stylePrompt),
    source: "template",
    sceneDescription: null,
    invariants: [],
    call: null,
    warning: null,
  };

  try {
    const { content, meta } = await runtimeChat(
      {
        messages: [
          {
            role: "system",
            content:
              "You are the polish-director stage of a storyboard tool. You inspect ONE rough sketch and author the image-edit prompt that will polish it. Return a single JSON object only.",
          },
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `Author a FLUX Kontext edit prompt to polish this storyboard sketch into a production-quality frame.

User style direction: ${stylePrompt?.trim() || "polished professional storyboard frame, clean digital illustration"}

Return JSON with exactly this shape:
{
  "sceneDescription": "one sentence describing what the sketch shows",
  "invariants": ["3-6 concrete visual facts the polished frame MUST preserve: subject placement, camera angle, key props, screen direction, silhouette"],
  "editPrompt": "the complete edit prompt to send to the image model"
}

editPrompt rules:
- Name the specific subjects, placements, and camera angle you actually see, so the image model preserves THEM rather than generic 'composition'.
- Explicitly instruct: keep the same composition, subject placement, camera angle, and scene layout; upgrade line quality, color, shading, and lighting; add no extra characters, props, or text.
- Fold the user style direction in naturally.
- 60-120 words, plain prose, no markdown.`,
              },
              { type: "image_url", image_url: { url: imageInput, detail: "auto" } },
            ],
          },
        ],
        response_format: { type: "json_object" },
        temperature: 0.3,
        max_tokens: 600,
      },
      { tier: "vision", feature: "polish.director" },
    );

    const parsed = parseJsonLoose(content);
    const record =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    const editPrompt =
      record && typeof record.editPrompt === "string" ? record.editPrompt.trim() : "";

    if (!editPrompt) {
      return {
        ...fallback,
        call: meta,
        warning:
          "Polish director returned no usable edit prompt; the legacy template prompt was used.",
      };
    }

    const invariants = Array.isArray(record?.invariants)
      ? (record!.invariants as unknown[])
          .map((item) => (typeof item === "string" ? item.trim() : ""))
          .filter(Boolean)
          .slice(0, 6)
      : [];

    return {
      prompt: editPrompt,
      source: "runtime",
      sceneDescription:
        record && typeof record.sceneDescription === "string"
          ? record.sceneDescription.trim()
          : null,
      invariants,
      call: meta,
      warning: null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "director stage failed";
    return {
      ...fallback,
      warning: `Polish director stage degraded to the template prompt (${message}).`,
    };
  }
}

/* ------------------------------------------------------------------ */
/* Stage 3 — runtime verification                                      */
/* ------------------------------------------------------------------ */

interface VerificationReport {
  attempt: number;
  scores: {
    composition: number;
    subjects: number;
    camera: number;
    styleUpgrade: number;
  };
  pass: boolean;
  issues: string[];
  correctivePrompt: string | null;
}

interface VerifyOutcome {
  report: VerificationReport | null;
  call: RuntimeCallMeta | null;
  warning: string | null;
}

function clampScore(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

async function verifyPolish(
  sketchInput: string,
  polishedUrl: string,
  invariants: string[],
  passThreshold: number,
  attempt: number,
): Promise<VerifyOutcome> {
  try {
    const { content, meta } = await runtimeChat(
      {
        messages: [
          {
            role: "system",
            content:
              "You are the polish-verification stage of a storyboard tool. Image 1 is the original sketch; image 2 is the polished output. Judge strictly whether the polish preserved the sketch. Return a single JSON object only.",
          },
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `Compare the polished frame (image 2) against the original sketch (image 1).

Invariants the polish was instructed to preserve:
${invariants.length > 0 ? invariants.map((item) => `- ${item}`).join("\n") : "- (none declared; judge composition, subjects, and camera generally)"}

Return JSON with exactly this shape:
{
  "scores": {
    "composition": 0,
    "subjects": 0,
    "camera": 0,
    "styleUpgrade": 0
  },
  "pass": true,
  "issues": ["each concrete deviation from the sketch or the invariants"],
  "correctivePrompt": "one sentence to append to the edit prompt to fix the worst issue, or null if pass"
}

Scoring (0-100 each):
- composition: same layout, subject placement, negative space, screen direction
- subjects: same subjects, same count, same poses and silhouettes, no additions
- camera: same shot size and angle
- styleUpgrade: how much the render quality genuinely improved over the sketch
Set pass=false if any of composition/subjects/camera is below ${passThreshold}.`,
              },
              { type: "image_url", image_url: { url: sketchInput, detail: "auto" } },
              { type: "image_url", image_url: { url: polishedUrl, detail: "auto" } },
            ],
          },
        ],
        response_format: { type: "json_object" },
        temperature: 0.1,
        max_tokens: 600,
      },
      { tier: "vision", feature: "polish.verify" },
    );

    const parsed = parseJsonLoose(content);
    const record =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    if (!record) {
      return {
        report: null,
        call: meta,
        warning: "Polish verification returned unparseable output; verification skipped.",
      };
    }

    const scoresRecord =
      record.scores && typeof record.scores === "object" && !Array.isArray(record.scores)
        ? (record.scores as Record<string, unknown>)
        : {};
    const scores = {
      composition: clampScore(scoresRecord.composition),
      subjects: clampScore(scoresRecord.subjects),
      camera: clampScore(scoresRecord.camera),
      styleUpgrade: clampScore(scoresRecord.styleUpgrade),
    };

    const computedPass =
      Math.min(scores.composition, scores.subjects, scores.camera) >= passThreshold;
    const modelPass = typeof record.pass === "boolean" ? record.pass : computedPass;

    const issues = Array.isArray(record.issues)
      ? (record.issues as unknown[])
          .map((item) => (typeof item === "string" ? item.trim() : ""))
          .filter(Boolean)
          .slice(0, 8)
      : [];

    return {
      report: {
        attempt,
        scores,
        pass: computedPass && modelPass,
        issues,
        correctivePrompt:
          typeof record.correctivePrompt === "string" && record.correctivePrompt.trim()
            ? record.correctivePrompt.trim()
            : null,
      },
      call: meta,
      warning: null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "verification failed";
    return {
      report: null,
      call: null,
      warning: `Polish verification stage was skipped (${message}).`,
    };
  }
}

/* ------------------------------------------------------------------ */
/* Handler                                                             */
/* ------------------------------------------------------------------ */

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return json({ status: "error", error: "Method not allowed" }, 405);
  }

  const runtimeCalls: RuntimeCallMeta[] = [];
  let ledgerBoardId: string | null = null;
  let ledgerUserId: string | null = null;

  try {
    // Auth + rate limits before any parsing or paid render.
    const guard = await enforceAbuseGuard(req, "polish");
    ledgerUserId = guard.userId;

    const body = await parseBody(req);
    const rawImageInput = String(body.imageInput || body.imageBase64 || "").trim();
    const stylePrompt = typeof body.stylePrompt === "string" ? body.stylePrompt : "";
    const boardId = typeof body.boardId === "string" ? body.boardId : null;
    ledgerBoardId = boardId;

    if (!rawImageInput) {
      return json({ status: "error", error: "imageInput is required" }, 400);
    }

    const imageInput = normalizeDataImageInput(rawImageInput);
    const directorEnabled = envFlag("POLISH_DIRECTOR", true) && !!Deno.env.get("BTL_API_KEY");
    const verifyEnabled = envFlag("POLISH_VERIFY", true) && !!Deno.env.get("BTL_API_KEY");
    const passThreshold = envInt("POLISH_PASS_THRESHOLD", 40, 95, 70);
    const maxRegens = envInt("POLISH_MAX_REGEN", 0, 2, 1);

    const warnings: string[] = [];

    /* Stage 1 — direct */
    let direction: DirectionOutcome;
    if (directorEnabled) {
      direction = await directPolish(imageInput, stylePrompt);
      if (direction.call) runtimeCalls.push(direction.call);
      if (direction.warning) warnings.push(direction.warning);
    } else {
      direction = {
        prompt: buildPolishPrompt(stylePrompt),
        source: "template",
        sceneDescription: null,
        invariants: [],
        call: null,
        warning: null,
      };
      if (!Deno.env.get("BTL_API_KEY")) {
        warnings.push("BTL_API_KEY not configured; polish ran without runtime direction.");
      }
    }

    /* Stage 2 + 3 — render, verify, and correct once if needed */
    const verificationAttempts: VerificationReport[] = [];
    let activePrompt = direction.prompt;
    const initialRender = await renderPolishedImageWithFallback(imageInput, activePrompt);
    warnings.push(...initialRender.warnings);
    let outputUrl = initialRender.outputUrl;
    let outputDataUrl = initialRender.outputDataUrl;
    let renderProvider: "replicate" | "google" = initialRender.provider;
    let renderModel = initialRender.model;
    let regenCount = 0;

    if (verifyEnabled) {
      for (let attempt = 1; ; attempt += 1) {
        const verification = await verifyPolish(
          imageInput,
          outputDataUrl,
          direction.invariants,
          passThreshold,
          attempt,
        );
        if (verification.call) runtimeCalls.push(verification.call);
        if (verification.warning) warnings.push(verification.warning);
        if (!verification.report) break;

        verificationAttempts.push(verification.report);

        const shouldRegenerate =
          !verification.report.pass &&
          regenCount < maxRegens &&
          !!verification.report.correctivePrompt;

        if (!shouldRegenerate) break;

        regenCount += 1;
        activePrompt = `${direction.prompt} Correction from verification: ${verification.report.correctivePrompt}`;
        warnings.push(
          `Verification failed on attempt ${attempt} (scores: composition ${verification.report.scores.composition}, subjects ${verification.report.scores.subjects}, camera ${verification.report.scores.camera}); the runtime authored a corrective prompt and the frame was regenerated.`,
        );
        const regenRender = await renderPolishedImageWithFallback(imageInput, activePrompt);
        warnings.push(...regenRender.warnings);
        outputUrl = regenRender.outputUrl;
        outputDataUrl = regenRender.outputDataUrl;
        renderProvider = regenRender.provider;
        renderModel = regenRender.model;
      }
    }

    const imageBase64 = outputDataUrl;
    const finalReport = verificationAttempts[verificationAttempts.length - 1] ?? null;
    const totals = summarizeRuntimeCalls(runtimeCalls);

    await scheduleUsageRecording(runtimeCalls, { boardId, userId: guard.userId });

    return json({
      status: "success",
      provider: renderProvider,
      model: renderModel,
      outputUrl,
      imageBase64,
      prompt: activePrompt,
      direction: {
        source: direction.source,
        sceneDescription: direction.sceneDescription,
        invariants: direction.invariants,
      },
      verification: {
        enabled: verifyEnabled,
        passThreshold,
        attempts: verificationAttempts,
        finalPass: finalReport ? finalReport.pass : null,
        regenerations: regenCount,
      },
      runtime: {
        calls: runtimeCalls.map((meta) => ({
          feature: meta.feature,
          tier: meta.tier,
          servedModel: meta.servedModel,
          totalTokens: meta.usage?.totalTokens ?? 0,
          costUsd: meta.costUsd,
          cacheStatus: meta.cacheStatus,
          latencyMs: meta.latencyMs,
        })),
        totals: {
          calls: totals.calls,
          totalTokens: totals.totalTokens,
          costUsd: totals.costUsd,
          savingsUsd: totals.savingsUsd,
          cacheHits: totals.cacheHits,
        },
      },
      warnings,
    });
  } catch (error) {
    console.error("polish-sketch error:", error);

    // BTL calls that succeeded before this failure (e.g. the director stage
    // before a Replicate 402) still cost money — ledger them.
    if (runtimeCalls.length > 0) {
      scheduleUsageRecording(runtimeCalls, {
        boardId: ledgerBoardId,
        userId: ledgerUserId,
      }).catch(() => {});
    }

    if (error instanceof GuardError) {
      return guardErrorResponse(error, corsHeaders);
    }

    if (error instanceof Response) {
      return error;
    }

    if (error instanceof GeminiImageError) {
      const normalized = normalizeProviderError("google", error);
      return json(
        {
          status: "error",
          error: normalized.userMessage,
          category: normalized.category,
          details: { message: normalized.message, code: normalized.code },
          provider: "google",
          model: Deno.env.get("GEMINI_POLISH_MODEL") || "gemini-2.5-flash-image",
        },
        normalized.statusCode,
      );
    }

    if (error instanceof ReplicateApiError) {
      const status = [400, 401, 402, 403, 404, 409, 422, 429].includes(error.status)
        ? error.status
        : 502;
      return json(
        {
          status: "error",
          error: error.message,
          details: error.details,
          provider: "replicate",
          model: POLISH_MODEL,
        },
        status,
      );
    }

    return json(
      {
        status: "error",
        error: error instanceof Error ? error.message : "Unknown polish error",
        provider: "replicate",
        model: POLISH_MODEL,
      },
      500,
    );
  }
});
