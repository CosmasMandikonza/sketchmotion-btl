-- 007_ai_usage.sql
-- Per-call BTL Runtime telemetry ledger.
--
-- Every runtime call made by an edge function (plan.vision, plan.synthesis,
-- plan.revision, plan.lint, polish.director, polish.verify, video.prompt)
-- records one row here. The client reads this table live to render the
-- board-level Runtime Ledger chip (spend, tokens, cache hits, failovers).
--
-- Writes: service role only (edge functions). Reads: board owners via RLS.

CREATE TABLE IF NOT EXISTS ai_usage (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  board_id UUID REFERENCES boards(id) ON DELETE SET NULL,
  user_id UUID,

  feature TEXT NOT NULL,                -- e.g. plan.vision / plan.synthesis / polish.verify
  tier TEXT NOT NULL,                   -- vision / planning / revision / continuity / prompting / judge
  requested_model TEXT NOT NULL,
  served_model TEXT NOT NULL,
  transport TEXT NOT NULL DEFAULT 'chat', -- chat | responses (which /v1 endpoint served the call)

  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cached_prompt_tokens INTEGER,         -- null when the gateway does not report it

  cost_usd NUMERIC(12, 6),              -- null when the gateway does not report it
  savings_usd NUMERIC(12, 6),           -- null when the gateway does not report it
  cache_status TEXT,                    -- e.g. hit / miss, as reported

  latency_ms INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 1,
  fallback_used BOOLEAN NOT NULL DEFAULT FALSE,
  request_id TEXT,

  success BOOLEAN NOT NULL DEFAULT TRUE,
  error_category TEXT
);

CREATE INDEX IF NOT EXISTS ai_usage_board_created_idx
  ON ai_usage (board_id, created_at DESC);

CREATE INDEX IF NOT EXISTS ai_usage_created_idx
  ON ai_usage (created_at DESC);

ALTER TABLE ai_usage ENABLE ROW LEVEL SECURITY;

-- Board owners can read the ledger for their boards; users can read rows
-- attributed to them. Inserts happen only through the service role, which
-- bypasses RLS, so no INSERT policy is declared for authenticated users.
DROP POLICY IF EXISTS "Users can read usage for their boards" ON ai_usage;
CREATE POLICY "Users can read usage for their boards"
  ON ai_usage FOR SELECT
  TO authenticated
  USING (
    user_id = auth.uid()
    OR board_id IN (SELECT id FROM boards WHERE user_id = auth.uid())
    OR board_id IN (SELECT board_id FROM board_collaborators WHERE user_id = auth.uid())
  );

-- Convenience aggregate for dashboards / demo queries.
CREATE OR REPLACE VIEW ai_usage_board_totals
WITH (security_invoker = true) AS
SELECT
  board_id,
  COUNT(*) AS calls,
  COALESCE(SUM(total_tokens), 0) AS total_tokens,
  COALESCE(SUM(cached_prompt_tokens), 0) AS cached_prompt_tokens,
  SUM(cost_usd) AS cost_usd,
  SUM(savings_usd) AS savings_usd,
  COUNT(*) FILTER (WHERE cache_status ILIKE '%hit%') AS cache_hits,
  COUNT(*) FILTER (WHERE fallback_used) AS fallbacks_used,
  MAX(created_at) AS last_call_at
FROM ai_usage
GROUP BY board_id;
