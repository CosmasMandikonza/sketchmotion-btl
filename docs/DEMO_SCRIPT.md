# Demo Scripts — Submission Video & Demo Day

Judging weights: **Runtime use 30 · Usefulness 25 · Technical 20 ·
Creativity 15 · Presentation 10**, tiebreaker = stronger runtime use.
Both scripts are therefore runtime-first: the product demo is the vehicle,
the runtime integration is the message.

Pre-demo setup (both formats):
1. Fresh board with 4-5 sketches pre-drawn (use the chase-sequence beats — it
   makes continuity lint fire visibly). One extra blank frame to draw live.
2. Ledger chip visible in header; open its popover once to warm it.
3. A second browser tab on `evals/results/<latest>/report.md`.
4. Terminal tab with `npm run selftest` pre-typed.
5. Staged failover env ready (see Demo Day beat 6).
6. **Record a backup video of the full flow the night before.** If live wifi
   or the gateway hiccups on stage, narrate over the recording without
   apology — resilience includes the presenter.

---

## A. Submission video (2:00, hard limit)

Screen-record at 1080p+, voiceover, no music over speech. Timings assume a
pre-generated plan you *re-run* on camera so latency doesn't eat the clock.

**0:00–0:12 — Hook.**
Canvas visible, sketches on screen.
> "This is SketchMotion — you draw a storyboard, and it becomes a production
> plan, polished frames, and video. Every AI decision you're about to see is
> made through the BTL Runtime. Not one — all seven of them."

**0:12–0:50 — Plan pipeline + live ledger (the 30-point section).**
Click Generate Plan. While it runs, hover the ledger chip; open the popover
as rows land.
> "Watch the header. Stage one: a cheap vision model on the runtime inspects
> each sketch — actual pixels, not metadata. Stage two: a frontier model
> synthesizes scenes, shots, and continuity constraints from that grounded
> evidence. Stage three: a third model lints the whole sequence for
> continuity breaks. Three tiers, one gateway — and every call lands in this
> ledger with its model, tokens, and cost, straight from the runtime's own
> telemetry."
Point at a grounded analysis: "It knows the satchel is on the right shoulder
because it *looked*."

**0:50–1:20 — Self-verifying polish.**
Polish a frame; show the verification panel/response.
> "Polish is a closed loop. The runtime looks at the sketch and *writes* the
> edit prompt with explicit invariants. Replicate renders. Then the runtime
> compares output to sketch and scores composition, subjects, and camera —
> and if it fails, it authors a correction and regenerates. The gateway is on
> both sides of every render."

**1:20–1:40 — Revision + cache.**
Run a revision ("tighten to 10 seconds"). Open the chip.
> "Revisions resend nearly identical context — exactly what the runtime's
> caching is built for. Cached tokens, right there in the ledger."

**1:40–2:00 — Receipts + close.**
Cut to terminal: `npm run selftest` → `61 passed, 0 failed`. Flash the eval
report table two seconds.
> "None of this is vibes: sixty-one tests on the pipeline, plus an eval
> harness that scores plan quality and cost across model tiers — judged
> through the runtime too. SketchMotion: the BTL Runtime, directing."

---

## B. Demo day (5:00 live + 3:00 Q&A)

Arc: *product wow → runtime depth → resilience under fire → receipts.*

**Beat 1 (0:00–0:40) — Cold open, live drawing.**
Draw one rough frame live. "Rough is the point — watch what understands it."

**Beat 2 (0:40–1:50) — Plan + ledger narration.**
Generate the plan. Narrate the three stages while pointing at ledger rows
appearing in realtime. Open one frame analysis: "grounded in the image —
`sourceImageUsed: true`, and it cites what's actually drawn."

**Beat 3 (1:50–2:30) — Continuity lint.**
Show the flagged finding on the chase sequence (satchel/screen-direction).
> "A cheap model cross-examines the expensive model's plan. Costs a fraction
> of a cent; catches the mistake before you render a single frame of video."

**Beat 4 (2:30–3:30) — Polish verify loop.**
Polish the messiest sketch. Show director invariants, then verification
scores. If a correction regen triggers naturally, celebrate it — that's the
system working, not failing.

**Beat 5 (3:30–4:10) — Revision + cache savings.**
Revision request → chip shows cached tokens climbing. "Same board, second
plan, meaningfully cheaper — the gateway's cache doing its job on a workload
shaped for it."

**Beat 6 (4:10–4:40) — Staged failover (the tiebreaker beat).**
Before the session, set the planning tier primary to a bogus model id with a
real fallback (`BTL_MODEL_PLANNING=btl-definitely-not-real`,
`BTL_MODEL_PLANNING_FALLBACK=btl-2`). Run a plan.
> "I sabotaged my own primary model before walking up here. Watch: the
> client detects model-not-found, fails over, the plan completes — and the
> ledger marks the call `failover`. Rate limits and dead models are the #1
> LLM failure mode; this product treats them as routine."

**Beat 7 (4:40–5:00) — Receipts + close.**
`selftest` output + eval table on screen.
> "Seven runtime features, six tiers, a persisted ledger, sixty-one tests,
> and an eval harness. We didn't just call the runtime — we built the app
> that needs it."

---

## C. Q&A preparation

**"Wasn't SketchMotion built before the hackathon?"** (answer first, plainly)
> "Yes — the canvas and Replicate plumbing predate it, and the README's
> provenance section says exactly that. What was built this weekend is the
> entire reasoning layer: the runtime client, the three-stage vision-grounded
> pipeline, the verify loop, the ledger, the tests, and the evals. The old
> version made one text-only call and threw the sketch images away; the
> commit history shows the difference. We also confirmed extending existing
> work in the Discord before submitting." *(Do the confirmation — see below.)*

**"How do I know the cost numbers are real?"**
> "They come from the gateway's own response telemetry — headers and usage
> fields — stored per call in Postgres. Anything the runtime doesn't report
> renders as a dash, not a guess. `rawTelemetryHeaders` preserves the exact
> headers if you want to audit one."

**"Why is generation still on Replicate?"**
> "The runtime routes language and vision-language models; FLUX and Seedance
> are diffusion/video models. So the runtime directs both sides of every
> render — writes the prompt in, judges the pixels out — which is a deeper
> use than proxying a chat call."

**"What happens if the runtime goes down mid-demo?"**
> "Per-model retries, then model failover; and polish, lint, and video prompt
> compilation all degrade to safe fallbacks with visible warnings rather than
> failing the feature. Planning is the only hard dependency, and it fails
> with a classified, user-readable error."

**"Why `btl-2` everywhere by default?"**
> "It's the runtime's task-aware router, so the system works on one env var.
> The tiers exist so we can pin a cheap vision model and a frontier planner —
> the eval harness is how we choose them with numbers instead of vibes."

**"Did vision grounding actually help?"**
> Quote the eval report's paired delta with its CI — and its small-n caveat.
> Honesty about n reads as rigor to this crowd.

**"It's a public app with no billing — what stops someone draining your balance?"**
> "An abuse guard on every AI function: the caller's token is verified
> against Supabase Auth — the public anon key alone gets a 401 — then
> atomic per-user and per-IP rate windows apply, and the paid renders have
> whole-app daily caps. It fails open only on the limiter, never on auth,
> and the ledger records every verified user's spend. Hackathon-grade, not
> billing-grade — and documented as exactly that."

**"What would you build next?"**
> "Stream the synthesis stage into the UI (the SSE client is already built
> and tested), spend-budget guardrails per board on top of the ledger, and
> auto-pinning tiers from rolling eval results."

---

## D. Before submitting — do not skip

- [ ] **Ask in the hackathon Discord whether extending a pre-existing project
      is allowed**, and screenshot the answer. The provenance section makes
      us safe on honesty; this makes us safe on eligibility.
- [ ] Run the kickoff checklist (`docs/RUNTIME_INTEGRATION.md §8`) with a real
      key; update header candidate lists if live names differ.
- [ ] Pin per-tier models from the live catalog; re-run `npm run eval` and
      commit the results directory.
- [ ] Fresh clean-machine pass: `npm install && npm run selftest && deno test
      supabase/functions/tests/`.
- [ ] Record the backup demo video.
