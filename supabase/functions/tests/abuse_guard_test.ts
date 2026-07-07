/**
 * Deno tests for the abuse guard's pure helpers.
 *   deno test supabase/functions/tests/
 */

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";
import {
  buildRateBuckets,
  parseClientIp,
  resolveGuardLimits,
  utcDateKey,
} from "../_shared/abuse-guard.ts";

Deno.test("client ip parsing", () => {
  assertEquals(
    parseClientIp(new Headers({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" })),
    "203.0.113.9",
  );
  assertEquals(parseClientIp(new Headers({ "x-real-ip": "198.51.100.4" })), "198.51.100.4");
  assertEquals(parseClientIp(new Headers()), "unknown");
});

Deno.test("rate buckets: user + ip + global daily for paid renders", () => {
  const env = (name: string) =>
    ({
      RATE_LIMIT_VIDEO_PER_WINDOW: "4",
      RATE_LIMIT_IP_MULTIPLIER: "2",
      VIDEO_DAILY_CAP: "50",
    })[name];
  const limits = resolveGuardLimits(env);
  const now = new Date("2026-07-05T12:00:00Z");

  const buckets = buildRateBuckets("video", "user-123", "203.0.113.9", limits, now);
  assertEquals(buckets.length, 3);
  assertEquals(buckets[0].bucket, "video:u:user-123");
  assertEquals(buckets[1].max, 8);
  assertEquals(buckets[2].bucket, `video:global:${utcDateKey(now)}`);
  assertEquals(buckets[2].windowSeconds, 86_400);

  const anonPlan = buildRateBuckets("plan", null, "203.0.113.9", limits, now);
  assertEquals(anonPlan.length, 1);
  assertEquals(anonPlan[0].scope, "ip");
});

Deno.test("RATE_LIMIT=disabled turns the limiter off", () => {
  const limits = resolveGuardLimits((name) => (name === "RATE_LIMIT" ? "disabled" : undefined));
  assert(!limits.enabled);
});
