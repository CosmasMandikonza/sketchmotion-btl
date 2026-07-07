/**
 * Runtime ledger (client) — reads the ai_usage table that edge functions
 * populate with per-call BTL Runtime telemetry, and aggregates it for the
 * board-level Runtime Ledger chip.
 */

import { supabase } from "@/lib/supabase";

export interface RuntimeLedgerRow {
  id: string;
  created_at: string;
  board_id: string | null;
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
  success: boolean;
}

export interface RuntimeLedgerSummary {
  calls: number;
  totalTokens: number;
  cachedPromptTokens: number;
  /** null when the gateway has not reported cost on any call yet. */
  costUsd: number | null;
  savingsUsd: number | null;
  cacheHits: number;
  fallbacksUsed: number;
  byFeature: Record<string, { calls: number; totalTokens: number; costUsd: number | null }>;
}

export function summarizeLedgerRows(rows: RuntimeLedgerRow[]): RuntimeLedgerSummary {
  const summary: RuntimeLedgerSummary = {
    calls: rows.length,
    totalTokens: 0,
    cachedPromptTokens: 0,
    costUsd: null,
    savingsUsd: null,
    cacheHits: 0,
    fallbacksUsed: 0,
    byFeature: {},
  };

  for (const row of rows) {
    summary.totalTokens += row.total_tokens ?? 0;
    summary.cachedPromptTokens += row.cached_prompt_tokens ?? 0;
    if (row.cost_usd != null) summary.costUsd = (summary.costUsd ?? 0) + Number(row.cost_usd);
    if (row.savings_usd != null) {
      summary.savingsUsd = (summary.savingsUsd ?? 0) + Number(row.savings_usd);
    }
    if (row.cache_status && row.cache_status.toLowerCase().includes("hit")) {
      summary.cacheHits += 1;
    }
    if (row.fallback_used) summary.fallbacksUsed += 1;

    const bucket = (summary.byFeature[row.feature] ??= {
      calls: 0,
      totalTokens: 0,
      costUsd: null,
    });
    bucket.calls += 1;
    bucket.totalTokens += row.total_tokens ?? 0;
    if (row.cost_usd != null) bucket.costUsd = (bucket.costUsd ?? 0) + Number(row.cost_usd);
  }

  return summary;
}

export function formatUsd(value: number | null): string {
  if (value == null) return "—";
  if (value === 0) return "$0";
  if (value > 0 && value < 0.0001) return "<$0.0001";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  if (value < 1) return `$${value.toFixed(3)}`;
  return `$${value.toFixed(2)}`;
}

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return `${value}`;
}

export async function fetchBoardLedger(
  boardId: string,
  limit = 100,
): Promise<RuntimeLedgerRow[]> {
  const { data, error } = await supabase
    .from("ai_usage")
    .select(
      "id, created_at, board_id, feature, tier, requested_model, served_model, transport, prompt_tokens, completion_tokens, total_tokens, cached_prompt_tokens, cost_usd, savings_usd, cache_status, latency_ms, attempts, fallback_used, success",
    )
    .eq("board_id", boardId)
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) {
    console.warn("[runtime-ledger] fetch failed:", error.message);
    return [];
  }

  return (data ?? []) as RuntimeLedgerRow[];
}
