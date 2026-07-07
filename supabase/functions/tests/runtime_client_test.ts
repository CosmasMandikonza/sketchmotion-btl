/**
 * Deno tests for the BTL runtime client's pure seams.
 *
 *   deno test supabase/functions/tests/
 *
 * These mirror the Node-executed suite in evals/selftest.ts so the same
 * behavior is verified in the actual edge runtime.
 */

import {
  assertEquals,
  assert,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";
import {
  cleanModelText,
  extractBodyTelemetry,
  extractHeaderTelemetry,
  extractMessageContent,
  extractResponsesText,
  messagesAsResponsesInput,
  parseRetryAfterMs,
  isModelFallbackEligible,
  isRetryableStatus,
  parseJsonLoose,
  resolveTierModels,
  summarizeRuntimeCalls,
  type RuntimeCallMeta,
} from "../_shared/runtime-client.ts";

Deno.test("tier resolution honors explicit models and fallbacks", () => {
  const env = (name: string) =>
    ({
      BTL_MODEL_VISION: "cheap-vision-1",
      BTL_MODEL_PLANNING: "frontier-1",
      BTL_MODEL_PLANNING_FALLBACK: "frontier-backup",
      BTL_MODEL_FALLBACK: "btl-2",
    })[name];

  const tiers = resolveTierModels(env, "btl-2");
  assertEquals(tiers.vision.primary, "cheap-vision-1");
  assertEquals(tiers.vision.fallback, "btl-2");
  assertEquals(tiers.planning.fallback, "frontier-backup");
  assertEquals(tiers.continuity.primary, "btl-2");
  assertEquals(tiers.continuity.fallback, null);
});

Deno.test("header telemetry parses candidates and preserves x-btl-* raw", () => {
  const tel = extractHeaderTelemetry(
    new Headers({
      "x-btl-cost": "$0.00312",
      "x-btl-cache-status": "HIT",
      "x-btl-route": "groq/llama-3.3-70b",
      "x-request-id": "req_abc123",
    }),
  );
  assertEquals(tel.costUsd, 0.00312);
  assertEquals(tel.cacheStatus, "hit");
  assertEquals(tel.requestId, "req_abc123");
  assertEquals(tel.raw["x-btl-route"], "groq/llama-3.3-70b");

  const empty = extractHeaderTelemetry(new Headers({ "content-type": "application/json" }));
  assertEquals(empty.costUsd, null);
  assertEquals(empty.cacheStatus, null);
});

Deno.test("body telemetry parses usage, cached tokens, and cost variants", () => {
  const openai = extractBodyTelemetry({
    model: "served-x",
    usage: {
      prompt_tokens: 900,
      completion_tokens: 150,
      total_tokens: 1050,
      prompt_tokens_details: { cached_tokens: 640 },
    },
  });
  assertEquals(openai.usage?.totalTokens, 1050);
  assertEquals(openai.usage?.cachedPromptTokens, 640);
  assertEquals(openai.servedModel, "served-x");

  const anthropic = extractBodyTelemetry({
    usage: { prompt_tokens: 100, completion_tokens: 10, cache_read_input_tokens: 80, cost: 0.002 },
  });
  assertEquals(anthropic.usage?.cachedPromptTokens, 80);
  assertEquals(anthropic.costUsd, 0.002);
});

Deno.test("model text cleanup and loose JSON recovery", () => {
  assertEquals(cleanModelText('```json\n{"a":1}\n```'), '{"a":1}');
  assertEquals(cleanModelText('<think>hmm</think>{"a":1}'), '{"a":1}');
  const loose = parseJsonLoose('prefix {"scenes":[1]} suffix') as { scenes: number[] };
  assertEquals(loose.scenes.length, 1);
  assertEquals(parseJsonLoose("no json"), null);
});

Deno.test("retry and failover classification", () => {
  assert(isRetryableStatus(429));
  assert(isRetryableStatus(503));
  assert(!isRetryableStatus(400));
  assert(isModelFallbackEligible(404, 'model "x" does not exist'));
  assert(!isModelFallbackEligible(400, "messages: field required"));
});

Deno.test("runtime totals aggregate cost, cache hits, and features", () => {
  const call = (over: Partial<RuntimeCallMeta>): RuntimeCallMeta => ({
    feature: "plan.vision",
    tier: "vision",
    requestedModel: "m",
    servedModel: "m",
    endpoint: "e",
    transport: "chat",
    transportFallback: false,
    latencyMs: 100,
    attempts: 1,
    fallbackUsed: false,
    jsonModeDowngraded: false,
    usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120, cachedPromptTokens: null },
    costUsd: null,
    savingsUsd: null,
    cacheStatus: null,
    requestId: null,
    costSource: null,
    rawTelemetryHeaders: {},
    ...over,
  });

  const totals = summarizeRuntimeCalls([
    call({ costUsd: 0.001, cacheStatus: "miss" }),
    call({ feature: "plan.synthesis", costUsd: 0.004, cacheStatus: "hit", fallbackUsed: true }),
    call({ feature: "plan.lint" }),
  ]);

  assertEquals(totals.calls, 3);
  assertEquals(totals.totalTokens, 360);
  assertEquals(totals.costUsd, 0.005);
  assertEquals(totals.cacheHits, 1);
  assertEquals(totals.fallbacksUsed, 1);

  const noCost = summarizeRuntimeCalls([call({}), call({})]);
  assertEquals(noCost.costUsd, null);
});

Deno.test("parts-array assistant content is joined", () => {
  const text = extractMessageContent({
    choices: [
      {
        message: {
          content: [
            { type: "text", text: '{"a":' },
            { type: "text", text: "1}" },
          ],
        },
      },
    ],
  });
  assertEquals(text, '{"a":1}');
});

Deno.test("/v1/responses translation and extraction", () => {
  const input = messagesAsResponsesInput([
    { role: "system", content: "sys" },
    { role: "user", content: [{ type: "text", text: "hello" }] },
  ]);
  assert(input !== null && input.length === 2);
  assertEquals(input![1].content[0].text, "hello");

  const withImage = messagesAsResponsesInput([
    {
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: "data:image/png;base64,x" } },
      ],
    },
  ]);
  assertEquals(withImage, null);

  assertEquals(extractResponsesText({ output_text: '{"p":1}' }), '{"p":1}');
  assertEquals(
    extractResponsesText({
      output: [
        { type: "message", content: [{ type: "output_text", text: '{"p":2}' }] },
      ],
    }),
    '{"p":2}',
  );

  const usage = extractBodyTelemetry({
    usage: { input_tokens: 300, output_tokens: 40, input_tokens_details: { cached_tokens: 120 } },
  });
  assertEquals(usage.usage?.totalTokens, 340);
  assertEquals(usage.usage?.cachedPromptTokens, 120);
});

Deno.test("retry-after parsing", () => {
  assertEquals(parseRetryAfterMs("2"), 2000);
  assertEquals(parseRetryAfterMs("60"), 8000);
  assertEquals(parseRetryAfterMs("soon"), null);
});
