# Submission Package — BTL Runtime Hackathon

Everything the submission form asks for, paste-ready, plus the pre-submit
checklist keyed to the kickoff packet. Judging happens on submitted
materials, so these are scoring surfaces — treat them like code.

---

## 1. Short description (paste into the form)

> **SketchMotion — the BTL Runtime as film director.** Draw a rough
> storyboard; the Runtime does every piece of thinking that turns it into a
> production plan, polished frames, and video. Seven runtime features across
> six model tiers: a cheap vision model inspects each sketch's actual pixels,
> a frontier model synthesizes scenes/shots/continuity constraints from that
> grounded evidence, a third model lints the sequence for continuity breaks,
> a vision model authors each FLUX edit prompt and then *verifies the render
> against the original sketch* — auto-correcting with a regeneration on
> failure — and a prompt tier compiles plan context into Seedance motion
> prompts. Every call's tokens, cost, cache status, and failover flag come
> from the gateway's own telemetry into a Postgres ledger, rendered live in
> the board header. Per-tier model failover, retry with Retry-After,
> endpoint-transport fallback, 74 executed tests, Deno test mirrors, and a
> quality/cost eval harness (structural scorer + runtime-judged rubric with
> paired vision-on/off deltas). The Runtime is the director; Replicate is
> the hands.

(~160 words; trim from the end if the form has a tighter limit.)

## 2. Which BTL runtime endpoint(s) you used (paste into the form)

> `POST /v1/chat/completions` — all seven reasoning features (frame vision,
> plan synthesis, revision reasoning, continuity lint, polish director,
> polish verification, video prompt compilation) plus the eval harness's
> LLM judge.
> `POST /v1/responses` — the video-prompt compiler by default, with
> automatic per-call fallback to chat completions; the ledger records which
> endpoint served each call in its `transport` column.

## 3. Team fields

- Team name: ______ (pick something memorable; "SketchMotion" works)
- Members: Cosmas ______ (+ up to 3 if you team up at formation)

## 4. Repo link

Public GitHub repo (see commit plan below). Confirm the README renders —
that's the judge's first 90 seconds.

## 5. Video link

2-minute video per `docs/DEMO_SCRIPT.md §A`. Upload unlisted YouTube; test
the link logged out.

---

## Commit plan (judges read history — make it tell the true story)

The zip has no `.git`. Initialize and push in honest, logical commits, all
timestamped inside the build window (do **not** squash into one blob and do
not fabricate anything):

1. `chore: baseline SketchMotion (pre-hackathon app, provenance in README)`
2. `feat(runtime): BTL runtime client — tiers, retries, failover, telemetry`
3. `feat(plan): vision-grounded 3-stage pipeline + continuity lint`
4. `feat(polish): runtime director + verify/auto-correct loop`
5. `feat(video): runtime prompt compiler via /v1/responses w/ fallback`
6. `feat(ledger): ai_usage migration + live Runtime Ledger chip`
7. `test: 74-assertion selftest + Deno mirrors + eval harness/fixtures`
8. `docs: README, runtime integration reference, demo scripts`
9. (after live key work) `chore: pin tier models from live catalog; eval results`

## Pre-submit checklist (ordered)

- [ ] **Discord: ask whether extending a pre-existing project is eligible**
      (or raise it at Jul 4 15:00 UTC office hours). Screenshot the answer.
      The README's provenance section covers honesty; this covers
      eligibility. If the answer is no, the runtime layer + evals + ledger
      can be extracted into a standalone "storyboard-plan-as-a-service" repo
      in ~2 hours — same code, thinner shell. Decide early, not at 14:00 UTC
      on the 5th.
- [ ] Create workspace + API key (links in kickoff email).
- [ ] Kickoff verification checklist — `docs/RUNTIME_INTEGRATION.md §8`
      (one live call; confirm telemetry header names, vision model, JSON
      mode, data-URL images, `/v1/responses`, cache signal).
- [ ] Pin per-tier models; set a **different-provider** fallback on the
      planning tier for the staged failover demo beat.
- [ ] **Renderer funding (decided by real balances):**
      - Video → **Z.AI CogVideoX-3 is the primary** (your $461.99 covers
        ~2,300 videos at $0.20; `speed` mode for demo latency). The
        `ZAI_API_KEY` secret likely already exists from the legacy planner —
        verify in Functions → Secrets, don't re-create blindly.
      - Replicate is at **$0.00** — as-is, polish and the Seedance fallback
        will 402. Pick ONE for polish:
        (a) **Recommended:** top up Replicate ~$5 (FLUX is $0.04/frame ≈
        125 polishes; the verify/auto-correct loop ships unchanged), or
        (b) zero-spend: set `VITE_POLISH_PROVIDER_PRIMARY=google` with a
        Gemini API key (this code path already exists). The $91.88 Google
        Cloud credit *may* cover Gemini API only if AI Studio billing is
        linked to that GCP project — its terms say "certain usage", so test
        one polish before relying on it.
      - Do NOT route any reasoning to Z.AI/Gemini — all seven thinking
        features stay on the BTL Runtime (hackathon rule + the 30 points).
- [ ] Deploy:
      1. Secrets: `BTL_API_KEY` (new), verify `ZAI_API_KEY` +
         `REPLICATE_API_TOKEN`, optional `VIDEO_PROVIDER_ORDER`.
      2. SQL editor → run `supabase/migrations/007_ai_usage.sql` AND
         `008_rate_limits.sql` (or `supabase db push`). 008 powers the
         abuse guard: without it the limiter fails open (auth gate still
         holds).
      3. `supabase functions deploy storyboard-plan polish-sketch
         generate-video check-video-status` — all four; check-video-status
         now understands `zai:` operation names. The old duplicate
         `supabase-functions-*` functions are unused by the client; leave
         them.
      4. Click through the FULL flow on production (draw → plan → polish →
         video) — "more complete working demo" is tiebreaker #2.
      5. **Verify the spend wall:** `curl` `storyboard-plan` with only the
         anon key as the bearer → expect 401; logged-in flow works; spam a
         feature past its window → expect 429 + Retry-After. If any AI flow
         in your app runs logged-out, set `REQUIRE_AUTH=disabled` (IP limits
         then remain the only wall) — defaults: plan 10 / polish 20 /
         video 6 per 10 min per user; global daily caps video 80,
         polish 300.
- [ ] Verify the ledger chip populates live (this exercises waitUntil, RLS,
      and realtime in one glance).
- [ ] Drop 3-5 real sketch PNGs into `evals/fixtures/images/<id>/` and run
      `npm run eval -- --vision both`; commit the results directory.
- [ ] Fresh-clone sanity: `npm install && npm run selftest && deno test
      supabase/functions/tests/`.
- [ ] Record the 2-min video + a full-flow backup recording for demo day.
- [ ] Submit before **Jul 5, 15:00 UTC** — target 14:00 UTC, not 14:59.
