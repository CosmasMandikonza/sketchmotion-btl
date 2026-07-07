# BTL Runtime Integration — Reference

This document is the judge-facing map of every Runtime call site, the
configuration matrix, the resilience semantics, and the **kickoff
verification checklist** used to pin live gateway behavior the moment keys
were issued.

Client: [`supabase/functions/_shared/runtime-client.ts`](../supabase/functions/_shared/runtime-client.ts)
— environment-neutral (Deno edge + Node evals + tests), OpenAI-compatible.

**Endpoints used:** `POST /v1/chat/completions` (all features) and
`POST /v1/responses` (the `video.prompt` compiler, default; env
`BTL_PROMPTING_TRANSPORT=chat` reverts it). The responses transport is
restricted to text-only requests, and **any** `/v1/responses` failure —
missing route, unsupported model, schema rejection, malformed body — falls
back to `/v1/chat/completions` within the same call, flagged as
`transportFallback: true` in telemetry and persisted in the ledger's
`transport` column. The feature cannot break from endpoint drift; it can only
degrade to the settled path.

---

## 1. Call-site map

| Feature | Tier | Where | Model env (primary / fallback) | JSON mode | Images | Temp | Ledger | Degrades to |
|---|---|---|---|---|---|---|---|---|
| `plan.vision` | `vision` | `_shared/frame-vision.ts` (concurrency 3, per frame) | `BTL_MODEL_VISION` / `BTL_MODEL_VISION_FALLBACK` | yes | 1 (sketch) | 0.2 | ✔ | metadata-only analysis for that frame + warning |
| `plan.synthesis` | `planning` | `_shared/plan-pipeline.ts` stage 2 | `BTL_MODEL_PLANNING` / `_FALLBACK` | yes | none | 0.3 | ✔ | hard failure (classified: transient / quota / auth / validation) |
| `plan.revision` | `revision` | same, when `request.revision` present | `BTL_MODEL_REVISION` / `_FALLBACK` | yes | none | 0.3 | ✔ | hard failure (classified) |
| `plan.lint` | `continuity` | `_shared/continuity-lint.ts` stage 3 | `BTL_MODEL_CONTINUITY` / `_FALLBACK` | yes | none | 0.1 | ✔ | skipped + warning |
| `polish.director` | `vision` | `polish-sketch/index.ts` stage 1 | vision tier envs | yes | 1 (sketch) | 0.3 | ✔ | legacy template prompt + warning |
| `polish.verify` | `vision` | `polish-sketch/index.ts` stage 3 | vision tier envs | yes | 2 (sketch + output) | 0.1 | ✔ | verification skipped + warning |
| `video.prompt` | `prompting` | `generate-video/index.ts` | `BTL_MODEL_PROMPTING` / `_FALLBACK` | yes | none | 0.4 | ✔ | client-local prompt + warning |
| `eval.judge` | `judge` | `evals/scoring.ts` (harness only) | `BTL_MODEL_JUDGE` / `_FALLBACK` | yes | none | 0 | – | eval run fails loudly |

Unset tier envs resolve to `BTL_MODEL_DEFAULT` (default **`btl-2`**, the
runtime's task-aware smart router), so the system runs end-to-end on a single
env var and improves as tiers are pinned.

## 2. Configuration matrix

| Variable | Default | Purpose |
|---|---|---|
| `BTL_API_KEY` | — (required) | Runtime auth |
| `BTL_API_BASE_URL` | `https://api.badtheorylabs.com/v1` | Gateway base |
| `BTL_MODEL_DEFAULT` | `btl-2` | Fallback for unset tiers |
| `BTL_MODEL_{VISION,PLANNING,REVISION,CONTINUITY,PROMPTING,JUDGE}` | default model | Per-tier routing |
| `BTL_MODEL_<TIER>_FALLBACK`, `BTL_MODEL_FALLBACK` | — | Model-level failover chain |
| `BTL_MAX_ATTEMPTS_PER_MODEL` | 2 | Retries per model before failover |
| `BTL_TIMEOUT_MS` | 90000 | Per-attempt abort |
| `PLAN_VISION`, `CONTINUITY_LINT` | enabled | Pipeline stages 1 and 3 |
| `POLISH_DIRECTOR`, `POLISH_VERIFY` | enabled | Polish stages 1 and 3 |
| `POLISH_PASS_THRESHOLD` | 70 | Min of composition/subjects/camera scores |
| `POLISH_MAX_REGEN` | 1 | Corrective regenerations after failed verify |
| `ZAI_API_KEY`, `ZAI_VIDEO_MODEL` (cogvideox-3), `ZAI_VIDEO_QUALITY` (speed) | — | **Renderer, not reasoning**: Z.AI CogVideoX-3 is the funded primary video renderer; the prompt it receives was compiled by the Runtime |
| `VIDEO_PROVIDER_ORDER` | zai-first when ZAI key set | Renderer chain (`zai,replicate,google`); providers with missing keys are skipped up front |
| `REQUIRE_AUTH` | enabled | Reject callers whose bearer isn't a verified signed-in user (the public anon key alone fails) |
| `RATE_LIMIT`, `RATE_LIMIT_WINDOW_SECONDS` | enabled, 600 | Fixed-window limiter master switch and window |
| `RATE_LIMIT_{PLAN,POLISH,VIDEO,STATUS}_PER_WINDOW` | 10 / 20 / 6 / 240 | Per verified user, per window |
| `RATE_LIMIT_IP_MULTIPLIER` | 3 | IP ceiling = per-user × this (NAT-friendly) |
| `VIDEO_DAILY_CAP`, `POLISH_DAILY_CAP` | 80, 300 | Whole-app daily caps on the paid renders |

## 3. Request semantics

- **Attempt loop:** per model, up to `BTL_MAX_ATTEMPTS_PER_MODEL` attempts
  with jittered exponential backoff on retryable statuses (408/429/5xx) and
  network errors, under an `AbortController` timeout.
- **Failover:** the tier's fallback model is tried when the primary exhausts
  retryable failures **or** returns model-not-found style 400/404. Generic
  validation 400s do not fail over (they would fail identically).
- **JSON-mode downgrade:** a 400 mentioning `response_format` triggers one
  retry without it (`jsonModeDowngraded: true`); `parseJsonLoose` recovers the
  object from fenced/`<think>`-wrapped/prefixed text.
- **Streaming:** `runtimeChatStream` implements SSE with
  `stream_options: { include_usage: true }` and a one-shot downgrade if the
  gateway rejects `stream_options`. (Built and tested; the shipped UX uses
  non-streaming responses.)

## 4. Telemetry capture (never invented)

Per call, `RuntimeCallMeta` records tier, requested vs **served** model,
latency, attempts, `fallbackUsed`, tokens, and:

- **Headers:** candidate names for cost (`x-btl-cost`, `x-btl-cost-usd`,
  `x-request-cost`, …), savings, cache status, and request id are probed
  case-insensitively; **every** `x-btl-*` / `x-runtime-*` header is preserved
  verbatim in `rawTelemetryHeaders`.
- **Body:** extended `usage` fields (`cost`, `cost_usd`, `total_cost`,
  `prompt_tokens_details.cached_tokens`, `cache_read_input_tokens`).
- **Nulls stay null.** Unreported cost renders as "—" in the UI and `NULL` in
  Postgres — the demo never shows a number the gateway didn't send.

## 5. Ledger

Every call inserts one row into `ai_usage`
([migration 007](../supabase/migrations/007_ai_usage.sql)) via PostgREST with
the service-role key. Inserts are scheduled through `EdgeRuntime.waitUntil`
when the platform exposes it (background work that outlives the response),
else awaited as one small POST — because Supabase's edge runtime may kill
bare fire-and-forget promises after responding, which would silently empty
the live ledger. Ledger failures never fail a feature. RLS:
board owners and `board_collaborators` members read their boards' rows. The `RuntimeLedgerChip` subscribes to
INSERTs in realtime (15s polling fallback), so calls, tokens, cost, cache
hits, and failovers appear in the header **as they happen**.

## 6. Caching workload

Revisions resend near-identical context by design: the synthesis prompt is a
stable-prefix template (system prompt → project context → frame evidence),
and the revision path appends deltas at the end. That is the ideal shape for
gateway request caching — `cachedPromptTokens` and `cacheStatus` per call make
the effect visible in the chip and in `evals` revision-phase reports.

## 7. Testing & evals

| Layer | Command | What it proves |
|---|---|---|
| Pure seams + mocked E2E pipeline (Node) | `npm run selftest` | 61 assertions: tier resolution, telemetry parsing, retry/failover classification, normalizers, ledger rows, structural scorer, full stage wiring with a mocked runtime |
| Same, in the edge runtime (Deno) | `deno test supabase/functions/tests/` | identical behavior under Deno |
| Quality/cost matrix (live) | `npm run eval -- --vision both` | structural + LLM-judge scores, tokens, cost, cache hits per condition; paired vision deltas with bootstrap CIs |

## 8. Kickoff verification checklist

The client is written defensively around gateway details that can only be
confirmed against live traffic. Verified with **one real call** at key issue
(inspect `meta.rawTelemetryHeaders` and `meta.usage`):

- [ ] **Telemetry header names** — which `x-*` headers carry cost / savings /
      cache status; extend the candidate lists in `runtime-client.ts` if the
      live names differ (raw capture guarantees nothing is lost meanwhile).
- [ ] **Model catalog** — exact IDs; pin `BTL_MODEL_VISION` to a cheap
      **vision-capable** model and `BTL_MODEL_PLANNING` to a frontier model;
      set per-tier fallbacks to a different provider's model for a real
      failover demo.
- [ ] **`response_format: json_object`** support per routed model (downgrade
      path exists either way).
- [ ] **Image inputs** — confirm `image_url` with `data:` URLs is accepted on
      the vision model; if only hosted URLs work, frames already carry
      Supabase-hosted URLs.
- [ ] **`stream_options.include_usage`** support (downgrade path exists).
- [ ] **Cache signal** — send the same planning request twice; confirm where
      the hit shows (header vs `cached_tokens`) and that the chip renders it.
- [ ] **`/v1/responses`** — run one `video.prompt` call and confirm the
      ledger row shows `transport: responses`; if the live API shape differs
      from the implemented translation, the automatic fallback keeps the
      feature on chat/completions until the translation is adjusted.

## 9. Abuse & spend protection

There is no billing wall, so the wall is at the edge
([`_shared/abuse-guard.ts`](../supabase/functions/_shared/abuse-guard.ts) +
[migration 008](../supabase/migrations/008_rate_limits.sql)), enforced by all
four AI functions **before** any parsing or model spend:

1. **Auth gate** — the bearer token is verified against Supabase Auth; a
   real user id comes back or the request is 401'd. The public anon key
   alone (which ships in every client bundle) does **not** pass. The
   verified id also gives the `ai_usage` ledger true user attribution.
2. **Rate windows** — fixed windows per verified user and per client IP,
   consumed through an atomic `consume_rate_limit()` Postgres function so
   concurrent requests can't race past the cap. 429s carry `Retry-After`.
3. **Global daily caps** — video and polish (the paid renders) also consume
   a whole-app daily bucket, so many accounts still can't drain the balance.

Failure posture, stated honestly: the auth gate fails **closed**; the rate
limiter fails **open** with a loud log (a database hiccup must degrade to
"unmetered for a moment", never "demo is down"). This is hackathon-grade
spend protection — enough to stop drive-by curl abuse and account spam, not
billing-grade metering. Also-true caps that predate the guard: 12 frames per
plan, 1 polish regeneration, clamped video duration, 5MB image limit.

## 10. Failure taxonomy (client-visible)

`storyboard-plan` maps `RuntimeApiError` into the client's existing
categories so the UI's error handling continues to work unchanged:
`billing_quota` (402/429/quota text) → 429 · `auth_config` (401/403/key text)
→ preserved status · `transient_upstream` (5xx/408/network) → 503 ·
otherwise `validation` → 400. Polish and video **never** hard-fail on runtime
errors — they degrade with warnings, because a live demo should bend, not
break.
