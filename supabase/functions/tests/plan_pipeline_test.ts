/**
 * Deno tests for the storyboard pipeline with a mocked runtime.
 *
 *   deno test supabase/functions/tests/
 *
 * Verifies stage wiring (vision → synthesis → lint), tier routing, honest
 * grounding flags, telemetry aggregation, and graceful per-frame degradation
 * — without any network access. Mirrors evals/selftest.ts.
 */

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { runStoryboardPipeline } from "../_shared/plan-pipeline.ts";
import type { RuntimeChatFn } from "../_shared/frame-vision.ts";
import type {
  StoryboardPlanningRequest,
} from "../_shared/storyboard-types.ts";

const synthesisPayload = {
  frameAnalyses: [],
  summary: {
    projectTitle: "Mock",
    narrative: "Mock narrative",
    totalScenes: 1,
    totalShots: 2,
    estimatedDurationSeconds: 4,
  },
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
        {
          shotId: "sh1",
          order: 1,
          label: "Shot 1",
          shotType: "wide",
          camera: "push",
          composition: "c",
          action: "a",
          sourceFrameIds: ["f1"],
          estimatedDurationSeconds: 2,
          dialogueOrVO: null,
          continuityNotes: [],
          promptDirectives: [],
        },
        {
          shotId: "sh2",
          order: 2,
          label: "Shot 2",
          shotType: "close-up",
          camera: "hold",
          composition: "c",
          action: "a",
          sourceFrameIds: ["f2"],
          estimatedDurationSeconds: 2,
          dialogueOrVO: null,
          continuityNotes: [],
          promptDirectives: [],
        },
      ],
    },
  ],
  continuityConstraints: [
    {
      id: "c1",
      category: "prop",
      rule: "Satchel stays on right shoulder throughout",
      priority: "high",
      appliesToFrameIds: ["f1", "f2"],
    },
  ],
  renderStrategy: {
    narrativeMode: "hybrid",
    recommendedAspectRatio: "16:9",
    anchorFrameIds: ["f1"],
    consistencyApproach: "x",
    motionStyle: "y",
    transitionStrategy: "z",
    batchingPlan: ["one"],
    revisionHooks: ["h"],
  },
  revisionContext: { canRevise: true, suggestedNextInputs: ["a"] },
  warnings: ["model-side warning"],
};

function buildMockChat(callLog: Array<{ tier: string; feature: string; hasImage: boolean }>): RuntimeChatFn {
  return async (request, options) => {
    const userContent = request.messages[request.messages.length - 1]?.content;
    const hasImage =
      Array.isArray(userContent) &&
      userContent.some((part) => part.type === "image_url");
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
          {
            id: "l1",
            severity: "high",
            category: "prop",
            frameIds: ["f1", "f2"],
            issue: "Satchel shoulder swaps",
            suggestion: "Pin to right shoulder",
          },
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
        usage: {
          promptTokens: 100,
          completionTokens: 50,
          totalTokens: 150,
          cachedPromptTokens: options.tier === "planning" ? 60 : null,
        },
        costUsd: 0.001,
        savingsUsd: null,
        cacheStatus: options.tier === "planning" ? "hit" : "miss",
        requestId: `req-${options.tier}`,
        costSource: "header",
        rawTelemetryHeaders: {},
      },
    };
  };
}

const baseRequest: StoryboardPlanningRequest = {
  projectTitle: "Mock chase",
  provider: "btl",
  frames: [
    {
      id: "f1",
      order: 0,
      title: "Pickup",
      imageUrl: "data:image/png;base64,AAA",
      durationMs: 2000,
      motionNotes: null,
      description: "pickup",
      dialogue: null,
    },
    {
      id: "f2",
      order: 1,
      title: "Sprint",
      imageUrl: null,
      durationMs: 2000,
      motionNotes: null,
      description: "sprint",
      dialogue: null,
    },
  ],
  revision: null,
  previousPlan: null,
};

Deno.test("pipeline runs vision → planning → continuity with honest grounding", async () => {
  const callLog: Array<{ tier: string; feature: string; hasImage: boolean }> = [];
  const outcome = await runStoryboardPipeline(baseRequest, {
    chat: buildMockChat(callLog),
    flags: { vision: true, continuityLint: true },
    now: () => "2026-07-03T00:00:00.000Z",
  });

  assertEquals(callLog.map((entry) => entry.tier).join(","), "vision,planning,continuity");
  assert(callLog[0].hasImage, "vision call should carry the frame image");
  assertEquals(outcome.result.provider, "btl");
  assertEquals(outcome.result.models.vision, "vision-model");
  assertEquals(outcome.result.models.planning, "planning-model");
  assertEquals(outcome.result.models.continuity, "continuity-model");
  assertEquals(outcome.result.frameAnalyses[0].sourceImageUsed, true);
  assertEquals(outcome.result.frameAnalyses[1].sourceImageUsed, false);
  assert(
    outcome.result.warnings.some((warning) => warning.includes("no usable image")),
    "image-less frame degradation should surface as a warning",
  );
});

Deno.test("pipeline attaches lint findings and aggregates runtime telemetry", async () => {
  const callLog: Array<{ tier: string; feature: string; hasImage: boolean }> = [];
  const outcome = await runStoryboardPipeline(baseRequest, {
    chat: buildMockChat(callLog),
    flags: { vision: true, continuityLint: true },
  });

  assertEquals(outcome.result.continuityFindings?.length, 1);
  assertEquals(outcome.result.continuityFindings?.[0].severity, "high");
  assert(
    outcome.result.warnings.some((warning) => warning.includes("high-severity")),
    "high-severity findings should escalate into warnings",
  );

  const totals = outcome.result.runtime?.totals;
  assertEquals(totals?.calls, 3);
  assertEquals(totals?.totalTokens, 450);
  assertEquals(totals?.costUsd, 0.003);
  assertEquals(totals?.cacheHits, 1);
  assertEquals(totals?.cachedPromptTokens, 60);
});

Deno.test("revision requests route to the revision tier and stay honest without vision", async () => {
  const callLog: Array<{ tier: string; feature: string; hasImage: boolean }> = [];
  const chat = buildMockChat(callLog);

  const baseline = await runStoryboardPipeline(baseRequest, {
    chat,
    flags: { vision: true, continuityLint: false },
  });

  const revision = await runStoryboardPipeline(
    {
      ...baseRequest,
      revision: { instruction: "tighten pacing" },
      previousPlan: baseline.result,
    },
    { chat, flags: { vision: false, continuityLint: false } },
  );

  const lastCall = callLog[callLog.length - 1];
  assertEquals(lastCall.tier, "revision");
  assertEquals(lastCall.feature, "plan.revision");
  assert(
    revision.result.frameAnalyses.every((analysis) => !analysis.sourceImageUsed),
    "vision-off run must not claim grounding",
  );
});
