/**
 * Frame vision stage — grounds storyboard planning in what is actually drawn.
 *
 * The legacy pipeline planned from frame *metadata* only and explicitly
 * discarded sketch images ("this plan intentionally used ordered storyboard
 * metadata only"). This stage sends each frame's image through the BTL
 * Runtime's vision tier and produces a structured StoryboardFrameAnalysis
 * per frame, so the synthesis stage reasons about real compositions, real
 * subjects, and real continuity anchors.
 *
 * Failure isolation: a vision failure on one frame never fails the plan.
 * That frame degrades to a metadata-derived analysis (sourceImageUsed=false)
 * and the degradation is reported as a warning.
 */

import type {
  StoryboardFrameAnalysis,
  StoryboardFrameInput,
} from "./storyboard-types.ts";
import {
  parseJsonLoose,
  runtimeChat,
  type RuntimeCallMeta,
  type RuntimeCallOptions,
  type RuntimeChatRequest,
  type RuntimeChatSuccess,
} from "./runtime-client.ts";

export type RuntimeChatFn = (
  request: RuntimeChatRequest,
  options: RuntimeCallOptions,
) => Promise<RuntimeChatSuccess>;

export interface FrameVisionOutcome {
  analyses: StoryboardFrameAnalysis[];
  calls: RuntimeCallMeta[];
  warnings: string[];
  /** Count of frames whose analysis is grounded in an inspected image. */
  groundedFrameCount: number;
}

const VISION_SYSTEM_PROMPT = `You are the frame-vision stage of a storyboard planning pipeline.
You are shown ONE storyboard sketch image plus its metadata. Describe only what is visibly drawn, using the metadata to resolve intent, never to invent visual detail that is not present.
Return a single JSON object only — no markdown, no commentary.`;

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

function buildVisionUserText(frame: StoryboardFrameInput, index: number): string {
  return `Frame metadata (intent context):
- position_in_sequence: ${index + 1}
- title: ${frame.title || "none"}
- planned_duration_ms: ${frame.durationMs ?? 2000}
- motion_notes: ${frame.motionNotes || "none"}
- author_description: ${frame.description || "none"}
- dialogue: ${frame.dialogue || "none"}

Inspect the attached sketch and return JSON with exactly this shape:
{
  "summary": "one-sentence description of what this frame shows",
  "subjects": ["each distinct drawn subject, with distinguishing visual traits"],
  "setting": "the drawn environment/background, or 'abstract/undefined' if none",
  "action": "what is happening or implied to happen in the frame",
  "cameraIntent": "apparent shot size and angle (e.g. 'low-angle wide shot'), judged from the drawing",
  "composition": "spatial layout: where subjects sit in frame, screen direction, dominant lines/negative space",
  "continuitySignals": ["visual anchors later frames must preserve: props, wardrobe cues, positions, lighting side, screen direction"],
  "ambiguityNotes": ["anything genuinely unreadable or ambiguous in the sketch"]
}

Rules:
- Ground every field in visible drawing evidence. If the sketch is too rough to determine a field, say so plainly rather than inventing detail.
- continuitySignals must be concrete and checkable (e.g. "umbrella held in left hand", "window frame camera-right"), not generic.
- Keep every string under 220 characters.`;
}

/** Metadata-only fallback, matching the legacy synthesized-analysis behavior. */
export function buildFallbackAnalysis(
  frame: StoryboardFrameInput,
  index: number,
): StoryboardFrameAnalysis {
  return {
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
    ambiguityNotes: ["No usable frame image; analysis derived from metadata only."],
    sourceImageUsed: false,
  };
}

export function normalizeVisionAnalysis(
  raw: unknown,
  frame: StoryboardFrameInput,
  index: number,
): StoryboardFrameAnalysis {
  const data = isRecord(raw) ? raw : {};
  const fallback = buildFallbackAnalysis(frame, index);

  return {
    frameId: frame.id,
    order: frame.order ?? index,
    title: frame.title || null,
    summary: asString(data.summary, fallback.summary),
    subjects: asStringArray(data.subjects),
    setting: asString(data.setting, fallback.setting),
    action: asString(data.action, fallback.action),
    cameraIntent: asString(data.cameraIntent, fallback.cameraIntent),
    composition: asString(data.composition, fallback.composition),
    continuitySignals: asStringArray(data.continuitySignals),
    ambiguityNotes: asStringArray(data.ambiguityNotes),
    sourceImageUsed: true,
  };
}

function usableImageUrl(frame: StoryboardFrameInput): string | null {
  const url = frame.imageUrl?.trim();
  if (!url) return null;
  if (url.startsWith("data:image/") || url.startsWith("http://") || url.startsWith("https://")) {
    return url;
  }
  return null;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });

  await Promise.all(workers);
  return results;
}

export interface FrameVisionOptions {
  chat?: RuntimeChatFn;
  concurrency?: number;
  feature?: string;
}

/**
 * Analyze all frames. Frames without a usable image, and frames whose vision
 * call fails, fall back to metadata-derived analyses with a warning.
 */
export async function analyzeFramesWithVision(
  frames: StoryboardFrameInput[],
  options: FrameVisionOptions = {},
): Promise<FrameVisionOutcome> {
  const chat = options.chat ?? runtimeChat;
  const feature = options.feature ?? "plan.vision";
  const calls: RuntimeCallMeta[] = [];
  const warnings: string[] = [];
  let groundedFrameCount = 0;

  const analyses = await mapWithConcurrency(
    frames,
    options.concurrency ?? 3,
    async (frame, index) => {
      const imageUrl = usableImageUrl(frame);
      if (!imageUrl) {
        warnings.push(
          `Frame ${index + 1} (${frame.id}) has no usable image; used metadata-only analysis.`,
        );
        return buildFallbackAnalysis(frame, index);
      }

      try {
        const { content, meta } = await chat(
          {
            messages: [
              { role: "system", content: VISION_SYSTEM_PROMPT },
              {
                role: "user",
                content: [
                  { type: "text", text: buildVisionUserText(frame, index) },
                  { type: "image_url", image_url: { url: imageUrl, detail: "auto" } },
                ],
              },
            ],
            response_format: { type: "json_object" },
            temperature: 0.2,
            max_tokens: 700,
          },
          { tier: "vision", feature },
        );

        calls.push(meta);
        const parsed = parseJsonLoose(content);
        if (!parsed) {
          warnings.push(
            `Frame ${index + 1} (${frame.id}) vision output was not parseable JSON; used metadata-only analysis.`,
          );
          return buildFallbackAnalysis(frame, index);
        }

        groundedFrameCount += 1;
        return normalizeVisionAnalysis(parsed, frame, index);
      } catch (error) {
        const message = error instanceof Error ? error.message : "vision call failed";
        warnings.push(
          `Frame ${index + 1} (${frame.id}) vision analysis failed (${message}); used metadata-only analysis.`,
        );
        return buildFallbackAnalysis(frame, index);
      }
    },
  );

  return { analyses, calls, warnings, groundedFrameCount };
}
