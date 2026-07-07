/**
 * AI usage ledger — persists every BTL Runtime call's telemetry to Postgres.
 *
 * Edge functions record one row per runtime call (feature, tier, models,
 * tokens, cost/savings/cache when the gateway reports them, latency, retries).
 * The client reads this table live to render the board's Runtime Ledger chip,
 * so cost visibility is backed by stored rows, not in-memory state.
 *
 * Recording is strictly fire-and-forget: a ledger failure must never fail a
 * user-facing AI feature, so every path here swallows errors after logging.
 *
 * Dependency-free by design: inserts go through Supabase's PostgREST endpoint
 * with the service-role key (standard edge-function secrets), avoiding a
 * supabase-js import in the Deno runtime.
 */

import type { RuntimeCallMeta } from "./runtime-client.ts";
import { defaultEnvReader, type EnvReader } from "./runtime-client.ts";

export interface LedgerContext {
  boardId?: string | null;
  userId?: string | null;
}

export interface LedgerRowInput {
  board_id: string | null;
  user_id: string | null;
  feature: string;
  tier: string;
  requested_model: string;
  served_model: string;
  transport: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_prompt_tokens: number | null;
  cost_usd: number | null;
  savings_usd: number | null;
  cache_status: string | null;
  latency_ms: number;
  attempts: number;
  fallback_used: boolean;
  request_id: string | null;
  success: boolean;
  error_category: string | null;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sanitizeUuid(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && UUID_PATTERN.test(trimmed) ? trimmed : null;
}

export function buildLedgerRow(
  meta: RuntimeCallMeta,
  context: LedgerContext,
  success = true,
  errorCategory: string | null = null,
): LedgerRowInput {
  return {
    board_id: sanitizeUuid(context.boardId),
    user_id: sanitizeUuid(context.userId),
    feature: meta.feature,
    tier: meta.tier,
    requested_model: meta.requestedModel,
    served_model: meta.servedModel,
    transport: meta.transport,
    prompt_tokens: meta.usage?.promptTokens ?? 0,
    completion_tokens: meta.usage?.completionTokens ?? 0,
    total_tokens: meta.usage?.totalTokens ?? 0,
    cached_prompt_tokens: meta.usage?.cachedPromptTokens ?? null,
    cost_usd: meta.costUsd,
    savings_usd: meta.savingsUsd,
    cache_status: meta.cacheStatus,
    latency_ms: Math.round(meta.latencyMs),
    attempts: meta.attempts,
    fallback_used: meta.fallbackUsed,
    request_id: meta.requestId,
    success,
    error_category: errorCategory,
  };
}

/**
 * Insert ledger rows. Never throws; returns whether the insert succeeded so
 * callers can log, and always lets the user-facing response proceed.
 */
/**
 * Schedule ledger recording without risking the row being dropped.
 *
 * Supabase's edge runtime may terminate pending work once the HTTP response
 * has been returned, so a bare fire-and-forget insert can silently vanish —
 * which would leave the live Runtime Ledger chip empty. When the runtime
 * exposes EdgeRuntime.waitUntil, the insert is registered as background work
 * that outlives the response; otherwise the caller should await the returned
 * promise (a single small POST, ~50ms) before responding.
 */
export function scheduleUsageRecording(
  calls: RuntimeCallMeta[],
  context: LedgerContext,
  env: EnvReader = defaultEnvReader,
): Promise<boolean> {
  const promise = recordRuntimeUsage(calls, context, env).catch(() => false);

  const edgeRuntime = (globalThis as Record<string, unknown>).EdgeRuntime as
    | { waitUntil?: (p: Promise<unknown>) => void }
    | undefined;

  if (edgeRuntime?.waitUntil) {
    edgeRuntime.waitUntil(promise);
    return Promise.resolve(true);
  }

  return promise;
}

export async function recordRuntimeUsage(
  calls: RuntimeCallMeta[],
  context: LedgerContext,
  env: EnvReader = defaultEnvReader,
): Promise<boolean> {
  if (calls.length === 0) return true;

  const supabaseUrl = env("SUPABASE_URL");
  const serviceRoleKey = env("SUPABASE_SERVICE_ROLE_KEY");

  if (!supabaseUrl || !serviceRoleKey) {
    console.warn(
      "[ai-usage] Ledger skipped: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not configured.",
    );
    return false;
  }

  const rows = calls.map((meta) => buildLedgerRow(meta, context));

  try {
    const response = await fetch(`${supabaseUrl.replace(/\/+$/, "")}/rest/v1/ai_usage`, {
      method: "POST",
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify(rows),
    });

    if (!response.ok) {
      const text = await response.text();
      console.warn(`[ai-usage] Ledger insert failed (${response.status}): ${text.slice(0, 300)}`);
      return false;
    }

    return true;
  } catch (error) {
    console.warn(
      "[ai-usage] Ledger insert error:",
      error instanceof Error ? error.message : error,
    );
    return false;
  }
}
