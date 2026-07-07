# SketchMotion × BTL Runtime

**Draw a storyboard. The BTL Runtime directs everything that happens next.**

SketchMotion turns rough storyboard sketches into production plans, polished
frames, and motion video. For the **BTL Runtime Hackathon**, every AI decision
in the product — seven distinct reasoning features across three edge
functions — was rebuilt to route through the BTL Runtime
(`https://api.badtheorylabs.com/v1`), using **both** runtime endpoints
(`/v1/chat/completions` for all features; `/v1/responses` for the
video-prompt compiler, with automatic per-call fallback to chat completions),
with per-call cost/cache/failover telemetry persisted to Postgres and
rendered live in the product.

> **The one-line thesis:** the Runtime is the *director*, Replicate is the
> *hands*. Cheap models see, frontier models plan, cheap models verify — one
> gateway, tier-routed, with receipts for every call.

- **Live app:** https://sketch-motion-main.vercel.app
- **Runtime integration deep-dive:** [`docs/RUNTIME_INTEGRATION.md`](docs/RUNTIME_INTEGRATION.md)
- **Demo scripts (video + demo day):** [`docs/DEMO_SCRIPT.md`](docs/DEMO_SCRIPT.md)

---

## What the Runtime does in SketchMotion

Seven features, six model tiers, one gateway. Every row below is a distinct
prompt, a distinct tier, and a distinct ledger entry:

| # | Feature | Tier | What the Runtime decides |
|---|---------|------|--------------------------|
| 1 | `plan.vision` | `vision` | Inspects **each sketch image** and extracts subjects, composition, camera intent, and concrete continuity anchors ("umbrella in left hand") |
| 2 | `plan.synthesis` | `planning` | Synthesizes the grounded frame analyses into scenes, shots, continuity constraints, and a render strategy |
| 3 | `plan.revision` | `revision` | Applies revision instructions while keeping scene/shot IDs stable |
| 4 | `plan.lint` | `continuity` | Cross-examines the sequence for continuity breaks (screen-direction flips, vanished props, 180° violations) |
| 5 | `polish.director` | `vision` | Looks at the sketch and **authors the FLUX edit prompt** plus explicit invariants to preserve |
| 6 | `polish.verify` | `vision` | Compares sketch vs. polished output, scores composition/subjects/camera 0-100, and **auto-corrects** with a regeneration on failure |
| 7 | `video.prompt` | `prompting` | Compiles the storyboard plan into a motion-model prompt for Seedance — served via **`/v1/responses`** with automatic chat-completions fallback |

Generation is deliberately renderer-agnostic — the Runtime is the brain on
both sides of every render: it writes the prompt going in and judges the
pixels coming out. Video renders on **Z.AI CogVideoX-3** (primary; funded,
$0.20/video, image-to-video from the frame) with Replicate Seedance as
configured fallback; frame polish renders on Replicate FLUX Kontext Pro
(Gemini path available as the built-in polish fallback). Swapping a renderer
changes an invoice, not the architecture.

### Before → after (what the hackathon changed)

| | Before (Z.AI, single call) | After (BTL Runtime pipeline) |
|---|---|---|
| Frame images | **Discarded** — "this plan intentionally used ordered storyboard metadata only" | Inspected per-frame by the vision tier; analyses carry `sourceImageUsed: true` |
| Models | One text model stamped into all five tier slots | Six env-routable tiers with per-tier failover |
| Plan QA | None | Continuity lint stage + structured findings |
| Polish | One static template prompt, no verification | Directed by a vision model, verified against the sketch, auto-corrected once |
| Cost visibility | None | Per-call ledger in Postgres + live Runtime Ledger chip in the board header |
| Evidence | None | 61-assertion selftest, Deno tests, and a quality/cost eval harness |

---

## Architecture

```mermaid
flowchart LR
  subgraph Client [React client]
    W[Storyboard workflow] -->|frames + images + boardId| P
    Chip[Runtime Ledger chip<br/>realtime ai_usage]
  end

  subgraph Edge [Supabase Edge Functions]
    P[storyboard-plan] --> PP[plan-pipeline.ts<br/>pure, shared]
    PO[polish-sketch]
    V[generate-video]
  end

  subgraph Runtime [BTL Runtime · api.badtheorylabs.com/v1]
    T1[vision tier]
    T2[planning tier]
    T3[continuity tier]
    T4[prompting tier]
  end

  PP -->|1..n frame inspections| T1
  PP -->|synthesis / revision| T2
  PP -->|lint| T3
  PO -->|director + verify| T1
  V -->|prompt compile| T4

  PO -->|render| R[Replicate FLUX]
  V -->|render| S[Replicate Seedance]

  PP --> L[(ai_usage ledger)]
  PO --> L
  V --> L
  L --> Chip
```

The pipeline core (`supabase/functions/_shared/plan-pipeline.ts`) is **pure**
— no HTTP, no Deno APIs — so the exact code that serves production requests
also runs under the eval harness and the mocked test suites. Quality and cost
claims are reproducible, not vibes.

### Resilience (built for a live demo)

- **Per-model retries** with jittered backoff on 408/429/5xx/network errors.
- **Model-level failover**: each tier takes a `_FALLBACK` model; model-not-found
  and retryable failures roll to it automatically (`fallbackUsed` is reported
  in telemetry and the ledger).
- **JSON-mode downgrade**: if a routed model rejects `response_format`, the
  call retries in text mode and loose-parses the JSON.
- **Graceful stage degradation**: a vision failure on one frame degrades that
  frame to metadata (flagged honestly); lint/director/verify failures degrade
  to warnings — no runtime hiccup ever takes down a user-facing feature.
- **Abuse & spend protection**: all four AI functions verify the caller is a
  real signed-in user (the public anon key alone is rejected), then enforce
  atomic per-user/per-IP rate windows plus whole-app daily caps on the paid
  renders — there's no billing wall, so the wall is at the edge
  (docs/RUNTIME_INTEGRATION.md §9).

### Telemetry honesty

Cost, savings, and cache signals are read from the gateway's response headers
(any `x-btl-*` / `x-runtime-*` header is preserved verbatim in
`rawTelemetryHeaders`) and from extended `usage` fields. **Fields the gateway
doesn't report stay `null`** — the ledger and UI render "—" rather than
inventing numbers.

---

## Run it

```bash
npm install
npm run dev          # client
npm run selftest     # 61 assertions: pure seams + mocked end-to-end pipeline (no network)
npm run eval         # quality/cost eval matrix (requires BTL_API_KEY)
deno test supabase/functions/tests/   # same suites in the edge runtime
```

Edge function secrets (Supabase): set `BTL_API_KEY`, optionally per-tier
models, and the Replicate token. Full matrix with defaults and feature flags:
[`.env.example`](.env.example) and
[`docs/RUNTIME_INTEGRATION.md`](docs/RUNTIME_INTEGRATION.md).

Apply the ledger migration: `supabase/migrations/007_ai_usage.sql`.

### Evals

```bash
export BTL_API_KEY=...
npx tsx evals/run-evals.ts --vision both              # metadata-only vs vision-grounded
npx tsx evals/run-evals.ts --models "btl-2,<model-b>" # planning-tier matrix
```

Five fixtures (product spot, continuity-heavy chase, dialogue 180°-rule
scene, sparse metadata, revision flow) are scored two ways: a deterministic
**structural scorer** (frame coverage, shot references, duration sanity,
actionable constraints — 0-100 with named failures) and an **LLM judge**
through the Runtime's `judge` tier at temperature 0 (grounding, specificity,
continuity, actionability, 1-5). Reports land in `evals/results/<ts>/report.md`
with per-condition cost/latency and paired vision-on/off deltas
(bootstrap 95% CIs, honestly labeled as small-n).

Real sketch images for the vision conditions: drop PNGs at
`evals/fixtures/images/<fixtureId>/<frameId>.png`.

---

## Provenance (read this, judges)

SketchMotion's canvas, boards, and Replicate render paths **predate this
hackathon** (built April 2026). Everything Runtime-related was **built during
the hackathon window**, and the commit history reflects it:

**Built during the hackathon:**
- `supabase/functions/_shared/runtime-client.ts` — tiered BTL client: routing, retries, failover, streaming, telemetry capture
- `supabase/functions/_shared/plan-pipeline.ts` — pure 3-stage pipeline (vision → synthesis → lint)
- `supabase/functions/_shared/frame-vision.ts`, `continuity-lint.ts`, `usage-ledger.ts`
- `supabase/functions/storyboard-plan/index.ts` — rewritten as a thin handler over the pipeline
- `supabase/functions/polish-sketch/index.ts` — rewritten with director + verify + auto-correct loop
- `supabase/functions/generate-video/index.ts` — runtime prompt compiler
- `supabase/migrations/007_ai_usage.sql`, `src/lib/runtime/`, `src/components/canvas/RuntimeLedgerChip.tsx`
- `evals/` (fixtures, scoring, runner, selftest), `supabase/functions/tests/`, these docs

**Pre-existing:** React canvas + board system, Supabase schema 001-006,
Replicate integration plumbing, the legacy single-call Z.AI planner this
submission replaces (kept at `_shared/zai-client.ts` for history).

---

## Stack

React 18 · Vite · TypeScript · Tailwind + shadcn/ui · Supabase (Postgres,
Realtime, Edge Functions/Deno) · **BTL Runtime** (all LLM reasoning) ·
Z.AI CogVideoX-3 (video render, primary) · Replicate (FLUX Kontext Pro
polish; Seedance video fallback)
