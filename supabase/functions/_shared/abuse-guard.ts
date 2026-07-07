/**
 * Abuse guard — auth verification + spend-aware rate limiting for the AI
 * edge functions.
 *
 * Threat model: the function URLs are public and the Supabase anon key ships
 * in the client bundle, so without checks anyone can invoke the expensive
 * endpoints directly — burning the BTL key and draining the paid renderers
 * (Z.AI video at $0.20/call, Replicate FLUX). There is no billing wall, so
 * the wall is here:
 *
 *   1. AUTH GATE — the Authorization bearer must belong to a real signed-in
 *      user (verified against Supabase Auth). The bare anon key is rejected.
 *      Side benefit: the verified user id flows into the ai_usage ledger.
 *   2. RATE WINDOWS — fixed windows per verified user and per client IP,
 *      consumed atomically via the consume_rate_limit() Postgres function
 *      (migration 008), so concurrent requests cannot race past the cap.
 *   3. GLOBAL DAILY CAPS — paid renders (video, polish) also consume a
 *      whole-app daily bucket, so many accounts still cannot drain the
 *      balance overnight.
 *
 * Failure posture: the AUTH gate fails closed (an unverifiable caller is
 * rejected). The rate limiter fails OPEN with a loud warning — a database
 * hiccup must degrade to "unmetered for a moment", never to "demo is down".
 * This is hackathon-grade spend protection, not billing-grade metering, and
 * the docs say so plainly.
 */

import { defaultEnvReader, type EnvReader } from "./runtime-client.ts";

export type GuardedFeature = "plan" | "polish" | "video" | "status";

export class GuardError extends Error {
  status: number;
  category: "auth_required" | "rate_limited";
  retryAfterSeconds: number | null;

  constructor(
    message: string,
    status: number,
    category: "auth_required" | "rate_limited",
    retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = "GuardError";
    this.status = status;
    this.category = category;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/* ------------------------------------------------------------------ */
/* Pure helpers (unit-tested)                                          */
/* ------------------------------------------------------------------ */

/** First hop of x-forwarded-for, else x-real-ip, else "unknown". */
export function parseClientIp(headers: Headers | Record<string, string>): string {
  const get = (name: string): string | null => {
    if (typeof (headers as Headers).get === "function") {
      return (headers as Headers).get(name);
    }
    return (headers as Record<string, string>)[name.toLowerCase()] ?? null;
  };

  const forwarded = get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }

  const real = get("x-real-ip")?.trim();
  return real || "unknown";
}

export function utcDateKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export interface GuardLimits {
  enabled: boolean;
  windowSeconds: number;
  perUser: Record<GuardedFeature, number>;
  perIpMultiplier: number;
  /** Whole-app daily caps for the paid renders; 0 disables a cap. */
  dailyCaps: Partial<Record<GuardedFeature, number>>;
}

function envInt(
  env: EnvReader,
  name: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const n = Number(env(name));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function resolveGuardLimits(env: EnvReader = defaultEnvReader): GuardLimits {
  const flag = (env("RATE_LIMIT") || "enabled").toLowerCase();
  return {
    enabled: !["disabled", "off", "false", "0"].includes(flag),
    windowSeconds: envInt(env, "RATE_LIMIT_WINDOW_SECONDS", 60, 3600, 600),
    perUser: {
      plan: envInt(env, "RATE_LIMIT_PLAN_PER_WINDOW", 1, 1000, 10),
      polish: envInt(env, "RATE_LIMIT_POLISH_PER_WINDOW", 1, 1000, 20),
      video: envInt(env, "RATE_LIMIT_VIDEO_PER_WINDOW", 1, 1000, 6),
      status: envInt(env, "RATE_LIMIT_STATUS_PER_WINDOW", 10, 5000, 240),
    },
    // IP buckets are shared behind NATs (campus / office wifi), so the IP
    // ceiling sits above the per-user ceiling instead of equal to it.
    perIpMultiplier: envInt(env, "RATE_LIMIT_IP_MULTIPLIER", 1, 10, 3),
    dailyCaps: {
      video: envInt(env, "VIDEO_DAILY_CAP", 0, 100000, 80),
      polish: envInt(env, "POLISH_DAILY_CAP", 0, 100000, 300),
    },
  };
}

export interface RateBucket {
  bucket: string;
  max: number;
  windowSeconds: number;
  scope: "user" | "ip" | "global";
}

export function buildRateBuckets(
  feature: GuardedFeature,
  userId: string | null,
  ip: string,
  limits: GuardLimits,
  now: Date = new Date(),
): RateBucket[] {
  const buckets: RateBucket[] = [];
  const perUser = limits.perUser[feature];

  if (userId) {
    buckets.push({
      bucket: `${feature}:u:${userId}`,
      max: perUser,
      windowSeconds: limits.windowSeconds,
      scope: "user",
    });
  }

  buckets.push({
    bucket: `${feature}:ip:${ip}`,
    max: perUser * limits.perIpMultiplier,
    windowSeconds: limits.windowSeconds,
    scope: "ip",
  });

  const dailyCap = limits.dailyCaps[feature];
  if (dailyCap && dailyCap > 0) {
    buckets.push({
      bucket: `${feature}:global:${utcDateKey(now)}`,
      max: dailyCap,
      windowSeconds: 86_400,
      scope: "global",
    });
  }

  return buckets;
}

/* ------------------------------------------------------------------ */
/* Auth gate                                                           */
/* ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Verify the caller's bearer token against Supabase Auth and return the
 * user id. The anon key (role "anon", no user) fails this check — which is
 * the point: possession of the public anon key must not unlock spend.
 * REQUIRE_AUTH=disabled turns the gate off (e.g. for an anonymous demo
 * mode), leaving IP rate limits as the only wall.
 */
export async function authenticateRequest(
  req: Request,
  env: EnvReader = defaultEnvReader,
): Promise<{ userId: string | null }> {
  const flag = (env("REQUIRE_AUTH") || "enabled").toLowerCase();
  const required = !["disabled", "off", "false", "0"].includes(flag);
  if (!required) return { userId: null };

  const authorization = req.headers.get("authorization")?.trim() ?? "";
  const token = authorization.replace(/^Bearer\s+/i, "").trim();
  if (!token) {
    throw new GuardError("Sign in to use SketchMotion's AI features.", 401, "auth_required");
  }

  const supabaseUrl = env("SUPABASE_URL");
  const apiKey = env("SUPABASE_ANON_KEY") || env("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !apiKey) {
    // Cannot verify without platform env; fail closed rather than open a
    // spend hole, and say why in the logs.
    console.error("[abuse-guard] SUPABASE_URL / key env missing; rejecting request.");
    throw new GuardError("Authentication is unavailable right now.", 401, "auth_required");
  }

  try {
    const response = await fetch(`${supabaseUrl.replace(/\/+$/, "")}/auth/v1/user`, {
      headers: { apikey: apiKey, Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
      throw new GuardError("Sign in to use SketchMotion's AI features.", 401, "auth_required");
    }

    const body = await response.json();
    const userId =
      isRecord(body) && typeof body.id === "string" && body.id.trim() ? body.id.trim() : null;

    if (!userId) {
      throw new GuardError("Sign in to use SketchMotion's AI features.", 401, "auth_required");
    }

    return { userId };
  } catch (error) {
    if (error instanceof GuardError) throw error;
    // Auth server unreachable: fail closed for spend safety.
    console.error(
      "[abuse-guard] auth verification failed:",
      error instanceof Error ? error.message : error,
    );
    throw new GuardError("Authentication is unavailable right now.", 401, "auth_required");
  }
}

/* ------------------------------------------------------------------ */
/* Rate limiting                                                       */
/* ------------------------------------------------------------------ */

async function consumeBucket(
  bucket: RateBucket,
  env: EnvReader,
): Promise<{ allowed: boolean; retryAfterSeconds: number } | null> {
  const supabaseUrl = env("SUPABASE_URL");
  const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) {
    console.warn("[abuse-guard] rate limiter unavailable (missing service env); failing open.");
    return null;
  }

  try {
    const response = await fetch(
      `${supabaseUrl.replace(/\/+$/, "")}/rest/v1/rpc/consume_rate_limit`,
      {
        method: "POST",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          p_bucket: bucket.bucket,
          p_max: bucket.max,
          p_window_seconds: bucket.windowSeconds,
        }),
      },
    );

    if (!response.ok) {
      console.warn(
        `[abuse-guard] consume_rate_limit ${response.status}; failing open (run migration 008).`,
      );
      return null;
    }

    const body = await response.json();
    const row = Array.isArray(body) ? body[0] : body;
    if (!isRecord(row) || typeof row.allowed !== "boolean") {
      console.warn("[abuse-guard] unexpected limiter payload; failing open.");
      return null;
    }

    return {
      allowed: row.allowed,
      retryAfterSeconds:
        typeof row.retry_after_seconds === "number" && Number.isFinite(row.retry_after_seconds)
          ? Math.max(1, Math.round(row.retry_after_seconds))
          : bucket.windowSeconds,
    };
  } catch (error) {
    console.warn(
      "[abuse-guard] limiter error; failing open:",
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

/**
 * Auth-verify the request, then consume every applicable rate bucket.
 * Throws GuardError(401) for unauthenticated callers and GuardError(429)
 * with a Retry-After hint when any bucket is exhausted.
 */
export async function enforceAbuseGuard(
  req: Request,
  feature: GuardedFeature,
  env: EnvReader = defaultEnvReader,
): Promise<{ userId: string | null; ip: string }> {
  const { userId } = await authenticateRequest(req, env);
  const ip = parseClientIp(req.headers);

  const limits = resolveGuardLimits(env);
  if (!limits.enabled) return { userId, ip };

  for (const bucket of buildRateBuckets(feature, userId, ip, limits)) {
    const outcome = await consumeBucket(bucket, env);
    if (outcome && !outcome.allowed) {
      const scopeMessage =
        bucket.scope === "global"
          ? "SketchMotion's daily budget for this feature is used up — try again tomorrow."
          : "You're doing that too fast — give it a short breather and try again.";
      throw new GuardError(scopeMessage, 429, "rate_limited", outcome.retryAfterSeconds);
    }
  }

  return { userId, ip };
}

/** Map a GuardError to the handler's JSON response shape. */
export function guardErrorResponse(
  error: GuardError,
  corsHeaders: Record<string, string>,
): Response {
  const headers: Record<string, string> = {
    ...corsHeaders,
    "Content-Type": "application/json",
  };
  if (error.retryAfterSeconds != null) {
    headers["Retry-After"] = String(error.retryAfterSeconds);
  }

  return new Response(
    JSON.stringify({
      status: "error",
      error: error.message,
      category: error.category,
      retryAfterSeconds: error.retryAfterSeconds,
    }),
    { status: error.status, headers },
  );
}
