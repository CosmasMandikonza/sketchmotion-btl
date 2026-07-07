/**
 * Eval runner — measures the planning pipeline the way the submission
 * claims it behaves: same fixtures, controlled conditions, reported deltas.
 *
 *   npx tsx evals/run-evals.ts                            # default condition
 *   npx tsx evals/run-evals.ts --vision both              # metadata vs grounded
 *   npx tsx evals/run-evals.ts --models "btl-2,glm-5.1"   # planning-tier matrix
 *   npx tsx evals/run-evals.ts --fixtures product-demo,revision-case
 *
 * Requires BTL_API_KEY in the environment. Frame images are optional: drop
 * PNG/JPG sketches at evals/fixtures/images/<fixtureId>/<frameId>.png and the
 * runner inlines them as data URLs so the vision tier has real pixels.
 *
 * Output: evals/results/<timestamp>/results.json + report.md with structural
 * score, judge rubric, tokens, cost (when the gateway reports it), latency,
 * and cache hits per condition — plus paired vision-on/off deltas with
 * bootstrap 95% CIs when both conditions run.
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  StoryboardPlanningRequest,
} from "../supabase/functions/_shared/storyboard-types.ts";
import {
  runStoryboardPipeline,
} from "../supabase/functions/_shared/plan-pipeline.ts";
import {
  summarizeRuntimeCalls,
} from "../supabase/functions/_shared/runtime-client.ts";
import { bootstrapMeanCI, judgeScore, structuralScore } from "./scoring.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(here, "fixtures");
const imagesRoot = join(fixturesDir, "images");

/* ---------------- CLI args ---------------- */

function argValue(flag: string): string | null {
  const index = process.argv.indexOf(flag);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : null;
}

const modelsArg = argValue("--models");
const visionArg = (argValue("--vision") ?? "on").toLowerCase(); // on | off | both
const fixturesArg = argValue("--fixtures");
const repeats = Math.max(1, Number(argValue("--repeats") ?? 1) || 1);

if (!process.env.BTL_API_KEY) {
  console.error(
    "BTL_API_KEY is not set. Export your BTL Runtime key before running evals:\n  export BTL_API_KEY=... && npx tsx evals/run-evals.ts",
  );
  process.exit(1);
}

/* ---------------- Fixture loading ---------------- */

interface Fixture {
  id: string;
  description: string;
  request: StoryboardPlanningRequest;
  revision?: { instruction: string; focus?: string[] };
}

function loadFixtures(): Fixture[] {
  const wanted = fixturesArg ? new Set(fixturesArg.split(",").map((item) => item.trim())) : null;
  return readdirSync(fixturesDir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => JSON.parse(readFileSync(join(fixturesDir, file), "utf8")) as Fixture)
    .filter((fixture) => !wanted || wanted.has(fixture.id));
}

function inlineFixtureImages(fixture: Fixture): number {
  const dir = join(imagesRoot, fixture.id);
  if (!existsSync(dir)) return 0;
  let attached = 0;
  for (const frame of fixture.request.frames) {
    for (const ext of ["png", "jpg", "jpeg", "webp"]) {
      const path = join(dir, `${frame.id}.${ext}`);
      if (existsSync(path)) {
        const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
        frame.imageUrl = `data:${mime};base64,${readFileSync(path).toString("base64")}`;
        attached += 1;
        break;
      }
    }
  }
  return attached;
}

/* ---------------- Conditions ---------------- */

interface Condition {
  label: string;
  planningModel: string | null; // null = env default
  vision: boolean;
}

function buildConditions(): Condition[] {
  const models = modelsArg
    ? modelsArg.split(",").map((item) => item.trim()).filter(Boolean)
    : [null];
  const visionModes = visionArg === "both" ? [false, true] : [visionArg !== "off"];

  const conditions: Condition[] = [];
  for (const model of models) {
    for (const vision of visionModes) {
      conditions.push({
        label: `${model ?? "env-default"} / vision-${vision ? "on" : "off"}`,
        planningModel: model,
        vision,
      });
    }
  }
  return conditions;
}

/* ---------------- Run ---------------- */

interface RunRecord {
  fixture: string;
  condition: string;
  phase: "baseline" | "revision";
  structural: number;
  judge: {
    grounding: number;
    specificity: number;
    continuity: number;
    actionability: number;
    mean: number;
    rationale: string;
  };
  groundedFrames: number;
  totalFrames: number;
  calls: number;
  totalTokens: number;
  cachedPromptTokens: number;
  costUsd: number | null;
  savingsUsd: number | null;
  cacheHits: number;
  latencyMs: number;
  warnings: string[];
  error?: string;
}

async function main() {
  const fixtures = loadFixtures();
  const conditions = buildConditions();
  const records: RunRecord[] = [];

  console.log(
    `Running ${fixtures.length} fixture(s) x ${conditions.length} condition(s) x ${repeats} repeat(s)\n`,
  );

  for (const condition of conditions) {
    if (condition.planningModel) {
      process.env.BTL_MODEL_PLANNING = condition.planningModel;
      process.env.BTL_MODEL_REVISION = condition.planningModel;
    } else {
      delete process.env.BTL_MODEL_PLANNING;
      delete process.env.BTL_MODEL_REVISION;
    }

    for (const fixtureTemplate of fixtures) {
      for (let repeat = 0; repeat < repeats; repeat += 1) {
        // Fresh copy per run; inline images only when the condition uses vision.
        const fixture = JSON.parse(JSON.stringify(fixtureTemplate)) as Fixture;
        const attachedImages = condition.vision ? inlineFixtureImages(fixture) : 0;

        const phases: Array<{ phase: RunRecord["phase"]; request: StoryboardPlanningRequest }> =
          [{ phase: "baseline", request: fixture.request }];

        try {
          // Index-based on purpose: the revision phase is appended while
          // iterating, and this loop shape makes that growth explicit.
          for (let phaseIndex = 0; phaseIndex < phases.length; phaseIndex += 1) {
            const { phase, request } = phases[phaseIndex];
            const started = Date.now();
            const { result, calls } = await runStoryboardPipeline(request, {
              flags: { vision: condition.vision, continuityLint: true },
            });
            const totals = summarizeRuntimeCalls(calls);
            const structural = structuralScore(result, request.frames);
            const judge = await judgeScore(result, request.frames);

            records.push({
              fixture: fixture.id,
              condition: condition.label,
              phase,
              structural: structural.score,
              judge,
              groundedFrames: result.frameAnalyses.filter((a) => a.sourceImageUsed).length,
              totalFrames: request.frames.length,
              calls: totals.calls,
              totalTokens: totals.totalTokens,
              cachedPromptTokens: totals.cachedPromptTokens,
              costUsd: totals.costUsd,
              savingsUsd: totals.savingsUsd,
              cacheHits: totals.cacheHits,
              latencyMs: Date.now() - started,
              warnings: result.warnings,
            });

            console.log(
              `  [${condition.label}] ${fixture.id}/${phase}: structural ${structural.score}, judge ${judge.mean.toFixed(2)}, ${totals.totalTokens} tok${totals.costUsd != null ? `, $${totals.costUsd.toFixed(4)}` : ""}${attachedImages ? `, ${attachedImages} img` : ""}`,
            );

            // Revision phase reuses the baseline result — resending
            // near-identical context, which is the gateway cache's ideal
            // workload; cachedPromptTokens/cacheHits above make that visible.
            if (phase === "baseline" && fixture.revision) {
              phases.push({
                phase: "revision",
                request: {
                  ...request,
                  revision: fixture.revision,
                  previousPlan: result,
                },
              });
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`  [${condition.label}] ${fixture.id}: FAILED — ${message}`);
          records.push({
            fixture: fixture.id,
            condition: condition.label,
            phase: "baseline",
            structural: 0,
            judge: {
              grounding: 0,
              specificity: 0,
              continuity: 0,
              actionability: 0,
              mean: 0,
              rationale: "",
            },
            groundedFrames: 0,
            totalFrames: fixture.request.frames.length,
            calls: 0,
            totalTokens: 0,
            cachedPromptTokens: 0,
            costUsd: null,
            savingsUsd: null,
            cacheHits: 0,
            latencyMs: 0,
            warnings: [],
            error: message,
          });
        }

        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }

  /* ---------------- Report ---------------- */

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = join(here, "results", stamp);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "results.json"), JSON.stringify(records, null, 2));

  const lines: string[] = [
    "# SketchMotion planning evals",
    "",
    `Run: ${stamp} · fixtures: ${fixtures.length} · conditions: ${conditions.length} · repeats: ${repeats}`,
    "",
    "| Condition | Phase | n | Structural (0-100) | Judge mean (1-5) | Grounding | Tokens | Cached | Cost USD | Cache hits | Latency ms |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
  ];

  const groups = new Map<string, RunRecord[]>();
  for (const record of records.filter((r) => !r.error)) {
    const key = `${record.condition}::${record.phase}`;
    groups.set(key, [...(groups.get(key) ?? []), record]);
  }

  const mean = (values: number[]) =>
    values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;

  for (const [key, group] of groups) {
    const [condition, phase] = key.split("::");
    const costs = group.map((r) => r.costUsd).filter((v): v is number => v != null);
    lines.push(
      `| ${condition} | ${phase} | ${group.length} | ${mean(group.map((r) => r.structural)).toFixed(1)} | ${mean(group.map((r) => r.judge.mean)).toFixed(2)} | ${mean(group.map((r) => r.judge.grounding)).toFixed(2)} | ${Math.round(mean(group.map((r) => r.totalTokens)))} | ${Math.round(mean(group.map((r) => r.cachedPromptTokens)))} | ${costs.length ? `$${mean(costs).toFixed(4)}` : "n/r"} | ${mean(group.map((r) => r.cacheHits)).toFixed(1)} | ${Math.round(mean(group.map((r) => r.latencyMs)))} |`,
    );
  }

  /* Paired vision deltas when both modes ran for the same model */
  const visionPairs = new Map<string, { on: RunRecord[]; off: RunRecord[] }>();
  for (const record of records.filter((r) => !r.error && r.phase === "baseline")) {
    const model = record.condition.split(" / ")[0];
    const bucket = (visionPairs.get(model) ??= { on: [], off: [] });
    (record.condition.endsWith("vision-on") ? bucket.on : bucket.off).push(record);
  }

  for (const [model, pair] of visionPairs) {
    if (pair.on.length === 0 || pair.off.length === 0) continue;
    const byFixture = (list: RunRecord[]) =>
      new Map(list.map((record) => [record.fixture, record]));
    const onMap = byFixture(pair.on);
    const deltas: number[] = [];
    const judgeDeltas: number[] = [];
    for (const off of pair.off) {
      const on = onMap.get(off.fixture);
      if (!on) continue;
      deltas.push(on.structural - off.structural);
      judgeDeltas.push(on.judge.mean - off.judge.mean);
    }
    if (deltas.length === 0) continue;
    const structuralCI = bootstrapMeanCI(deltas);
    const judgeCI = bootstrapMeanCI(judgeDeltas);
    lines.push(
      "",
      `## Vision grounding delta — ${model} (paired, n=${deltas.length})`,
      "",
      `- Structural: +${structuralCI.mean.toFixed(1)} (95% CI ${structuralCI.low.toFixed(1)} to ${structuralCI.high.toFixed(1)})`,
      `- Judge mean: +${judgeCI.mean.toFixed(2)} (95% CI ${judgeCI.low.toFixed(2)} to ${judgeCI.high.toFixed(2)})`,
      "",
      "_Small n; CIs are bootstrap estimates over fixtures and should be read as directional, not definitive._",
    );
  }

  const failures = records.filter((record) => record.error);
  if (failures.length > 0) {
    lines.push("", "## Failures", "");
    for (const failure of failures) {
      lines.push(`- ${failure.condition} / ${failure.fixture}: ${failure.error}`);
    }
  }

  writeFileSync(join(outDir, "report.md"), lines.join("\n"));
  console.log(`\nWrote ${join(outDir, "report.md")}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
