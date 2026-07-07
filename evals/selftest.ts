/**
 * Selftest — executable verification of every pure seam in the runtime
 * integration, plus a fully mocked end-to-end pipeline run. No network.
 *
 *   npm run selftest
 *
 * Mirrored Deno tests for the edge runtime live in supabase/functions/tests/.
 */

import {
  cleanModelText,
  extractBodyTelemetry,
  extractHeaderTelemetry,
  extractMessageContent,
  extractResponsesText,
  messagesAsResponsesInput,
  parseRetryAfterMs,
  isModelFallbackEligible,
  isRetryableStatus,
  parseJsonLoose,
  resolveTierModels,
  summarizeRuntimeCalls,
  type RuntimeCallMeta,
} from "../supabase/functions/_shared/runtime-client.ts";
import {
  buildFallbackAnalysis,
  normalizeVisionAnalysis,
} from "../supabase/functions/_shared/frame-vision.ts";
import { normalizeContinuityFindings } from "../supabase/functions/_shared/continuity-lint.ts";
import { buildLedgerRow } from "../supabase/functions/_shared/usage-ledger.ts";
import {
  buildRateBuckets,
  parseClientIp,
  resolveGuardLimits,
  utcDateKey,
} from "../supabase/functions/_shared/abuse-guard.ts";
import {
  ZAI_IMAGE_MAX_BYTES,
  estimateBase64Bytes,
  mapZaiTaskStatus,
  normalizeZaiImageInput,
  zaiSizeForAspectRatio,
} from "../supabase/functions/_shared/zai-video.ts";
import {
  runStoryboardPipeline,
} from "../supabase/functions/_shared/plan-pipeline.ts";
import type {
  StoryboardFrameInput,
  StoryboardPlanningRequest,
  StoryboardPlanningResult,
} from "../supabase/functions/_shared/storyboard-types.ts";
import type { RuntimeChatFn } from "../supabase/functions/_shared/frame-vision.ts";
import { structuralScore } from "./scoring.ts";

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`  ok    ${name}`);
  } else {
    failed += 1;
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function section(title: string) {
  console.log(`\n== ${title}`);
}

/* ------------------------------------------------------------------ */
section("tier resolution");

{
  const env = (name: string) =>
    ({
      BTL_MODEL_VISION: "cheap-vision-1",
      BTL_MODEL_PLANNING: "frontier-1",
      BTL_MODEL_PLANNING_FALLBACK: "frontier-backup",
      BTL_MODEL_FALLBACK: "btl-2",
    })[name];

  const tiers = resolveTierModels(env, "btl-2");
  check("vision tier uses explicit model", tiers.vision.primary === "cheap-vision-1");
  check("vision tier falls back to global fallback", tiers.vision.fallback === "btl-2");
  check("planning tier explicit fallback wins", tiers.planning.fallback === "frontier-backup");
  check("unset tier uses default model", tiers.continuity.primary === "btl-2");
  check(
    "fallback equal to primary collapses to null",
    tiers.continuity.fallback === null,
  );
}

/* ------------------------------------------------------------------ */
section("header telemetry extraction");

{
  const tel = extractHeaderTelemetry({
    "x-btl-cost": "$0.00312",
    "x-btl-cache-status": "HIT",
    "x-btl-savings-usd": "0.0011",
    "x-btl-route": "groq/llama-3.3-70b",
    "x-request-id": "req_abc123",
    "content-type": "application/json",
  });
  check("cost parsed from $-prefixed header", tel.costUsd === 0.00312, String(tel.costUsd));
  check("cache status lowercased", tel.cacheStatus === "hit");
  check("savings parsed", tel.savingsUsd === 0.0011);
  check("request id captured", tel.requestId === "req_abc123");
  check(
    "all x-btl-* headers preserved verbatim for kickoff verification",
    tel.raw["x-btl-route"] === "groq/llama-3.3-70b" && !("content-type" in tel.raw),
  );

  const empty = extractHeaderTelemetry({ "content-type": "application/json" });
  check(
    "absent telemetry stays null (never invented)",
    empty.costUsd === null && empty.savingsUsd === null && empty.cacheStatus === null,
  );
}

/* ------------------------------------------------------------------ */
section("body telemetry extraction");

{
  const openaiStyle = extractBodyTelemetry({
    model: "served-model-x",
    id: "chatcmpl-1",
    usage: {
      prompt_tokens: 900,
      completion_tokens: 150,
      total_tokens: 1050,
      prompt_tokens_details: { cached_tokens: 640 },
    },
  });
  check("usage totals parsed", openaiStyle.usage?.totalTokens === 1050);
  check("openai-style cached tokens parsed", openaiStyle.usage?.cachedPromptTokens === 640);
  check("served model captured", openaiStyle.servedModel === "served-model-x");

  const anthropicStyle = extractBodyTelemetry({
    usage: { prompt_tokens: 100, completion_tokens: 10, cache_read_input_tokens: 80, cost: 0.002 },
  });
  check(
    "anthropic-style cache_read tokens parsed",
    anthropicStyle.usage?.cachedPromptTokens === 80,
  );
  check("body-level cost parsed", anthropicStyle.costUsd === 0.002);

  const bare = extractBodyTelemetry({ choices: [] });
  check("missing usage yields null usage and cost", bare.usage === null && bare.costUsd === null);
}

/* ------------------------------------------------------------------ */
section("model-output cleanup + loose JSON");

{
  check(
    "markdown fences stripped",
    cleanModelText('```json\n{"a":1}\n```') === '{"a":1}',
  );
  check(
    "think tags stripped",
    cleanModelText('<think>reasoning...</think>{"a":1}') === '{"a":1}',
  );
  const loose = parseJsonLoose('Here is your plan: {"scenes":[{"x":1}]} hope it helps!');
  check(
    "widest-brace slice recovers embedded JSON",
    !!loose && (loose as { scenes: unknown[] }).scenes.length === 1,
  );
  check("unrecoverable text returns null", parseJsonLoose("no json here") === null);
}

/* ------------------------------------------------------------------ */
section("retry / failover classification");

{
  check("429 retryable", isRetryableStatus(429));
  check("503 retryable", isRetryableStatus(503));
  check("400 not retryable", !isRetryableStatus(400));
  check(
    "model-not-found 404 is fallback-eligible",
    isModelFallbackEligible(404, 'The model "x" does not exist'),
  );
  check(
    "generic validation 400 is NOT fallback-eligible",
    !isModelFallbackEligible(400, "messages: field required"),
  );
}

/* ------------------------------------------------------------------ */
section("runtime totals aggregation");

{
  const call = (over: Partial<RuntimeCallMeta>): RuntimeCallMeta => ({
    feature: "plan.vision",
    tier: "vision",
    requestedModel: "m",
    servedModel: "m",
    endpoint: "https://api.badtheorylabs.com/v1",
    transport: "chat",
    transportFallback: false,
    latencyMs: 100,
    attempts: 1,
    fallbackUsed: false,
    jsonModeDowngraded: false,
    usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120, cachedPromptTokens: null },
    costUsd: null,
    savingsUsd: null,
    cacheStatus: null,
    requestId: null,
    costSource: null,
    rawTelemetryHeaders: {},
    ...over,
  });

  const totals = summarizeRuntimeCalls([
    call({ costUsd: 0.001, cacheStatus: "miss" }),
    call({ feature: "plan.synthesis", tier: "planning", costUsd: 0.004, cacheStatus: "hit", fallbackUsed: true }),
    call({ feature: "plan.lint", tier: "continuity" }),
  ]);

  check("call count", totals.calls === 3);
  check("token sum", totals.totalTokens === 360);
  check("cost sums only reported values", totals.costUsd === 0.005);
  check("cache hits counted", totals.cacheHits === 1);
  check("fallbacks counted", totals.fallbacksUsed === 1);
  check("byFeature buckets", totals.byFeature["plan.synthesis"]?.calls === 1);

  const noCost = summarizeRuntimeCalls([call({}), call({})]);
  check("all-null costs stay null (not zero)", noCost.costUsd === null);
}

/* ------------------------------------------------------------------ */
section("continuity findings normalization");

{
  const findings = normalizeContinuityFindings(
    {
      findings: [
        {
          severity: "HIGH",
          category: "prop",
          frameIds: ["f1", "ghost-frame", "f2"],
          issue: "Red satchel switches shoulders between f1 and f2",
          suggestion: "Keep satchel on right shoulder",
        },
        { severity: "weird", category: "nonsense", frameIds: [], issue: "Vague vibes" },
        { issue: "" },
        "not-an-object",
      ],
    },
    new Set(["f1", "f2"]),
  );

  check("valid finding kept", findings.length === 2);
  check("severity uppercased input normalized", findings[0].severity === "high");
  check("unknown frame ids filtered", findings[0].frameIds.join(",") === "f1,f2");
  check("invalid severity/category coerced to defaults", findings[1].severity === "medium" && findings[1].category === "style");
}

/* ------------------------------------------------------------------ */
section("ledger row building");

{
  const meta: RuntimeCallMeta = {
    feature: "polish.verify",
    tier: "vision",
    requestedModel: "req-m",
    servedModel: "served-m",
    endpoint: "e",
    transport: "responses",
    transportFallback: false,
    latencyMs: 1234.6,
    attempts: 2,
    fallbackUsed: true,
    jsonModeDowngraded: false,
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedPromptTokens: 4 },
    costUsd: 0.0002,
    savingsUsd: null,
    cacheStatus: "hit",
    requestId: "r1",
    costSource: "header",
    rawTelemetryHeaders: {},
  };

  const row = buildLedgerRow(meta, {
    boardId: "123e4567-e89b-42d3-a456-426614174000",
    userId: "not-a-uuid",
  });
  check("valid board uuid kept", row.board_id === "123e4567-e89b-42d3-a456-426614174000");
  check("invalid user uuid sanitized to null", row.user_id === null);
  check("latency rounded", row.latency_ms === 1235);
  check("cache + cost mapped", row.cache_status === "hit" && row.cost_usd === 0.0002);
  check("fallback flag mapped", row.fallback_used === true);
  check("transport recorded", row.transport === "responses");
}

/* ------------------------------------------------------------------ */
section("vision analysis normalization");

{
  const frame: StoryboardFrameInput = {
    id: "f9",
    order: 3,
    title: "Bridge",
    imageUrl: "data:image/png;base64,xxx",
    durationMs: 2000,
    motionNotes: null,
    description: null,
    dialogue: null,
  };

  const grounded = normalizeVisionAnalysis(
    { summary: "Bike mid-air over bridge gap", subjects: ["courier on bike"], setting: "raised drawbridge" },
    frame,
    3,
  );
  check("grounded analysis flags sourceImageUsed", grounded.sourceImageUsed === true);
  check("grounded fields pass through", grounded.setting === "raised drawbridge");

  const fallback = buildFallbackAnalysis(frame, 3);
  check("fallback analysis is honest about degradation", fallback.sourceImageUsed === false && fallback.ambiguityNotes.length === 1);
}

/* ------------------------------------------------------------------ */
section("structural scorer discriminates");

const goodFrames: StoryboardFrameInput[] = [
  { id: "f1", order: 0, title: "A", durationMs: 2000, motionNotes: null, description: "desc", dialogue: null, imageUrl: null },
  { id: "f2", order: 1, title: "B", durationMs: 2000, motionNotes: null, description: "desc", dialogue: null, imageUrl: null },
];

function makePlan(overrides: Partial<StoryboardPlanningResult> = {}): StoryboardPlanningResult {
  return {
    provider: "btl",
    model: "m",
    models: { vision: "m", planning: "m", continuity: "m", renderStrategy: "m", revisionReasoning: "m" },
    endpoints: { vision: "e", planning: "e", continuity: "e", renderStrategy: "e", revisionReasoning: "e" },
    generatedAt: "now",
    frameAnalyses: goodFrames.map((frame, index) => ({
      frameId: frame.id,
      order: index,
      title: frame.title ?? null,
      summary: "A concrete twenty-plus character frame summary.",
      subjects: ["subject"],
      setting: "setting",
      action: "action",
      cameraIntent: "low-angle wide",
      composition: "subject camera-left, window camera-right",
      continuitySignals: ["window camera-right"],
      ambiguityNotes: [],
      sourceImageUsed: false,
    })),
    summary: { projectTitle: "t", narrative: "n", totalScenes: 1, totalShots: 2, estimatedDurationSeconds: 4 },
    scenes: [
      {
        sceneId: "s1",
        order: 1,
        label: "Scene 1",
        summary: "s",
        goal: "g",
        emotionalBeat: "e",
        sourceFrameIds: ["f1", "f2"],
        shots: [
          { shotId: "sh1", order: 1, label: "Shot 1", shotType: "wide", camera: "push-in", composition: "c", action: "a", sourceFrameIds: ["f1"], estimatedDurationSeconds: 2, dialogueOrVO: null, continuityNotes: [], promptDirectives: ["keep window camera-right"] },
          { shotId: "sh2", order: 2, label: "Shot 2", shotType: "close-up", camera: "static", composition: "c", action: "a", sourceFrameIds: ["f2"], estimatedDurationSeconds: 2, dialogueOrVO: null, continuityNotes: [], promptDirectives: [] },
        ],
      },
    ],
    continuityConstraints: [
      { id: "c1", category: "prop", rule: "Window frame stays camera-right in every shot", priority: "high", appliesToFrameIds: ["f1", "f2"] },
      { id: "c2", category: "lighting", rule: "Warm key from camera-left across the scene", priority: "medium", appliesToFrameIds: ["f1", "f2"] },
    ],
    renderStrategy: {
      narrativeMode: "shot-per-shot",
      recommendedAspectRatio: "16:9",
      anchorFrameIds: ["f1"],
      consistencyApproach: "anchor to f1",
      motionStyle: "smooth",
      transitionStrategy: "cuts",
      batchingPlan: ["batch 1: f1-f2"],
      revisionHooks: ["swap shot 2 duration"],
    },
    revisionContext: { canRevise: true, suggestedNextInputs: ["x"] },
    warnings: [],
    ...overrides,
  };
}

{
  const good = structuralScore(makePlan(), goodFrames);
  check("well-formed plan scores 100", good.score === 100, `got ${good.score}`);

  const broken = structuralScore(
    makePlan({
      scenes: [
        {
          ...makePlan().scenes[0],
          sourceFrameIds: ["f1"],
          shots: [
            { ...makePlan().scenes[0].shots[0], sourceFrameIds: ["nonexistent"], estimatedDurationSeconds: 90 },
          ],
        },
      ],
      continuityConstraints: [],
    }),
    goodFrames,
  );
  check("broken plan penalized", broken.score <= 45, `got ${broken.score}`);
  check(
    "failures are named",
    broken.checks.some((c) => c.name === "shot_frame_refs_valid" && !c.passed),
  );
}

/* ------------------------------------------------------------------ */
section("end-to-end pipeline with mocked runtime");

{
  const callLog: Array<{ tier: string; feature: string; hasImage: boolean }> = [];

  const synthesisPayload = {
    frameAnalyses: [],
    summary: { projectTitle: "Mock", narrative: "Mock narrative", totalScenes: 1, totalShots: 2, estimatedDurationSeconds: 4 },
    scenes: [
      {
        sceneId: "s1", order: 1, label: "Scene 1", summary: "s", goal: "g", emotionalBeat: "e",
        sourceFrameIds: ["f1", "f2"],
        shots: [
          { shotId: "sh1", order: 1, label: "Shot 1", shotType: "wide", camera: "push", composition: "c", action: "a", sourceFrameIds: ["f1"], estimatedDurationSeconds: 2, dialogueOrVO: null, continuityNotes: [], promptDirectives: [] },
          { shotId: "sh2", order: 2, label: "Shot 2", shotType: "close-up", camera: "hold", composition: "c", action: "a", sourceFrameIds: ["f2"], estimatedDurationSeconds: 2, dialogueOrVO: null, continuityNotes: [], promptDirectives: [] },
        ],
      },
    ],
    continuityConstraints: [
      { id: "c1", category: "prop", rule: "Satchel stays on right shoulder throughout", priority: "high", appliesToFrameIds: ["f1", "f2"] },
    ],
    renderStrategy: { narrativeMode: "hybrid", recommendedAspectRatio: "16:9", anchorFrameIds: ["f1"], consistencyApproach: "x", motionStyle: "y", transitionStrategy: "z", batchingPlan: ["one"], revisionHooks: ["h"] },
    revisionContext: { canRevise: true, suggestedNextInputs: ["a"] },
    warnings: ["model-side warning"],
  };

  const mockChat: RuntimeChatFn = async (request, options) => {
    const userContent = request.messages[request.messages.length - 1]?.content;
    const hasImage =
      Array.isArray(userContent) && userContent.some((part) => part.type === "image_url");
    callLog.push({ tier: options.tier, feature: options.feature, hasImage });

    const payloadByTier: Record<string, unknown> = {
      vision: {
        summary: "Courier grabs red satchel in doorway",
        subjects: ["courier with red satchel"],
        setting: "rainy doorway",
        action: "grabbing satchel",
        cameraIntent: "medium shot",
        composition: "courier camera-left, bike camera-right",
        continuitySignals: ["red satchel on right shoulder"],
        ambiguityNotes: [],
      },
      planning: synthesisPayload,
      revision: synthesisPayload,
      continuity: {
        findings: [
          { id: "l1", severity: "high", category: "prop", frameIds: ["f1", "f2"], issue: "Satchel shoulder swaps", suggestion: "Pin to right shoulder" },
        ],
      },
    };

    return {
      content: JSON.stringify(payloadByTier[options.tier] ?? {}),
      raw: {},
      meta: {
        feature: options.feature,
        tier: options.tier,
        requestedModel: `${options.tier}-model`,
        servedModel: `${options.tier}-model`,
        endpoint: "https://api.badtheorylabs.com/v1",
        transport: "chat",
        transportFallback: false,
        latencyMs: 42,
        attempts: 1,
        fallbackUsed: false,
        jsonModeDowngraded: false,
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150, cachedPromptTokens: options.tier === "planning" ? 60 : null },
        costUsd: 0.001,
        savingsUsd: null,
        cacheStatus: options.tier === "planning" ? "hit" : "miss",
        requestId: `req-${options.tier}`,
        costSource: "header",
        rawTelemetryHeaders: {},
      },
    };
  };

  const request: StoryboardPlanningRequest = {
    projectTitle: "Mock chase",
    provider: "btl",
    frames: [
      { id: "f1", order: 0, title: "Pickup", imageUrl: "data:image/png;base64,AAA", durationMs: 2000, motionNotes: null, description: "pickup", dialogue: null },
      { id: "f2", order: 1, title: "Sprint", imageUrl: null, durationMs: 2000, motionNotes: null, description: "sprint", dialogue: null },
    ],
    revision: null,
    previousPlan: null,
  };

  const outcome = await runStoryboardPipeline(request, {
    chat: mockChat,
    flags: { vision: true, continuityLint: true },
    now: () => "2026-07-03T00:00:00.000Z",
  });

  const tiersUsed = callLog.map((entry) => entry.tier).join(",");
  check("stage order vision→planning→continuity", tiersUsed === "vision,planning,continuity", tiersUsed);
  check("vision call carried the image", callLog[0].hasImage === true);
  check("provider reported as btl", outcome.result.provider === "btl");
  check(
    "per-tier models reported truthfully",
    outcome.result.models.vision === "vision-model" &&
      outcome.result.models.planning === "planning-model" &&
      outcome.result.models.continuity === "continuity-model",
  );
  check(
    "grounded frame marked, image-less frame degraded honestly",
    outcome.result.frameAnalyses[0].sourceImageUsed === true &&
      outcome.result.frameAnalyses[1].sourceImageUsed === false,
  );
  check(
    "vision fallback warning surfaced for image-less frame",
    outcome.result.warnings.some((warning) => warning.includes("no usable image")),
  );
  check(
    "lint findings attached and normalized",
    outcome.result.continuityFindings?.length === 1 &&
      outcome.result.continuityFindings[0].severity === "high",
  );
  check(
    "high-severity lint escalated into warnings",
    outcome.result.warnings.some((warning) => warning.includes("high-severity")),
  );
  check(
    "runtime telemetry totals aggregated",
    outcome.result.runtime?.totals.calls === 3 &&
      outcome.result.runtime?.totals.totalTokens === 450 &&
      outcome.result.runtime?.totals.costUsd === 0.003 &&
      outcome.result.runtime?.totals.cacheHits === 1,
  );
  check(
    "cached prompt tokens surfaced",
    outcome.result.runtime?.totals.cachedPromptTokens === 60,
  );
  check(
    "model-side warnings merged",
    outcome.result.warnings.includes("model-side warning"),
  );

  /* Revision path routes to the revision tier */
  const revisionOutcome = await runStoryboardPipeline(
    { ...request, revision: { instruction: "tighten pacing" }, previousPlan: outcome.result },
    { chat: mockChat, flags: { vision: false, continuityLint: false } },
  );
  const lastCall = callLog[callLog.length - 1];
  check(
    "revision request routes to revision tier + feature",
    lastCall.tier === "revision" && lastCall.feature === "plan.revision",
  );
  check(
    "vision-off run is honest about grounding",
    revisionOutcome.result.frameAnalyses.every((analysis) => !analysis.sourceImageUsed),
  );
}

/* ------------------------------------------------------------------ */
section("assistant content as parts array");

{
  const text = extractMessageContent({
    choices: [
      {
        message: {
          content: [
            { type: "text", text: '{"a":' },
            { type: "text", text: "1}" },
          ],
        },
      },
    ],
  });
  check("parts-array content joined", text === '{"a":1}');

  let threw = false;
  try {
    extractMessageContent({ choices: [{ message: { content: [] } }] });
  } catch {
    threw = true;
  }
  check("empty parts array still throws", threw);
}

/* ------------------------------------------------------------------ */
section("/v1/responses translation and extraction");

{
  const input = messagesAsResponsesInput([
    { role: "system", content: "sys" },
    { role: "user", content: [{ type: "text", text: "hello" }] },
  ]);
  check(
    "text-only messages translate to input items",
    !!input &&
      input.length === 2 &&
      input[1].content[0].type === "input_text" &&
      input[1].content[0].text === "hello",
  );

  const withImage = messagesAsResponsesInput([
    {
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: "data:image/png;base64,x" } },
      ],
    },
  ]);
  check("image messages disqualify responses transport", withImage === null);

  check(
    "output_text extracted",
    extractResponsesText({ output_text: '```json\n{"p":1}\n```' }) === '{"p":1}',
  );
  check(
    "output[] message walk extracted",
    extractResponsesText({
      output: [
        { type: "reasoning", content: [] },
        { type: "message", content: [{ type: "output_text", text: '{"p":2}' }] },
      ],
    }) === '{"p":2}',
  );

  let threw = false;
  try {
    extractResponsesText({ output: [] });
  } catch {
    threw = true;
  }
  check("empty responses payload throws", threw);

  const responsesUsage = extractBodyTelemetry({
    usage: {
      input_tokens: 300,
      output_tokens: 40,
      input_tokens_details: { cached_tokens: 120 },
    },
  });
  check(
    "responses-style usage parsed",
    responsesUsage.usage?.promptTokens === 300 &&
      responsesUsage.usage?.completionTokens === 40 &&
      responsesUsage.usage?.totalTokens === 340 &&
      responsesUsage.usage?.cachedPromptTokens === 120,
  );
}

/* ------------------------------------------------------------------ */
section("abuse guard: ip parsing, limits, buckets");

{
  check(
    "x-forwarded-for takes the first hop",
    parseClientIp({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" }) === "203.0.113.9",
  );
  check(
    "x-real-ip fallback",
    parseClientIp({ "x-real-ip": "198.51.100.4" }) === "198.51.100.4",
  );
  check("no headers -> unknown", parseClientIp({}) === "unknown");
  check("utc date key shape", /^\d{4}-\d{2}-\d{2}$/.test(utcDateKey(new Date("2026-07-05T23:59:00Z"))));

  const env = (name: string) =>
    ({
      RATE_LIMIT_VIDEO_PER_WINDOW: "4",
      RATE_LIMIT_IP_MULTIPLIER: "2",
      VIDEO_DAILY_CAP: "50",
    })[name];
  const limits = resolveGuardLimits(env);
  check("limits parse with clamps + defaults", limits.enabled && limits.perUser.video === 4 && limits.perUser.plan === 10);

  const now = new Date("2026-07-05T12:00:00Z");
  const videoBuckets = buildRateBuckets("video", "user-123", "203.0.113.9", limits, now);
  check(
    "video buckets: user + ip + global daily",
    videoBuckets.length === 3 &&
      videoBuckets[0].bucket === "video:u:user-123" &&
      videoBuckets[0].max === 4 &&
      videoBuckets[1].bucket === "video:ip:203.0.113.9" &&
      videoBuckets[1].max === 8 &&
      videoBuckets[2].bucket === "video:global:2026-07-05" &&
      videoBuckets[2].max === 50 &&
      videoBuckets[2].windowSeconds === 86_400,
  );

  const anonBuckets = buildRateBuckets("plan", null, "203.0.113.9", limits, now);
  check(
    "plan buckets: ip only when unauthenticated, no global cap",
    anonBuckets.length === 1 && anonBuckets[0].scope === "ip",
  );

  const disabled = resolveGuardLimits((name) => (name === "RATE_LIMIT" ? "disabled" : undefined));
  check("RATE_LIMIT=disabled turns limits off", disabled.enabled === false);
}

/* ------------------------------------------------------------------ */
section("zai video renderer helpers");

{
  check("base64 byte estimate", estimateBase64Bytes("AAAA") === 3);
  check("base64 padding respected", estimateBase64Bytes("AAA=") === 2);

  const url = normalizeZaiImageInput("https://cdn.example.com/frame.png");
  check("http url passes through", url.kind === "url" && url.approxBytes === null);

  const dataUrl = normalizeZaiImageInput("data:image/png;base64,QUJDRA==");
  check(
    "data url stripped to raw base64",
    dataUrl.kind === "base64" && dataUrl.payload === "QUJDRA==" && dataUrl.approxBytes === 4,
  );

  const oversize = normalizeZaiImageInput("A".repeat(7_200_000));
  check(
    "oversize frame detected against 5MB limit",
    oversize.approxBytes !== null && oversize.approxBytes > ZAI_IMAGE_MAX_BYTES,
  );

  const done = mapZaiTaskStatus({
    task_status: "SUCCESS",
    video_result: [{ url: "https://cdn.z.ai/v.mp4", cover_image_url: "https://cdn.z.ai/c.png" }],
  });
  check(
    "SUCCESS with url maps to done",
    done.status === "done" && done.videoUrl === "https://cdn.z.ai/v.mp4",
  );

  const successNoUrl = mapZaiTaskStatus({ task_status: "success", video_result: [] });
  check(
    "success without url is an honest failure (case-insensitive)",
    successNoUrl.status === "failed" && !!successNoUrl.message,
  );

  const failed = mapZaiTaskStatus({ task_status: "FAIL", error: { message: "content policy" } });
  check(
    "FAIL maps to failed with provider message",
    failed.status === "failed" && failed.message === "content policy",
  );

  check("PROCESSING keeps polling", mapZaiTaskStatus({ task_status: "PROCESSING" }).status === "processing");
  check("garbage payload keeps polling", mapZaiTaskStatus("nonsense").status === "processing");

  check(
    "aspect ratio size mapping (documented sizes only)",
    zaiSizeForAspectRatio("16:9") === "1280x720" &&
      zaiSizeForAspectRatio("9:16") === "720x1280" &&
      zaiSizeForAspectRatio("1:1") === "1024x1024" &&
      zaiSizeForAspectRatio("21:9") === null,
  );
}

/* ------------------------------------------------------------------ */
section("retry-after parsing");

{
  check("seconds parsed to ms", parseRetryAfterMs("2") === 2000);
  check("capped at ceiling", parseRetryAfterMs("60") === 8000);
  check("garbage returns null", parseRetryAfterMs("soon") === null);
  check("missing returns null", parseRetryAfterMs(null) === null);
}

/* ------------------------------------------------------------------ */

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
