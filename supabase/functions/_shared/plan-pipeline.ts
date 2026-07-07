/**
 * Storyboard planning pipeline — pure orchestration, no HTTP, no Deno APIs.
 *
 * Three stages, three runtime tiers, one gateway:
 *   1. plan.vision     — cheap vision model inspects each sketch (frame-vision.ts)
 *   2. plan.synthesis  — frontier/reasoning model synthesizes the plan
 *      (plan.revision when a revision instruction is present)
 *   3. plan.lint       — cheap model cross-examines the sequence (continuity-lint.ts)
 *
 * The same function runs inside the Supabase edge handler, the eval harness
 * (evals/run-evals.ts), and the unit tests — which is what makes the plan
 * quality and cost claims in the submission reproducible.
 */

import type {
  StoryboardContinuityConstraint,
  StoryboardDirectorControls,
  StoryboardFrameAnalysis,
  StoryboardFrameInput,
  StoryboardPlanningEndpoints,
  StoryboardPlanningModels,
  StoryboardPlanningRequest,
  StoryboardPlanningResult,
  StoryboardRenderStrategy,
  StoryboardRuntimeCall,
  StoryboardRuntimeTelemetry,
  StoryboardScenePlan,
  StoryboardShotPlan,
} from "./storyboard-types.ts";
import {
  parseJsonLoose,
  runtimeChat,
  summarizeRuntimeCalls,
  type RuntimeCallMeta,
} from "./runtime-client.ts";
import { analyzeFramesWithVision, type RuntimeChatFn } from "./frame-vision.ts";
import { lintContinuity } from "./continuity-lint.ts";

export const MAX_FRAME_INPUTS = 12;

/* ------------------------------------------------------------------ */
/* Small helpers (kept identical in behavior to the legacy function)   */
/* ------------------------------------------------------------------ */

export function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.trim() : fallback;
}

export function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => asString(item)).filter(Boolean);
}

export function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

/* ------------------------------------------------------------------ */
/* Prompt building                                                     */
/* ------------------------------------------------------------------ */

export function buildDirectorControlsBlock(
  controls: StoryboardDirectorControls | null | undefined,
): string {
  if (!controls) return "Director controls: none provided.";

  const lines = [
    controls.mood ? `- Mood: ${controls.mood}` : null,
    controls.pacing ? `- Pacing: ${controls.pacing}` : null,
    controls.camera ? `- Camera: ${controls.camera}` : null,
    controls.lens ? `- Lens: ${controls.lens}` : null,
    controls.lighting ? `- Lighting: ${controls.lighting}` : null,
    controls.colorGrade ? `- Color grade: ${controls.colorGrade}` : null,
    typeof controls.motionIntensity === "number"
      ? `- Motion intensity: ${controls.motionIntensity}%`
      : null,
    typeof controls.continuityStrictness === "number"
      ? `- Continuity strictness: ${controls.continuityStrictness}%`
      : null,
    controls.avoidList && controls.avoidList.length > 0
      ? `- Avoid list: ${controls.avoidList.join(", ")}`
      : null,
  ].filter(Boolean);

  if (lines.length === 0) return "Director controls: none provided.";
  return `Director controls:\n${(lines as string[]).join("\n")}`;
}

export function buildSelectionContextBlock(
  request: StoryboardPlanningRequest,
  frames: StoryboardFrameInput[],
): string {
  const frameIds = new Set(frames.map((frame) => frame.id));
  const selectedFrameIds = asStringArray(request.selectedFrameIds).filter((id) =>
    frameIds.has(id),
  );

  if (selectedFrameIds.length === 0) {
    return `Selection context:
- No explicit selection override was provided.
- Plan the full ordered sequence of ${frames.length} frame(s) included in this request.`;
  }

  return `Selection context:
- Selected frame IDs: ${selectedFrameIds.join(", ")}
- Only plan the ordered frame subset included in this request.
- Preserve those frame IDs exactly in analyses, continuity rules, and shot references.`;
}

function buildFrameEvidenceBlock(
  frames: StoryboardFrameInput[],
  analyses: StoryboardFrameAnalysis[],
): string {
  return frames
    .map((frame, index) => {
      const analysis = analyses[index];
      const metadata = {
        position: index + 1,
        frameId: frame.id,
        order: frame.order,
        title: frame.title || `Frame ${index + 1}`,
        duration_ms: frame.durationMs ?? 2000,
        motion_notes: frame.motionNotes || "none",
        author_description: frame.description || "none",
        dialogue: frame.dialogue || "none",
      };
      const grounded = analysis
        ? {
            grounded_in_image: analysis.sourceImageUsed,
            summary: analysis.summary,
            subjects: analysis.subjects,
            setting: analysis.setting,
            action: analysis.action,
            cameraIntent: analysis.cameraIntent,
            composition: analysis.composition,
            continuitySignals: analysis.continuitySignals,
            ambiguityNotes: analysis.ambiguityNotes,
          }
        : { grounded_in_image: false };

      return `Frame ${index + 1} metadata: ${JSON.stringify(metadata)}
Frame ${index + 1} visual analysis: ${JSON.stringify(grounded)}`;
    })
    .join("\n");
}

const RESULT_SCHEMA_BLOCK = `Return JSON with exactly this top-level shape:
{
  "frameAnalyses": [
    {
      "frameId": "frame-id",
      "order": 1,
      "title": "string or null",
      "summary": "string",
      "subjects": ["string"],
      "setting": "string",
      "action": "string",
      "cameraIntent": "string",
      "composition": "string",
      "continuitySignals": ["string"],
      "ambiguityNotes": ["string"],
      "sourceImageUsed": true
    }
  ],
  "summary": {
    "projectTitle": "string or null",
    "narrative": "string",
    "totalScenes": 0,
    "totalShots": 0,
    "estimatedDurationSeconds": 0
  },
  "scenes": [
    {
      "sceneId": "stable-scene-id",
      "order": 1,
      "label": "string",
      "summary": "string",
      "goal": "string",
      "emotionalBeat": "string",
      "sourceFrameIds": ["frame-id"],
      "shots": [
        {
          "shotId": "stable-shot-id",
          "order": 1,
          "label": "string",
          "shotType": "wide | medium | close-up | insert | over-the-shoulder | other",
          "camera": "string",
          "composition": "string",
          "action": "string",
          "sourceFrameIds": ["frame-id"],
          "estimatedDurationSeconds": 0,
          "dialogueOrVO": "string or null",
          "continuityNotes": ["string"],
          "promptDirectives": ["string"]
        }
      ]
    }
  ],
  "continuityConstraints": [
    {
      "id": "constraint-id",
      "category": "character | environment | prop | lighting | camera | timing | style",
      "rule": "string",
      "priority": "high | medium | low",
      "appliesToFrameIds": ["frame-id"]
    }
  ],
  "renderStrategy": {
    "narrativeMode": "single-pass-video | shot-per-shot | hybrid",
    "recommendedAspectRatio": "string",
    "anchorFrameIds": ["frame-id"],
    "consistencyApproach": "string",
    "motionStyle": "string",
    "transitionStrategy": "string",
    "batchingPlan": ["string"],
    "revisionHooks": ["string"]
  },
  "revisionContext": {
    "canRevise": true,
    "suggestedNextInputs": ["string"]
  },
  "warnings": ["string"]
}`;

export function buildSynthesisInstruction(
  request: StoryboardPlanningRequest,
  frames: StoryboardFrameInput[],
  visionAnalyses: StoryboardFrameAnalysis[],
  groundedFrameCount: number,
  localWarnings: string[],
): string {
  const directorControlsBlock = buildDirectorControlsBlock(request.directorControls);
  const selectionContextBlock = buildSelectionContextBlock(request, frames);

  const revisionBlock = request.revision
    ? `Revision request:
- Instruction: ${request.revision.instruction}
- Focus areas: ${
        request.revision.focus && request.revision.focus.length > 0
          ? request.revision.focus.join(", ")
          : "global update"
      }`
    : "Revision request: none. Produce the first baseline plan.";

  // The client sends previousPlan back verbatim; guard against partial or
  // malformed objects rather than trusting the wire shape.
  const previousSummary = isObject(request.previousPlan?.summary)
    ? (request.previousPlan!.summary as Record<string, unknown>)
    : null;
  const previousPlanBlock = previousSummary
    ? `Previous plan summary:
- Scenes: ${asNumber(previousSummary.totalScenes, 0)}
- Shots: ${asNumber(previousSummary.totalShots, 0)}
- Narrative: ${asString(previousSummary.narrative, "(not provided)")}
Keep stable scene and shot IDs where possible for unaffected parts of the plan.`
    : "Previous plan summary: none.";

  const groundingBlock =
    groundedFrameCount > 0
      ? `Visual grounding:
- ${groundedFrameCount} of ${frames.length} frame(s) include a "visual analysis" produced by a vision model that inspected the actual sketch.
- Treat grounded visual analyses (grounded_in_image=true) as ground truth about what is DRAWN. Metadata expresses author INTENT. When they conflict, honor the drawing and surface the conflict in ambiguityNotes or warnings.
- Reuse the concrete continuitySignals from grounded analyses in your continuity constraints and shot prompt directives.
- Copy each frame's visual analysis into your frameAnalyses output (refined for clarity, never contradicted) and set "sourceImageUsed" to true for grounded frames, false otherwise.`
      : `Visual grounding:
- No frame images were available for this run. Plan from ordered metadata only.
- Set "sourceImageUsed" to false for every frame and do not claim to have seen image details.`;

  return `You are the storyboard plan-synthesis stage for SketchMotion. Return a JSON object only.

Goals:
1. Understand the ordered storyboard narrative across all frames using the per-frame visual analyses and metadata below.
2. Produce final frame analyses that stay faithful to the grounded visual evidence.
3. Group frames into scenes when appropriate.
4. Produce a production-ready shot plan for each scene.
5. Synthesize explicit continuity constraints that downstream image/video generation must preserve — anchored to the concrete continuitySignals where available.
6. Recommend a render strategy for downstream generation and revisions.
7. Be revision-ready: the output must make later change requests easy to apply.

Project context:
- Project title: ${request.projectTitle || "Untitled storyboard"}
- Aspect ratio: ${request.aspectRatio || "16:9"}
- Creative brief: ${request.creativeBrief || "Not provided"}
- Board id: ${request.boardId || "Not provided"}

${directorControlsBlock}

${selectionContextBlock}

${revisionBlock}

${previousPlanBlock}

${groundingBlock}

Frame evidence in order:
${buildFrameEvidenceBlock(frames, visionAnalyses)}

Local warnings from the request pipeline:
${
    localWarnings.length > 0
      ? localWarnings.map((warning) => `- ${warning}`).join("\n")
      : "- none"
  }

${RESULT_SCHEMA_BLOCK}

Planning rules:
- Return one frameAnalyses item per input frame in the same order, preserving frameId and order exactly.
- Base scenes, shots, and constraints on the frame evidence above; do not invent subjects or settings absent from grounded analyses.
- Treat the director controls as high-priority direction for emotional tone, shot language, motion style, continuity strictness, and negative constraints.
- If multiple consecutive frames belong to one scene, group them.
- Keep scenes and shots concise, but specific enough for downstream rendering.
- Continuity constraints must be explicit, checkable, and reference the frames they protect.
- Reflect the avoid list in continuity constraints, prompt directives, and render strategy when relevant.
- Render strategy should state whether to render one full sequence, shot-by-shot, or hybrid, and why.
- Revision hooks should make future partial updates easy.
- If evidence leaves a frame ambiguous, call that out in ambiguityNotes or warnings instead of inventing detail.
- Never wrap the JSON in markdown.`;
}

/* ------------------------------------------------------------------ */
/* Normalizers (behavior preserved from the legacy function)           */
/* ------------------------------------------------------------------ */

export function normalizeFrameAnalysis(
  raw: unknown,
  frame: StoryboardFrameInput,
  index: number,
  visionAnalysis: StoryboardFrameAnalysis | undefined,
): StoryboardFrameAnalysis {
  const analysis = isObject(raw) ? raw : {};
  const grounded = visionAnalysis?.sourceImageUsed === true;

  return {
    frameId: asString(analysis.frameId, frame.id),
    order: asNumber(analysis.order, frame.order ?? index),
    title: asString(analysis.title, frame.title || "") || null,
    summary: asString(
      analysis.summary,
      visionAnalysis?.summary || frame.description || frame.title || `Storyboard frame ${index + 1}`,
    ),
    subjects:
      asStringArray(analysis.subjects).length > 0
        ? asStringArray(analysis.subjects)
        : visionAnalysis?.subjects ?? [],
    setting: asString(analysis.setting, visionAnalysis?.setting || "Unspecified setting"),
    action: asString(
      analysis.action,
      visionAnalysis?.action || frame.motionNotes || frame.description || "Unspecified action",
    ),
    cameraIntent: asString(
      analysis.cameraIntent,
      visionAnalysis?.cameraIntent || frame.motionNotes || "Unspecified camera intent",
    ),
    composition: asString(
      analysis.composition,
      visionAnalysis?.composition || frame.description || "Unspecified composition",
    ),
    continuitySignals:
      asStringArray(analysis.continuitySignals).length > 0
        ? asStringArray(analysis.continuitySignals)
        : visionAnalysis?.continuitySignals ?? [],
    ambiguityNotes:
      asStringArray(analysis.ambiguityNotes).length > 0
        ? asStringArray(analysis.ambiguityNotes)
        : visionAnalysis?.ambiguityNotes ?? [],
    sourceImageUsed: grounded,
  };
}

export function normalizeFrameAnalyses(
  parsed: unknown,
  frames: StoryboardFrameInput[],
  visionAnalyses: StoryboardFrameAnalysis[],
  localWarnings: string[],
): { frameAnalyses: StoryboardFrameAnalysis[]; warnings: string[] } {
  const data = isObject(parsed) ? parsed : {};
  const rawAnalyses = Array.isArray(data.frameAnalyses) ? data.frameAnalyses : [];
  const rawWarnings = asStringArray(data.warnings);

  if (rawAnalyses.length === 0) {
    localWarnings.push(
      "The synthesis stage returned no structured frame analyses; vision-stage analyses were used directly.",
    );
  }

  const frameAnalyses = frames.map((frame, index) =>
    rawAnalyses.length === 0 && visionAnalyses[index]
      ? visionAnalyses[index]
      : normalizeFrameAnalysis(rawAnalyses[index], frame, index, visionAnalyses[index]),
  );

  return { frameAnalyses, warnings: uniqueStrings(rawWarnings) };
}

export function normalizeShot(
  raw: unknown,
  shotIndex: number,
  fallbackFrameIds: string[],
): StoryboardShotPlan {
  const shot = isObject(raw) ? raw : {};
  const sourceFrameIds = asStringArray(shot.sourceFrameIds);

  return {
    shotId: asString(shot.shotId, `shot-${shotIndex + 1}`),
    order: asNumber(shot.order, shotIndex + 1),
    label: asString(shot.label, `Shot ${shotIndex + 1}`),
    shotType: asString(shot.shotType, "other"),
    camera: asString(shot.camera, "Unspecified camera movement"),
    composition: asString(shot.composition, "Unspecified composition"),
    action: asString(shot.action, "Unspecified action"),
    sourceFrameIds: sourceFrameIds.length > 0 ? sourceFrameIds : fallbackFrameIds,
    estimatedDurationSeconds: Math.max(asNumber(shot.estimatedDurationSeconds, 2), 0.5),
    dialogueOrVO: asString(shot.dialogueOrVO) || null,
    continuityNotes: asStringArray(shot.continuityNotes),
    promptDirectives: asStringArray(shot.promptDirectives),
  };
}

export function normalizeScene(raw: unknown, sceneIndex: number): StoryboardScenePlan {
  const scene = isObject(raw) ? raw : {};
  const sourceFrameIds = asStringArray(scene.sourceFrameIds);
  const rawShots = Array.isArray(scene.shots) ? scene.shots : [];

  return {
    sceneId: asString(scene.sceneId, `scene-${sceneIndex + 1}`),
    order: asNumber(scene.order, sceneIndex + 1),
    label: asString(scene.label, `Scene ${sceneIndex + 1}`),
    summary: asString(scene.summary, "No scene summary provided"),
    goal: asString(scene.goal, "No scene goal provided"),
    emotionalBeat: asString(scene.emotionalBeat, "Neutral"),
    sourceFrameIds,
    shots: rawShots.map((shot, shotIndex) => normalizeShot(shot, shotIndex, sourceFrameIds)),
  };
}

export function normalizeContinuityConstraint(
  raw: unknown,
  constraintIndex: number,
): StoryboardContinuityConstraint {
  const constraint = isObject(raw) ? raw : {};
  const allowedCategories = new Set([
    "character",
    "environment",
    "prop",
    "lighting",
    "camera",
    "timing",
    "style",
  ]);
  const allowedPriorities = new Set(["high", "medium", "low"]);
  const category = asString(constraint.category, "style");
  const priority = asString(constraint.priority, "medium");

  return {
    id: asString(constraint.id, `constraint-${constraintIndex + 1}`),
    category: (allowedCategories.has(category)
      ? category
      : "style") as StoryboardContinuityConstraint["category"],
    rule: asString(constraint.rule, "Maintain visual consistency"),
    priority: (allowedPriorities.has(priority)
      ? priority
      : "medium") as StoryboardContinuityConstraint["priority"],
    appliesToFrameIds: asStringArray(constraint.appliesToFrameIds),
  };
}

export function normalizeRenderStrategy(raw: unknown): StoryboardRenderStrategy {
  const strategy = isObject(raw) ? raw : {};
  const allowedModes = new Set(["single-pass-video", "shot-per-shot", "hybrid"]);
  const narrativeMode = asString(strategy.narrativeMode, "hybrid");

  return {
    narrativeMode: (allowedModes.has(narrativeMode)
      ? narrativeMode
      : "hybrid") as StoryboardRenderStrategy["narrativeMode"],
    recommendedAspectRatio: asString(strategy.recommendedAspectRatio, "16:9"),
    anchorFrameIds: asStringArray(strategy.anchorFrameIds),
    consistencyApproach: asString(
      strategy.consistencyApproach,
      "Use the clearest anchor frames as references and preserve character, lighting, and prop identity across revisions.",
    ),
    motionStyle: asString(
      strategy.motionStyle,
      "Favor smooth, cinematic motion that follows the storyboard pacing.",
    ),
    transitionStrategy: asString(
      strategy.transitionStrategy,
      "Match transitions to scene changes and use continuity-preserving cuts within scenes.",
    ),
    batchingPlan: asStringArray(strategy.batchingPlan),
    revisionHooks: asStringArray(strategy.revisionHooks),
  };
}

/* ------------------------------------------------------------------ */
/* Telemetry conversion                                                */
/* ------------------------------------------------------------------ */

export function toRuntimeCall(meta: RuntimeCallMeta): StoryboardRuntimeCall {
  return {
    feature: meta.feature,
    tier: meta.tier,
    requestedModel: meta.requestedModel,
    servedModel: meta.servedModel,
    transport: meta.transport,
    latencyMs: meta.latencyMs,
    attempts: meta.attempts,
    fallbackUsed: meta.fallbackUsed,
    promptTokens: meta.usage?.promptTokens ?? 0,
    completionTokens: meta.usage?.completionTokens ?? 0,
    totalTokens: meta.usage?.totalTokens ?? 0,
    cachedPromptTokens: meta.usage?.cachedPromptTokens ?? null,
    costUsd: meta.costUsd,
    savingsUsd: meta.savingsUsd,
    cacheStatus: meta.cacheStatus,
    requestId: meta.requestId,
  };
}

export function buildRuntimeTelemetry(
  endpoint: string,
  calls: RuntimeCallMeta[],
): StoryboardRuntimeTelemetry {
  const totals = summarizeRuntimeCalls(calls);
  return {
    endpoint,
    calls: calls.map(toRuntimeCall),
    totals: {
      calls: totals.calls,
      promptTokens: totals.promptTokens,
      completionTokens: totals.completionTokens,
      totalTokens: totals.totalTokens,
      cachedPromptTokens: totals.cachedPromptTokens,
      costUsd: totals.costUsd,
      savingsUsd: totals.savingsUsd,
      cacheHits: totals.cacheHits,
      latencyMs: totals.latencyMs,
      fallbacksUsed: totals.fallbacksUsed,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Pipeline                                                            */
/* ------------------------------------------------------------------ */

export interface PipelineFlags {
  vision: boolean;
  continuityLint: boolean;
}

export interface PipelineDeps {
  chat?: RuntimeChatFn;
  flags?: Partial<PipelineFlags>;
  endpoint?: string;
  now?: () => string;
}

export interface PipelineOutcome {
  result: StoryboardPlanningResult;
  calls: RuntimeCallMeta[];
}

export async function runStoryboardPipeline(
  request: StoryboardPlanningRequest,
  deps: PipelineDeps = {},
): Promise<PipelineOutcome> {
  const chat = deps.chat ?? runtimeChat;
  const flags: PipelineFlags = {
    vision: deps.flags?.vision ?? true,
    continuityLint: deps.flags?.continuityLint ?? true,
  };
  const now = deps.now ?? (() => new Date().toISOString());

  const orderedFrames = [...request.frames].sort((a, b) => a.order - b.order);
  const localWarnings: string[] = [];
  const allCalls: RuntimeCallMeta[] = [];

  if (orderedFrames.length > MAX_FRAME_INPUTS) {
    localWarnings.push(
      `Received ${orderedFrames.length} frames; only the first ${MAX_FRAME_INPUTS} ordered frames were sent through the live planning pipeline.`,
    );
  }
  const frames = orderedFrames.slice(0, MAX_FRAME_INPUTS);

  /* Stage 1 — vision grounding */
  const framesWithImages = frames.filter((frame) => !!frame.imageUrl?.trim()).length;
  let visionAnalyses: StoryboardFrameAnalysis[];
  let groundedFrameCount = 0;

  if (flags.vision && framesWithImages > 0) {
    const vision = await analyzeFramesWithVision(frames, { chat });
    visionAnalyses = vision.analyses;
    groundedFrameCount = vision.groundedFrameCount;
    allCalls.push(...vision.calls);
    localWarnings.push(...vision.warnings);
    if (groundedFrameCount > 0) {
      localWarnings.push(
        `Vision grounding: ${groundedFrameCount}/${frames.length} frame sketch(es) were inspected through the runtime's vision tier.`,
      );
    }
  } else {
    visionAnalyses = frames.map((frame, index) => ({
      frameId: frame.id,
      order: frame.order ?? index,
      title: frame.title || null,
      summary: frame.description || frame.title || `Storyboard frame ${index + 1}`,
      subjects: [],
      setting: "Unspecified setting",
      action: frame.motionNotes || frame.description || "Unspecified action",
      cameraIntent: frame.motionNotes || "Unspecified camera intent",
      composition: frame.description || "Unspecified composition",
      continuitySignals: [],
      ambiguityNotes: [],
      sourceImageUsed: false,
    }));
    localWarnings.push(
      flags.vision
        ? "No frame images were provided; the plan is metadata-grounded only."
        : "Vision grounding is disabled (PLAN_VISION=disabled); the plan is metadata-grounded only.",
    );
  }

  /* Stage 2 — synthesis (or revision reasoning) */
  const isRevision = !!request.revision;
  const attachCalls = (error: unknown): never => {
    // Calls that already succeeded (vision, and synthesis if it got that
    // far) cost real money — expose them on the error so the handler can
    // ledger them even though the plan failed.
    if (error && typeof error === "object") {
      (error as { runtimeCalls?: RuntimeCallMeta[] }).runtimeCalls = allCalls;
    }
    throw error;
  };

  let synthesis: Awaited<ReturnType<typeof chat>>;
  try {
    synthesis = await chat(
    {
      messages: [
        {
          role: "system",
          content:
            "You are a structured storyboard planning and revision reasoning model. Return JSON only, ground every claim in the provided frame evidence, and preserve revision stability for scene and shot IDs when prior plans are provided.",
        },
        {
          role: "user",
          content: buildSynthesisInstruction(
            request,
            frames,
            visionAnalyses,
            groundedFrameCount,
            localWarnings,
          ),
        },
      ],
      response_format: { type: "json_object" },
      temperature: 0.3,
    },
    {
      tier: isRevision ? "revision" : "planning",
      feature: isRevision ? "plan.revision" : "plan.synthesis",
    },
    );
  } catch (error) {
    attachCalls(error);
    throw error; // unreachable; attachCalls always throws
  }
  allCalls.push(synthesis.meta);

  const parsed = parseJsonLoose(synthesis.content);
  if (!parsed) {
    attachCalls(new Error("The synthesis stage did not return parseable JSON."));
  }
  const data = isObject(parsed) ? parsed : {};

  const normalizedAnalyses = normalizeFrameAnalyses(
    parsed,
    frames,
    visionAnalyses,
    localWarnings,
  );

  /* Normalize plan body */
  let scenes = (Array.isArray(data.scenes) ? data.scenes : []).map(normalizeScene);
  const warnings = [
    ...localWarnings,
    ...normalizedAnalyses.warnings,
    ...asStringArray(data.warnings),
  ];

  if (scenes.length === 0) {
    scenes = [
      {
        sceneId: "scene-1",
        order: 1,
        label: "Scene 1",
        summary:
          "Fallback scene generated because the planning model did not return structured scenes.",
        goal: "Preserve the storyboard order for downstream revision and rendering.",
        emotionalBeat: "Unspecified",
        sourceFrameIds: frames.map((frame) => frame.id),
        shots: normalizedAnalyses.frameAnalyses.map((analysis, index) => ({
          shotId: `shot-${index + 1}`,
          order: index + 1,
          label: analysis.title || `Shot ${index + 1}`,
          shotType: "other",
          camera: analysis.cameraIntent,
          composition: analysis.composition,
          action: analysis.action,
          sourceFrameIds: [analysis.frameId],
          estimatedDurationSeconds: Math.max((frames[index]?.durationMs || 2000) / 1000, 0.5),
          dialogueOrVO: frames[index]?.dialogue || null,
          continuityNotes: analysis.continuitySignals,
          promptDirectives: [],
        })),
      },
    ];
    warnings.push(
      "The planning model returned no structured scenes, so a fallback plan was synthesized from the ordered frame analyses.",
    );
  }

  const continuityConstraints = (
    Array.isArray(data.continuityConstraints) ? data.continuityConstraints : []
  ).map(normalizeContinuityConstraint);

  /* Stage 3 — continuity lint */
  let continuityFindings = undefined as StoryboardPlanningResult["continuityFindings"];
  if (flags.continuityLint) {
    const lint = await lintContinuity(normalizedAnalyses.frameAnalyses, continuityConstraints, {
      chat,
    });
    allCalls.push(...lint.calls);
    warnings.push(...lint.warnings);
    continuityFindings = lint.findings;

    const highFindings = lint.findings.filter((finding) => finding.severity === "high").length;
    if (highFindings > 0) {
      warnings.push(
        `Continuity lint flagged ${highFindings} high-severity issue(s) across the sequence — review the continuity findings panel.`,
      );
    }
  }

  /* Assemble result */
  const totalShots = scenes.reduce((sum, scene) => sum + scene.shots.length, 0);
  const estimatedDurationSeconds = scenes.reduce(
    (sum, scene) =>
      sum + scene.shots.reduce((sceneSum, shot) => sceneSum + shot.estimatedDurationSeconds, 0),
    0,
  );

  const modelFor = (features: string[], fallbackModel: string): string => {
    const call = allCalls.find((item) => features.includes(item.feature));
    return call?.servedModel ?? fallbackModel;
  };
  const synthesisModel = synthesis.meta.servedModel;
  const endpoint = deps.endpoint ?? synthesis.meta.endpoint;

  const models: StoryboardPlanningModels = {
    vision: modelFor(["plan.vision"], synthesisModel),
    planning: synthesisModel,
    continuity: modelFor(["plan.lint"], synthesisModel),
    renderStrategy: synthesisModel,
    revisionReasoning: isRevision ? synthesisModel : modelFor(["plan.revision"], synthesisModel),
  };
  const endpoints: StoryboardPlanningEndpoints = {
    vision: endpoint,
    planning: endpoint,
    continuity: endpoint,
    renderStrategy: endpoint,
    revisionReasoning: endpoint,
  };

  const summary = isObject(data.summary) ? data.summary : {};
  const revisionContext = isObject(data.revisionContext) ? data.revisionContext : {};

  const result: StoryboardPlanningResult = {
    provider: "btl",
    model: models.planning,
    models,
    endpoints,
    generatedAt: now(),
    requestId: synthesis.meta.requestId ?? undefined,
    frameAnalyses: normalizedAnalyses.frameAnalyses,
    summary: {
      projectTitle: asString(summary.projectTitle, request.projectTitle || "") || null,
      narrative: asString(summary.narrative, "Structured storyboard analysis completed."),
      totalScenes: asNumber(summary.totalScenes, scenes.length),
      totalShots: asNumber(summary.totalShots, totalShots),
      estimatedDurationSeconds: asNumber(
        summary.estimatedDurationSeconds,
        estimatedDurationSeconds,
      ),
    },
    scenes,
    continuityConstraints,
    renderStrategy: normalizeRenderStrategy(data.renderStrategy),
    revisionContext: {
      canRevise: true,
      suggestedNextInputs:
        asStringArray(revisionContext.suggestedNextInputs).length > 0
          ? asStringArray(revisionContext.suggestedNextInputs)
          : [
              "Ask for a pacing revision if shot durations feel off.",
              "Specify which scene or shot IDs should change next.",
              "Call out any character, lighting, or prop continuity issues to preserve.",
            ],
    },
    warnings: uniqueStrings(warnings),
    continuityFindings,
    runtime: buildRuntimeTelemetry(endpoint, allCalls),
  };

  return { result, calls: allCalls };
}
