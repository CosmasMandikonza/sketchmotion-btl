/**
 * Continuity lint stage — a cheap runtime pass that cross-examines the plan.
 *
 * After synthesis, this stage feeds the grounded frame analyses plus the
 * plan's own continuity constraints to a low-cost model and asks it to flag
 * concrete continuity breaks across the ordered sequence: vanished props,
 * flipped screen direction, lighting-side jumps, wardrobe drift, camera-axis
 * violations. Findings are advisory (never fail the plan) and are rendered
 * in the product as warning chips.
 */

import type {
  StoryboardContinuityConstraint,
  StoryboardContinuityFinding,
  StoryboardFrameAnalysis,
} from "./storyboard-types.ts";
import {
  parseJsonLoose,
  runtimeChat,
  type RuntimeCallMeta,
} from "./runtime-client.ts";
import type { RuntimeChatFn } from "./frame-vision.ts";

const LINT_SYSTEM_PROMPT = `You are the continuity lint stage of a storyboard pipeline.
You receive ordered frame analyses (grounded in the actual sketches where available) plus the plan's continuity constraints.
Your ONLY job is to flag likely continuity breaks between frames. Do not restate the plan, do not praise it, do not invent detail beyond the provided analyses.
Return a single JSON object only.`;

const ALLOWED_SEVERITIES = new Set(["high", "medium", "low"]);
const ALLOWED_CATEGORIES = new Set([
  "character",
  "environment",
  "prop",
  "lighting",
  "camera",
  "timing",
  "style",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => asString(item)).filter(Boolean);
}

export function normalizeContinuityFindings(
  raw: unknown,
  knownFrameIds: Set<string>,
): StoryboardContinuityFinding[] {
  const data = isRecord(raw) ? raw : {};
  const rawFindings = Array.isArray(data.findings) ? data.findings : [];

  return rawFindings
    .map((item, index): StoryboardContinuityFinding | null => {
      if (!isRecord(item)) return null;

      const issue = asString(item.issue);
      if (!issue) return null;

      const severity = asString(item.severity, "medium").toLowerCase();
      const category = asString(item.category, "style").toLowerCase();
      const frameIds = asStringArray(item.frameIds).filter((id) => knownFrameIds.has(id));

      return {
        id: asString(item.id, `finding-${index + 1}`),
        severity: (ALLOWED_SEVERITIES.has(severity)
          ? severity
          : "medium") as StoryboardContinuityFinding["severity"],
        category: (ALLOWED_CATEGORIES.has(category)
          ? category
          : "style") as StoryboardContinuityFinding["category"],
        frameIds,
        issue,
        suggestion: asString(item.suggestion) || null,
      };
    })
    .filter((finding): finding is StoryboardContinuityFinding => finding !== null)
    .slice(0, 12);
}

function buildLintUserPrompt(
  analyses: StoryboardFrameAnalysis[],
  constraints: StoryboardContinuityConstraint[],
): string {
  const frameBlock = analyses
    .map((analysis, index) =>
      JSON.stringify({
        position: index + 1,
        frameId: analysis.frameId,
        grounded: analysis.sourceImageUsed,
        summary: analysis.summary,
        subjects: analysis.subjects,
        composition: analysis.composition,
        cameraIntent: analysis.cameraIntent,
        continuitySignals: analysis.continuitySignals,
      }),
    )
    .join("\n");

  const constraintBlock =
    constraints.length > 0
      ? constraints
          .map((constraint) =>
            JSON.stringify({
              id: constraint.id,
              category: constraint.category,
              rule: constraint.rule,
              priority: constraint.priority,
              appliesToFrameIds: constraint.appliesToFrameIds,
            }),
          )
          .join("\n")
      : "none declared";

  return `Ordered frame analyses (one JSON object per line):
${frameBlock}

Plan continuity constraints (one JSON object per line):
${constraintBlock}

Flag continuity breaks BETWEEN frames: subjects or props that appear/vanish without narrative cause, screen-direction flips, lighting-side jumps, wardrobe or prop drift, camera-axis (180-degree) violations, and any frame pair that violates a declared constraint.

Return JSON with exactly this shape:
{
  "findings": [
    {
      "id": "finding-1",
      "severity": "high | medium | low",
      "category": "character | environment | prop | lighting | camera | timing | style",
      "frameIds": ["frame ids involved"],
      "issue": "concrete, checkable description of the break",
      "suggestion": "shortest fix that preserves story intent"
    }
  ]
}

Rules:
- Only report breaks supported by the provided analyses. If analyses for the involved frames are not grounded (grounded=false), lower the severity.
- An empty findings array is a valid and good answer for a clean sequence.
- Maximum 12 findings, ordered by severity.`;
}

export interface ContinuityLintOutcome {
  findings: StoryboardContinuityFinding[];
  calls: RuntimeCallMeta[];
  warnings: string[];
}

export async function lintContinuity(
  analyses: StoryboardFrameAnalysis[],
  constraints: StoryboardContinuityConstraint[],
  options: { chat?: RuntimeChatFn; feature?: string } = {},
): Promise<ContinuityLintOutcome> {
  const chat = options.chat ?? runtimeChat;
  const feature = options.feature ?? "plan.lint";

  if (analyses.length < 2) {
    return { findings: [], calls: [], warnings: [] };
  }

  try {
    const { content, meta } = await chat(
      {
        messages: [
          { role: "system", content: LINT_SYSTEM_PROMPT },
          { role: "user", content: buildLintUserPrompt(analyses, constraints) },
        ],
        response_format: { type: "json_object" },
        temperature: 0.1,
        max_tokens: 900,
      },
      { tier: "continuity", feature },
    );

    const knownFrameIds = new Set(analyses.map((analysis) => analysis.frameId));
    const findings = normalizeContinuityFindings(parseJsonLoose(content), knownFrameIds);

    return { findings, calls: [meta], warnings: [] };
  } catch (error) {
    const message = error instanceof Error ? error.message : "continuity lint failed";
    return {
      findings: [],
      calls: [],
      warnings: [`Continuity lint stage was skipped (${message}). The plan is unaffected.`],
    };
  }
}
