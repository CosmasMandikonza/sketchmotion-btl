/**
 * Eval scoring — two complementary lenses on plan quality.
 *
 * 1. structuralScore (programmatic, deterministic): does the plan hold
 *    together as data? Every frame analyzed, every frame covered by a scene,
 *    every shot referencing real frames, sane durations, actionable
 *    constraints. 0-100 with named failures.
 *
 * 2. judgeScore (LLM-as-judge through the runtime's "judge" tier, temp 0):
 *    grounding, specificity, continuity, actionability, each 1-5 with a
 *    rationale. Used to compare vision-grounded vs metadata-only planning
 *    and model tiers on the same fixtures.
 */

import type {
  StoryboardFrameInput,
  StoryboardPlanningResult,
} from "../supabase/functions/_shared/storyboard-types.ts";
import {
  parseJsonLoose,
  runtimeChat,
} from "../supabase/functions/_shared/runtime-client.ts";
import type { RuntimeChatFn } from "../supabase/functions/_shared/frame-vision.ts";

export interface StructuralScore {
  score: number; // 0-100
  checks: Array<{ name: string; passed: boolean; detail: string }>;
}

export function structuralScore(
  result: StoryboardPlanningResult,
  frames: StoryboardFrameInput[],
): StructuralScore {
  const frameIds = new Set(frames.map((frame) => frame.id));
  const checks: StructuralScore["checks"] = [];
  const add = (name: string, passed: boolean, detail: string) =>
    checks.push({ name, passed, detail });

  /* 1. One analysis per frame, ids preserved (15) */
  const analysisIds = result.frameAnalyses.map((analysis) => analysis.frameId);
  const analysesComplete =
    result.frameAnalyses.length === frames.length &&
    frames.every((frame, index) => analysisIds[index] === frame.id);
  add(
    "frame_analyses_complete",
    analysesComplete,
    `${result.frameAnalyses.length}/${frames.length} analyses, ids ${
      analysesComplete ? "aligned" : "misaligned"
    }`,
  );

  /* 2. Analyses are substantive (10): summary + composition non-default */
  const substantive = result.frameAnalyses.filter(
    (analysis) =>
      analysis.summary.length >= 20 &&
      !analysis.composition.toLowerCase().startsWith("unspecified"),
  ).length;
  add(
    "frame_analyses_substantive",
    substantive === frames.length,
    `${substantive}/${frames.length} analyses substantive`,
  );

  /* 3. Scene coverage: every frame appears in exactly one scene (15) */
  const coveredFrameIds = new Set<string>();
  let duplicateCoverage = false;
  for (const scene of result.scenes) {
    for (const id of scene.sourceFrameIds) {
      if (coveredFrameIds.has(id)) duplicateCoverage = true;
      coveredFrameIds.add(id);
    }
  }
  const coverageOk =
    !duplicateCoverage && frames.every((frame) => coveredFrameIds.has(frame.id));
  add(
    "scene_frame_coverage",
    coverageOk,
    duplicateCoverage
      ? "a frame appears in multiple scenes"
      : `${[...coveredFrameIds].filter((id) => frameIds.has(id)).length}/${frames.length} frames covered`,
  );

  /* 4. Shots exist and reference only real frames (15) */
  const allShots = result.scenes.flatMap((scene) => scene.shots);
  const shotRefsValid =
    allShots.length > 0 &&
    allShots.every(
      (shot) =>
        shot.sourceFrameIds.length > 0 &&
        shot.sourceFrameIds.every((id) => frameIds.has(id)),
    );
  add(
    "shot_frame_refs_valid",
    shotRefsValid,
    `${allShots.length} shots, refs ${shotRefsValid ? "valid" : "invalid or empty"}`,
  );

  /* 5. Shot durations sane: 0.5-30s each (10) */
  const durationsSane =
    allShots.length > 0 &&
    allShots.every(
      (shot) => shot.estimatedDurationSeconds >= 0.5 && shot.estimatedDurationSeconds <= 30,
    );
  add("shot_durations_sane", durationsSane, "each shot within 0.5-30s");

  /* 6. Continuity constraints actionable: >=2, valid refs, non-generic (15) */
  const constraints = result.continuityConstraints;
  const constraintsActionable =
    constraints.length >= 2 &&
    constraints.every(
      (constraint) =>
        constraint.rule.length >= 15 &&
        constraint.rule.toLowerCase() !== "maintain visual consistency" &&
        constraint.appliesToFrameIds.every((id) => frameIds.has(id)),
    );
  add(
    "continuity_constraints_actionable",
    constraintsActionable,
    `${constraints.length} constraints`,
  );

  /* 7. Render strategy anchored to real frames (10) */
  const strategyOk =
    result.renderStrategy.anchorFrameIds.length > 0 &&
    result.renderStrategy.anchorFrameIds.every((id) => frameIds.has(id)) &&
    result.renderStrategy.batchingPlan.length > 0;
  add("render_strategy_anchored", strategyOk, "anchors + batching plan present");

  /* 8. Summary math consistent with body (10) */
  const totalShots = allShots.length;
  const summaryConsistent =
    result.summary.totalScenes === result.scenes.length &&
    result.summary.totalShots === totalShots;
  add(
    "summary_consistent",
    summaryConsistent,
    `summary says ${result.summary.totalScenes}sc/${result.summary.totalShots}sh, body has ${result.scenes.length}sc/${totalShots}sh`,
  );

  const weights = [15, 10, 15, 15, 10, 15, 10, 10];
  const score = checks.reduce(
    (sum, check, index) => sum + (check.passed ? weights[index] : 0),
    0,
  );

  return { score, checks };
}

export interface JudgeScore {
  grounding: number;
  specificity: number;
  continuity: number;
  actionability: number;
  mean: number;
  rationale: string;
}

export async function judgeScore(
  result: StoryboardPlanningResult,
  frames: StoryboardFrameInput[],
  chat: RuntimeChatFn = runtimeChat,
): Promise<JudgeScore> {
  const planDigest = {
    frameAnalyses: result.frameAnalyses.map((analysis) => ({
      frameId: analysis.frameId,
      grounded: analysis.sourceImageUsed,
      summary: analysis.summary,
      subjects: analysis.subjects,
      composition: analysis.composition,
      continuitySignals: analysis.continuitySignals,
    })),
    scenes: result.scenes.map((scene) => ({
      label: scene.label,
      goal: scene.goal,
      shots: scene.shots.map((shot) => ({
        label: shot.label,
        shotType: shot.shotType,
        camera: shot.camera,
        action: shot.action,
        promptDirectives: shot.promptDirectives,
      })),
    })),
    continuityConstraints: result.continuityConstraints,
    renderStrategy: result.renderStrategy,
  };

  const { content } = await chat(
    {
      messages: [
        {
          role: "system",
          content:
            "You are a strict film-production evaluator scoring storyboard plans. Score harshly and consistently. Return a single JSON object only.",
        },
        {
          role: "user",
          content: `Score this storyboard plan on four dimensions, integers 1-5.

Input frames (metadata the planner received):
${JSON.stringify(
            frames.map((frame) => ({
              id: frame.id,
              title: frame.title,
              description: frame.description,
              motionNotes: frame.motionNotes,
              hasImage: !!frame.imageUrl,
            })),
          )}

Plan produced:
${JSON.stringify(planDigest)}

Dimensions:
- grounding: are analyses/shots tied to concrete frame evidence rather than generic filler? (5 = every claim traceable, 1 = interchangeable boilerplate)
- specificity: could a director shoot from these shot descriptions without guessing? (5 = framing/action/camera all concrete)
- continuity: do constraints protect specific, checkable anchors across the right frames? (5 = concrete and correctly scoped)
- actionability: do prompt directives and render strategy translate directly into generation settings? (5 = directly usable)

Return JSON: {"grounding":0,"specificity":0,"continuity":0,"actionability":0,"rationale":"2-3 sentences"}`,
        },
      ],
      response_format: { type: "json_object" },
      temperature: 0,
      max_tokens: 400,
    },
    { tier: "judge", feature: "eval.judge" },
  );

  const parsed = parseJsonLoose(content);
  const record =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};

  const clamp = (value: unknown): number => {
    const n = Number(value);
    if (!Number.isFinite(n)) return 1;
    return Math.max(1, Math.min(5, Math.round(n)));
  };

  const grounding = clamp(record.grounding);
  const specificity = clamp(record.specificity);
  const continuity = clamp(record.continuity);
  const actionability = clamp(record.actionability);

  return {
    grounding,
    specificity,
    continuity,
    actionability,
    mean: (grounding + specificity + continuity + actionability) / 4,
    rationale: typeof record.rationale === "string" ? record.rationale : "",
  };
}

/* ------------------------------------------------------------------ */
/* Simple paired-bootstrap CI for condition deltas                     */
/* ------------------------------------------------------------------ */

export function bootstrapMeanCI(
  values: number[],
  iterations = 1000,
  alpha = 0.05,
): { mean: number; low: number; high: number } {
  if (values.length === 0) return { mean: 0, low: 0, high: 0 };
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;

  const means: number[] = [];
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    let sum = 0;
    for (let index = 0; index < values.length; index += 1) {
      sum += values[Math.floor(Math.random() * values.length)];
    }
    means.push(sum / values.length);
  }
  means.sort((a, b) => a - b);

  const lowIndex = Math.floor((alpha / 2) * iterations);
  const highIndex = Math.min(iterations - 1, Math.floor((1 - alpha / 2) * iterations));
  return { mean, low: means[lowIndex], high: means[highIndex] };
}
