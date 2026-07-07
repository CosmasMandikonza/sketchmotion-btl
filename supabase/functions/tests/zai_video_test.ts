/**
 * Deno tests for the Z.AI video renderer's pure helpers.
 *   deno test supabase/functions/tests/
 */

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";
import {
  ZAI_IMAGE_MAX_BYTES,
  estimateBase64Bytes,
  mapZaiTaskStatus,
  normalizeZaiImageInput,
  zaiSizeForAspectRatio,
} from "../_shared/zai-video.ts";

Deno.test("image input normalization: url, data url, size guard", () => {
  const url = normalizeZaiImageInput("https://cdn.example.com/frame.png");
  assertEquals(url.kind, "url");

  const dataUrl = normalizeZaiImageInput("data:image/jpeg;base64,QUJDRA==");
  assertEquals(dataUrl.kind, "base64");
  assertEquals(dataUrl.payload, "QUJDRA==");
  assertEquals(dataUrl.approxBytes, 4);

  assert(estimateBase64Bytes("A".repeat(7_200_000)) > ZAI_IMAGE_MAX_BYTES);
});

Deno.test("task status mapping is strict about success", () => {
  const done = mapZaiTaskStatus({
    task_status: "SUCCESS",
    video_result: [{ url: "https://cdn.z.ai/v.mp4" }],
  });
  assertEquals(done.status, "done");
  assertEquals(done.videoUrl, "https://cdn.z.ai/v.mp4");

  assertEquals(mapZaiTaskStatus({ task_status: "SUCCESS", video_result: [] }).status, "failed");
  assertEquals(
    mapZaiTaskStatus({ task_status: "FAIL", error: { message: "policy" } }).message,
    "policy",
  );
  assertEquals(mapZaiTaskStatus({ task_status: "PROCESSING" }).status, "processing");
  assertEquals(mapZaiTaskStatus(null).status, "processing");
});

Deno.test("text-to-video size mapping uses documented sizes only", () => {
  assertEquals(zaiSizeForAspectRatio("16:9"), "1280x720");
  assertEquals(zaiSizeForAspectRatio("9:16"), "720x1280");
  assertEquals(zaiSizeForAspectRatio("21:9"), null);
});
