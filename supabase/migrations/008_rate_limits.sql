-- 008_rate_limits.sql
-- Abuse / spend protection for the AI edge functions.
--
-- SketchMotion has no billing wall, but its renders cost real money
-- (Z.AI video, Replicate FLUX) and its reasoning burns the BTL key.
-- Edge functions enforce fixed-window rate limits through the atomic
-- counter below: per verified user, per client IP, and a global daily
-- cap on paid renders. Only the service role may consume the counter.

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket TEXT PRIMARY KEY,           -- e.g. video:u:<uuid> / plan:ip:<ip> / video:global:2026-07-05
  window_start TIMESTAMPTZ NOT NULL DEFAULT now(),
  count INTEGER NOT NULL DEFAULT 0
);

ALTER TABLE rate_limits ENABLE ROW LEVEL SECURITY;
-- No policies on purpose: only the service role (which bypasses RLS)
-- touches this table, via the function below.

-- Atomically consume one unit from a fixed window. Expired windows reset.
-- Returns whether the request is allowed, the current count, and how many
-- seconds until the window resets (for Retry-After headers).
CREATE OR REPLACE FUNCTION consume_rate_limit(
  p_bucket TEXT,
  p_max INTEGER,
  p_window_seconds INTEGER
)
RETURNS TABLE (allowed BOOLEAN, current_count INTEGER, retry_after_seconds INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_row rate_limits;
BEGIN
  INSERT INTO rate_limits AS rl (bucket, window_start, count)
  VALUES (p_bucket, v_now, 1)
  ON CONFLICT (bucket) DO UPDATE SET
    count = CASE
      WHEN rl.window_start <= v_now - make_interval(secs => p_window_seconds) THEN 1
      ELSE rl.count + 1
    END,
    window_start = CASE
      WHEN rl.window_start <= v_now - make_interval(secs => p_window_seconds) THEN v_now
      ELSE rl.window_start
    END
  RETURNING * INTO v_row;

  allowed := v_row.count <= p_max;
  current_count := v_row.count;
  retry_after_seconds := GREATEST(
    0,
    CEIL(EXTRACT(EPOCH FROM (v_row.window_start + make_interval(secs => p_window_seconds) - v_now)))::INTEGER
  );
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION consume_rate_limit(TEXT, INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION consume_rate_limit(TEXT, INTEGER, INTEGER) FROM anon;
REVOKE ALL ON FUNCTION consume_rate_limit(TEXT, INTEGER, INTEGER) FROM authenticated;
GRANT EXECUTE ON FUNCTION consume_rate_limit(TEXT, INTEGER, INTEGER) TO service_role;

-- Bucket rows are ~60 bytes each and self-reset in place; a periodic
-- DELETE FROM rate_limits WHERE window_start < now() - interval '2 days'
-- can be scheduled later if desired.
