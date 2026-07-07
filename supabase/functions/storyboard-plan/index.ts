/**
 * storyboard-plan — thin HTTP handler around the BTL Runtime planning pipeline.
 *
 * All orchestration lives in _shared/plan-pipeline.ts (pure, tested, shared
 * with the eval harness). This file only:
 *   - validates the request (legacy validation + error taxonomy preserved)
 *   - resolves feature flags from env
 *   - runs the pipeline
 *   - records per-call telemetry to the ai_usage ledger
 *   - maps failures to the client's existing error categories
 */

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import type {
  StoryboardFrameInput,
  StoryboardPlanningRequest,
} from "../_shared/storyboard-types.ts";
import {
  RuntimeApiError,
  getRuntimeConfig,
  type RuntimeCallMeta,
} from "../_shared/runtime-client.ts";
import {
  asNumber,
  asString,
  asStringArray,
  isObject,
  runStoryboardPipeline,
} from "../_shared/plan-pipeline.ts";
import { scheduleUsageRecording } from "../_shared/usage-ledger.ts";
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

type StoryboardErrorCategory =
  | "transient_upstream"
  | "billing_quota"
  | "auth_config"
  | "validation";

class StoryboardPlanningError extends Error {
  category: StoryboardErrorCategory;
  status: number;
  code?: string;
  requestId?: string;
  model: string;
  retryCount: number;
  selectedFrameIds: string[];
  providerMessage?: string;

  constructor(params: {
    message: string;
    category: StoryboardErrorCategory;
    status: number;
    code?: string;
    requestId?: string;
    model: string;
    retryCount: number;
    selectedFrameIds: string[];
    providerMessage?: string;
  }) {
    super(params.message);
    this.name = "StoryboardPlanningError";
    this.category = params.category;
    this.status = params.status;
    this.code = params.code;
    this.requestId = params.requestId;
    this.model = params.model;
    this.retryCount = params.retryCount;
    this.selectedFrameIds = params.selectedFrameIds;
    this.providerMessage = params.providerMessage;
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function normalizeProvider(value?: string | null): "google" | "btl" {
  const normalized = value?.trim().toLowerCase();
  switch (normalized) {
    case "btl":
    case "runtime":
    case "zai": // legacy client value — the runtime path replaces it
    case "z.ai":
    case "glm":
    case "glm-5":
    case "glm-5.1":
      return "btl";
    case "google":
    case "gemini":
      return "google";
    default:
      return "btl";
  }
}

function envFlag(name: string, defaultValue: boolean): boolean {
  const raw = Deno.env.get(name)?.trim().toLowerCase();
  if (!raw) return defaultValue;
  return !["disabled", "off", "false", "0"].includes(raw);
}

function parseRequest(raw: unknown): StoryboardPlanningRequest {
  if (!isObject(raw)) {
    throw new Error("Request body must be a JSON object");
  }

  if (!Array.isArray(raw.frames) || raw.frames.length === 0) {
    throw new Error("Request must include a non-empty frames array");
  }

  const frames: StoryboardFrameInput[] = raw.frames.map((frame, index) => {
    if (!isObject(frame)) {
      throw new Error(`Frame ${index + 1} must be an object`);
    }

    const id = asString(frame.id, `frame-${index + 1}`);
    const order = asNumber(frame.order, index);

    return {
      id,
      order,
      title: asString(frame.title) || null,
      imageUrl: asString(frame.imageUrl) || null,
      durationMs: frame.durationMs == null ? null : asNumber(frame.durationMs, 0),
      motionNotes: asString(frame.motionNotes) || null,
      description: asString(frame.description) || null,
      dialogue: asString(frame.dialogue) || null,
    };
  });

  let revision: StoryboardPlanningRequest["revision"] = null;
  if (isObject(raw.revision)) {
    const instruction = asString(raw.revision.instruction);
    if (instruction) {
      revision = { instruction, focus: asStringArray(raw.revision.focus) };
    }
  }

  const previousPlan = isObject(raw.previousPlan)
    ? (raw.previousPlan as StoryboardPlanningRequest["previousPlan"])
    : null;

  const directorControlsRaw = raw.directorControls;
  const directorControls = isObject(directorControlsRaw)
    ? {
        mood: asString(directorControlsRaw.mood) || null,
        pacing: asString(directorControlsRaw.pacing) || null,
        camera: asString(directorControlsRaw.camera) || null,
        lens: asString(directorControlsRaw.lens) || null,
        lighting: asString(directorControlsRaw.lighting) || null,
        colorGrade: asString(directorControlsRaw.colorGrade) || null,
        motionIntensity:
          directorControlsRaw.motionIntensity == null
            ? null
            : asNumber(directorControlsRaw.motionIntensity, 0),
        continuityStrictness:
          directorControlsRaw.continuityStrictness == null
            ? null
            : asNumber(directorControlsRaw.continuityStrictness, 0),
        avoidList: asStringArray(directorControlsRaw.avoidList ?? directorControlsRaw.noGoList),
      }
    : null;

  return {
    boardId: asString(raw.boardId) || undefined,
    projectTitle: asString(raw.projectTitle) || undefined,
    creativeBrief: asString(raw.creativeBrief) || undefined,
    aspectRatio: asString(raw.aspectRatio) || undefined,
    selectedFrameIds: asStringArray(raw.selectedFrameIds),
    directorControls,
    provider: normalizeProvider(
      asString(raw.provider) || Deno.env.get("STORYBOARD_AI_PROVIDER") || "btl",
    ),
    frames,
    revision,
    previousPlan,
  };
}

function classifyStoryboardError(
  error: unknown,
  model: string,
  selectedFrameIds: string[],
): StoryboardPlanningError {
  if (error instanceof StoryboardPlanningError) {
    return error;
  }

  if (error instanceof RuntimeApiError) {
    const providerMessage = error.details.providerMessage;
    const normalizedMessage = providerMessage.toLowerCase();
    const status = error.details.status;

    const isBillingFailure =
      status === 402 ||
      status === 429 ||
      normalizedMessage.includes("quota") ||
      normalizedMessage.includes("insufficient balance") ||
      normalizedMessage.includes("billing") ||
      normalizedMessage.includes("rate limit");
    const isAuthOrConfig =
      status === 401 ||
      status === 403 ||
      normalizedMessage.includes("unauthorized") ||
      normalizedMessage.includes("forbidden") ||
      normalizedMessage.includes("api key");
    const isTransientUpstream =
      status >= 500 ||
      status === 408 ||
      normalizedMessage.includes("temporarily unavailable") ||
      normalizedMessage.includes("network") ||
      normalizedMessage.includes("timeout");

    if (isBillingFailure) {
      return new StoryboardPlanningError({
        message:
          "The planning service is rate-limited or out of quota on the BTL Runtime. Wait a moment and try again.",
        category: "billing_quota",
        status: 429,
        code: error.details.code,
        requestId: error.details.requestId,
        model: error.details.model,
        retryCount: error.details.attempts,
        selectedFrameIds,
        providerMessage,
      });
    }

    if (isAuthOrConfig) {
      return new StoryboardPlanningError({
        message:
          "The planning service could not authenticate with the BTL Runtime. Verify BTL_API_KEY in the edge-function secrets.",
        category: "auth_config",
        status: status >= 500 ? 500 : status,
        code: error.details.code,
        requestId: error.details.requestId,
        model: error.details.model,
        retryCount: error.details.attempts,
        selectedFrameIds,
        providerMessage,
      });
    }

    if (isTransientUpstream) {
      return new StoryboardPlanningError({
        message:
          "The planning service is temporarily unavailable while the runtime recovers. It already retried and failed over where possible.",
        category: "transient_upstream",
        status: 503,
        code: error.details.code,
        requestId: error.details.requestId,
        model: error.details.model,
        retryCount: error.details.attempts,
        selectedFrameIds,
        providerMessage,
      });
    }

    return new StoryboardPlanningError({
      message:
        "The BTL Runtime rejected the planning request. Review the provider response before retrying.",
      category: "validation",
      status: 400,
      code: error.details.code,
      requestId: error.details.requestId,
      model: error.details.model,
      retryCount: error.details.attempts,
      selectedFrameIds,
      providerMessage,
    });
  }

  const message = error instanceof Error ? error.message : "Storyboard planning failed";
  const normalizedMessage = message.toLowerCase();

  if (normalizedMessage.includes("missing btl_api_key")) {
    return new StoryboardPlanningError({
      message:
        "The planning service is missing required configuration. Set BTL_API_KEY in the deployed environment.",
      category: "auth_config",
      status: 500,
      model,
      retryCount: 0,
      selectedFrameIds,
      providerMessage: message,
    });
  }

  if (
    normalizedMessage.includes("request body must be a json object") ||
    normalizedMessage.includes("request must include a non-empty frames array") ||
    normalizedMessage.includes("must be an object")
  ) {
    return new StoryboardPlanningError({
      message:
        "The storyboard input is incomplete. Add at least one ordered frame with timing or notes and try again.",
      category: "validation",
      status: 400,
      model,
      retryCount: 0,
      selectedFrameIds,
      providerMessage: message,
    });
  }

  return new StoryboardPlanningError({
    message:
      "The planning service hit an unexpected error. Try again shortly and review the latest logs if it persists.",
    category: "transient_upstream",
    status: 503,
    model,
    retryCount: 0,
    selectedFrameIds,
    providerMessage: message,
  });
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  let selectedFrameIds: string[] = [];
  let ledgerBoardId: string | null = null;
  let ledgerUserId: string | null = null;
  let reportedModel = Deno.env.get("BTL_MODEL_PLANNING") ||
    Deno.env.get("BTL_MODEL_DEFAULT") ||
    "btl-2";

  try {
    // Auth + rate limits before any parsing or model spend.
    const guard = await enforceAbuseGuard(req, "plan");
    ledgerUserId = guard.userId;

    const body = await req.json();
    const request = parseRequest(body);
    ledgerBoardId = request.boardId ?? null;
    selectedFrameIds =
      request.selectedFrameIds && request.selectedFrameIds.length > 0
        ? request.selectedFrameIds
        : request.frames.map((frame) => frame.id);

    if (request.provider === "google") {
      return jsonResponse(
        {
          error:
            "The storyboard planning edge function implements the BTL Runtime path. The legacy Google path remains in the client workflow.",
        },
        501,
      );
    }

    // Fail fast with the auth_config taxonomy if the runtime key is absent.
    getRuntimeConfig();

    const { result, calls } = await runStoryboardPipeline(request, {
      flags: {
        vision: envFlag("PLAN_VISION", true),
        continuityLint: envFlag("CONTINUITY_LINT", true),
      },
    });
    reportedModel = result.model;

    // Persist telemetry via EdgeRuntime.waitUntil when available (awaits a
    // single small insert otherwise) so ledger rows survive the response.
    await scheduleUsageRecording(calls, { boardId: request.boardId, userId: guard.userId });

    return jsonResponse(result);
  } catch (error) {
    if (error instanceof GuardError) {
      return guardErrorResponse(error, corsHeaders);
    }

    // Ledger any runtime calls that succeeded before this failure — they
    // cost real money even though the plan did not complete.
    const orphanCalls = (error as { runtimeCalls?: RuntimeCallMeta[] } | null)?.runtimeCalls;
    if (Array.isArray(orphanCalls) && orphanCalls.length > 0) {
      scheduleUsageRecording(orphanCalls, {
        boardId: ledgerBoardId,
        userId: ledgerUserId,
      }).catch(() => {});
    }

    const failure = classifyStoryboardError(error, reportedModel, selectedFrameIds);
    console.error("[storyboard-plan]", {
      category: failure.category,
      status: failure.status,
      code: failure.code,
      requestId: failure.requestId,
      selectedFrameIds: failure.selectedFrameIds,
      model: failure.model,
      retryCount: failure.retryCount,
      providerMessage: failure.providerMessage,
    });

    return jsonResponse(
      {
        error: failure.message,
        category: failure.category,
        status: failure.status,
        code: failure.code,
        requestId: failure.requestId,
        selectedFrameIds: failure.selectedFrameIds,
        model: failure.model,
        retryCount: failure.retryCount,
        providerMessage: failure.providerMessage,
      },
      failure.status,
    );
  }
});
