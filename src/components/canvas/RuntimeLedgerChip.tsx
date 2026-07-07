/**
 * RuntimeLedgerChip — live, verifiable AI-spend chip for the board header.
 *
 * Every AI decision on the board (frame vision, plan synthesis, revision
 * reasoning, continuity lint, polish direction/verification, video prompt
 * compilation) is one BTL Runtime call recorded in the ai_usage table.
 * This chip subscribes to that table in realtime, so during a live demo the
 * judges can watch calls, tokens, cost, and cache hits land as they happen.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { Zap } from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { supabase } from "@/lib/supabase";
import {
  fetchBoardLedger,
  formatTokens,
  formatUsd,
  summarizeLedgerRows,
  type RuntimeLedgerRow,
} from "@/lib/runtime/ledger";

const FEATURE_LABELS: Record<string, string> = {
  "plan.vision": "Frame vision",
  "plan.synthesis": "Plan synthesis",
  "plan.revision": "Revision reasoning",
  "plan.lint": "Continuity lint",
  "polish.director": "Polish director",
  "polish.verify": "Polish verify",
  "video.prompt": "Video prompt",
};

function featureLabel(feature: string): string {
  return FEATURE_LABELS[feature] ?? feature;
}

function timeAgo(iso: string): string {
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.floor(minutes / 60)}h ago`;
}

export function RuntimeLedgerChip({ boardId }: { boardId: string }) {
  const [rows, setRows] = useState<RuntimeLedgerRow[]>([]);
  const [loaded, setLoaded] = useState(false);

  const refresh = useCallback(async () => {
    const next = await fetchBoardLedger(boardId);
    setRows(next);
    setLoaded(true);
  }, [boardId]);

  useEffect(() => {
    refresh();

    // Realtime: new ledger rows appear the moment an edge function records
    // a runtime call. Polling remains as a fallback if realtime is not
    // enabled for the table.
    const channel = supabase
      .channel(`ai-usage-${boardId}`)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "ai_usage",
          filter: `board_id=eq.${boardId}`,
        },
        () => {
          refresh();
        },
      )
      .subscribe();

    const interval = setInterval(refresh, 15_000);

    return () => {
      supabase.removeChannel(channel);
      clearInterval(interval);
    };
  }, [boardId, refresh]);

  const summary = useMemo(() => summarizeLedgerRows(rows), [rows]);

  if (!loaded || rows.length === 0) {
    return null;
  }

  const costLabel =
    summary.costUsd != null ? formatUsd(summary.costUsd) : `${formatTokens(summary.totalTokens)} tok`;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-2.5 py-1 text-xs text-white/90 transition-colors hover:bg-white/20"
          title="BTL Runtime ledger for this board"
        >
          <Zap className="h-3 w-3 text-amber-300" />
          <span className="font-medium">{costLabel}</span>
          <span className="text-white/60">· {summary.calls} calls</span>
          {summary.cacheHits > 0 && (
            <span className="text-emerald-300">· {summary.cacheHits} cached</span>
          )}
          {summary.fallbacksUsed > 0 && (
            <span className="text-sky-300">· {summary.fallbacksUsed} failover</span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 p-0">
        <div className="border-b px-3 py-2">
          <p className="text-sm font-semibold">BTL Runtime ledger</p>
          <p className="text-xs text-muted-foreground">
            {summary.calls} calls · {formatTokens(summary.totalTokens)} tokens
            {summary.cachedPromptTokens > 0 &&
              ` (${formatTokens(summary.cachedPromptTokens)} cached)`}
            {summary.costUsd != null && ` · ${formatUsd(summary.costUsd)} spent`}
            {summary.savingsUsd != null && ` · ${formatUsd(summary.savingsUsd)} saved`}
          </p>
        </div>
        <div className="max-h-72 overflow-y-auto">
          {rows.slice(0, 12).map((row) => (
            <div
              key={row.id}
              className="flex items-center justify-between gap-2 border-b px-3 py-1.5 text-xs last:border-b-0"
            >
              <div className="min-w-0">
                <p className="truncate font-medium">
                  {featureLabel(row.feature)}
                  {row.fallback_used && (
                    <span className="ml-1 rounded bg-sky-100 px-1 text-[10px] text-sky-700">
                      failover
                    </span>
                  )}
                  {row.cache_status?.toLowerCase().includes("hit") && (
                    <span className="ml-1 rounded bg-emerald-100 px-1 text-[10px] text-emerald-700">
                      cache hit
                    </span>
                  )}
                </p>
                <p className="truncate text-muted-foreground">
                  {row.served_model} · {formatTokens(row.total_tokens)} tok ·{" "}
                  {(row.latency_ms / 1000).toFixed(1)}s · {timeAgo(row.created_at)}
                </p>
              </div>
              <span className="shrink-0 font-mono text-muted-foreground">
                {row.cost_usd != null ? formatUsd(Number(row.cost_usd)) : "—"}
              </span>
            </div>
          ))}
        </div>
        <div className="px-3 py-2 text-[10px] text-muted-foreground">
          Every AI decision on this board routes through the BTL Runtime. Cost,
          cache, and failover data come from the gateway&apos;s per-request
          telemetry.
        </div>
      </PopoverContent>
    </Popover>
  );
}
