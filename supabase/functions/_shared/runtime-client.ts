/**
 * BTL Runtime client — SketchMotion's single gateway to every LLM decision.
 *
 * Every "thinking" call in SketchMotion (frame vision, plan synthesis, revision
 * reasoning, continuity lint, video prompt compilation, polish direction and
 * verification) flows through this client to the BTL Runtime
 * (https://api.badtheorylabs.com/v1), an OpenAI-compatible gateway.
 *
 * Design goals:
 *  1. Tiered model routing — each pipeline stage declares a tier; models per
 *     tier are env-configured so cheap models handle cheap work and frontier
 *     models handle synthesis, all behind one base URL.
 *  2. Verifiable telemetry — every call returns a RuntimeCallMeta with tokens,
 *     latency, and any cost / savings / cache signals the gateway exposes via
 *     response headers or extended usage fields. Nothing is invented: fields
 *     the gateway does not report stay null.
 *  3. Resilience — per-model retries with jittered backoff plus model-level
 *     failover (primary tier model -> fallback model) on retryable failures.
 *  4. Environment neutrality — no hard Deno dependency, so the same file runs
 *     in Supabase Edge Functions (Deno), the eval harness (Node + tsx), and
 *     unit tests.
 */

export type RuntimeTier =
  | "vision"
  | "planning"
  | "revision"
  | "continuity"
  | "prompting"
  | "judge";

export interface RuntimeTextPart {
  type: "text";
  text: string;
}

export interface RuntimeImagePart {
  type: "image_url";
  image_url: {
    url: string;
    detail?: "low" | "high" | "auto";
  };
}

export type RuntimeContentPart = RuntimeTextPart | RuntimeImagePart;

export interface RuntimeChatMessage {
  role: "system" | "user" | "assistant";
  content: string | RuntimeContentPart[];
}

export interface RuntimeChatRequest {
  /** Optional explicit model. When omitted, resolved from the tier. */
  model?: string;
  messages: RuntimeChatMessage[];
  response_format?: { type: "json_object" | "text" };
  temperature?: number;
  max_tokens?: number;
}

export interface RuntimeUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Prompt tokens served from gateway/provider cache, when reported. */
  cachedPromptTokens: number | null;
}

export type RuntimeTransport = "chat" | "responses";

export interface RuntimeCallMeta {
  feature: string;
  tier: RuntimeTier;
  requestedModel: string;
  servedModel: string;
  endpoint: string;
  /** Which runtime endpoint served this call. */
  transport: RuntimeTransport;
  /** True when /v1/responses failed and the call fell back to /v1/chat/completions. */
  transportFallback: boolean;
  latencyMs: number;
  attempts: number;
  fallbackUsed: boolean;
  jsonModeDowngraded: boolean;
  usage: RuntimeUsage | null;
  /** USD cost of this call as reported by the gateway, else null. */
  costUsd: number | null;
  /** USD savings (cache/routing) as reported by the gateway, else null. */
  savingsUsd: number | null;
  /** Cache signal as reported by the gateway ("hit" / "miss" / raw), else null. */
  cacheStatus: string | null;
  requestId: string | null;
  costSource: "header" | "body" | null;
  /**
   * Raw x-btl-* / x-runtime-* / cost-candidate headers, preserved verbatim so
   * exact gateway telemetry names can be confirmed against live traffic at
   * kickoff without redeploying.
   */
  rawTelemetryHeaders: Record<string, string>;
}

export interface RuntimeChatSuccess {
  content: string;
  raw: unknown;
  meta: RuntimeCallMeta;
}

export interface RuntimeApiErrorDetails {
  status: number;
  code?: string;
  requestId?: string;
  model: string;
  tier: RuntimeTier;
  baseUrl: string;
  providerMessage: string;
  payload?: unknown;
  attempts: number;
  fallbackUsed: boolean;
}

export class RuntimeApiError extends Error {
  details: RuntimeApiErrorDetails;

  constructor(message: string, details: RuntimeApiErrorDetails) {
    super(message);
    this.name = "RuntimeApiError";
    this.details = details;
  }
}

/* ------------------------------------------------------------------ */
/* Environment                                                         */
/* ------------------------------------------------------------------ */

export type EnvReader = (name: string) => string | undefined;

export const defaultEnvReader: EnvReader = (name) => {
  const g = globalThis as Record<string, unknown>;
  const deno = g.Deno as
    | { env?: { get?: (n: string) => string | undefined } }
    | undefined;
  if (deno?.env?.get) {
    const value = deno.env.get(name);
    if (value !== undefined && value !== null && `${value}`.trim() !== "") {
      return `${value}`.trim();
    }
    return undefined;
  }
  const proc = g.process as { env?: Record<string, string | undefined> } | undefined;
  const value = proc?.env?.[name];
  return value !== undefined && `${value}`.trim() !== "" ? `${value}`.trim() : undefined;
};

export interface RuntimeConfig {
  apiKey: string;
  baseUrl: string;
  defaultModel: string;
  tierModels: Record<RuntimeTier, { primary: string; fallback: string | null }>;
  maxAttemptsPerModel: number;
  timeoutMs: number;
}

const TIER_ENV: Record<RuntimeTier, string> = {
  vision: "BTL_MODEL_VISION",
  planning: "BTL_MODEL_PLANNING",
  revision: "BTL_MODEL_REVISION",
  continuity: "BTL_MODEL_CONTINUITY",
  prompting: "BTL_MODEL_PROMPTING",
  judge: "BTL_MODEL_JUDGE",
};

const DEFAULT_BASE_URL = "https://api.badtheorylabs.com/v1";
/**
 * "btl-2" is the runtime's task-aware smart router. It is the safe default for
 * every tier until explicit per-tier models are pinned from the live catalog
 * at kickoff (see docs/RUNTIME_INTEGRATION.md).
 */
const DEFAULT_MODEL = "btl-2";

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

export function resolveTierModels(
  env: EnvReader,
  defaultModel: string,
): RuntimeConfig["tierModels"] {
  const tiers = Object.keys(TIER_ENV) as RuntimeTier[];
  const result = {} as RuntimeConfig["tierModels"];

  for (const tier of tiers) {
    const primary = env(TIER_ENV[tier]) || defaultModel;
    const fallbackRaw = env(`${TIER_ENV[tier]}_FALLBACK`) || env("BTL_MODEL_FALLBACK");
    const fallback = fallbackRaw && fallbackRaw !== primary ? fallbackRaw : null;
    result[tier] = { primary, fallback };
  }

  return result;
}

export function getRuntimeConfig(env: EnvReader = defaultEnvReader): RuntimeConfig {
  const apiKey = env("BTL_API_KEY");
  if (!apiKey) {
    throw new Error(
      "Missing BTL_API_KEY. Set the BTL Runtime key (issued at hackathon registration) as an edge-function secret.",
    );
  }

  const defaultModel = env("BTL_MODEL_DEFAULT") || DEFAULT_MODEL;

  return {
    apiKey,
    baseUrl: normalizeBaseUrl(env("BTL_API_BASE_URL") || DEFAULT_BASE_URL),
    defaultModel,
    tierModels: resolveTierModels(env, defaultModel),
    maxAttemptsPerModel: clampInt(env("BTL_MAX_ATTEMPTS_PER_MODEL"), 1, 4, 2),
    timeoutMs: clampInt(env("BTL_TIMEOUT_MS"), 5_000, 300_000, 90_000),
  };
}

function clampInt(
  raw: string | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/* ------------------------------------------------------------------ */
/* Telemetry extraction (pure, unit-tested)                            */
/* ------------------------------------------------------------------ */

const COST_HEADER_CANDIDATES = [
  "x-btl-cost",
  "x-btl-cost-usd",
  "x-btl-request-cost",
  "x-runtime-cost",
  "x-request-cost",
  "x-cost-usd",
  "x-total-cost",
];

const SAVINGS_HEADER_CANDIDATES = [
  "x-btl-savings",
  "x-btl-savings-usd",
  "x-btl-saved",
  "x-runtime-savings",
  "x-savings-usd",
];

const CACHE_HEADER_CANDIDATES = [
  "x-btl-cache",
  "x-btl-cache-status",
  "x-runtime-cache",
  "x-cache-status",
  "x-cache",
  "cf-cache-status",
];

const REQUEST_ID_HEADER_CANDIDATES = [
  "x-btl-request-id",
  "x-request-id",
  "x-runtime-request-id",
];

export interface HeaderTelemetry {
  costUsd: number | null;
  savingsUsd: number | null;
  cacheStatus: string | null;
  requestId: string | null;
  raw: Record<string, string>;
}

function parseMoney(value: string | undefined | null): number | null {
  if (value == null) return null;
  const cleaned = `${value}`.replace(/[$,\s]|usd/gi, "");
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/** Accepts a Headers object or a plain lowercase-keyed record (for tests). */
export function extractHeaderTelemetry(
  headers: Headers | Record<string, string>,
): HeaderTelemetry {
  const get = (name: string): string | null => {
    if (typeof (headers as Headers).get === "function") {
      return (headers as Headers).get(name);
    }
    const record = headers as Record<string, string>;
    return record[name.toLowerCase()] ?? null;
  };

  const raw: Record<string, string> = {};
  const collect = (name: string, value: string | null) => {
    if (value != null && value !== "") raw[name.toLowerCase()] = value;
  };

  if (typeof (headers as Headers).forEach === "function") {
    (headers as Headers).forEach((value, key) => {
      const lower = key.toLowerCase();
      if (lower.startsWith("x-btl-") || lower.startsWith("x-runtime-")) {
        raw[lower] = value;
      }
    });
  } else {
    for (const [key, value] of Object.entries(headers as Record<string, string>)) {
      const lower = key.toLowerCase();
      if (lower.startsWith("x-btl-") || lower.startsWith("x-runtime-")) {
        raw[lower] = value;
      }
    }
  }

  let costUsd: number | null = null;
  for (const name of COST_HEADER_CANDIDATES) {
    const value = get(name);
    collect(name, value);
    if (costUsd == null) costUsd = parseMoney(value);
  }

  let savingsUsd: number | null = null;
  for (const name of SAVINGS_HEADER_CANDIDATES) {
    const value = get(name);
    collect(name, value);
    if (savingsUsd == null) savingsUsd = parseMoney(value);
  }

  let cacheStatus: string | null = null;
  for (const name of CACHE_HEADER_CANDIDATES) {
    const value = get(name);
    collect(name, value);
    if (cacheStatus == null && value) cacheStatus = value.toLowerCase();
  }

  let requestId: string | null = null;
  for (const name of REQUEST_ID_HEADER_CANDIDATES) {
    const value = get(name);
    if (requestId == null && value) requestId = value;
  }

  return { costUsd, savingsUsd, cacheStatus, requestId, raw };
}

interface BodyTelemetry {
  usage: RuntimeUsage | null;
  costUsd: number | null;
  savingsUsd: number | null;
  servedModel: string | null;
  requestId: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function asFiniteNumber(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

export function extractBodyTelemetry(body: unknown): BodyTelemetry {
  if (!isRecord(body)) {
    return { usage: null, costUsd: null, savingsUsd: null, servedModel: null, requestId: null };
  }

  const usageRaw = isRecord(body.usage) ? body.usage : null;
  let usage: RuntimeUsage | null = null;

  if (usageRaw) {
    // Chat Completions style (prompt/completion) and Responses style
    // (input/output) are both accepted, since /v1/responses reports usage
    // with the latter names.
    const prompt =
      asFiniteNumber(usageRaw.prompt_tokens) ?? asFiniteNumber(usageRaw.input_tokens) ?? 0;
    const completion =
      asFiniteNumber(usageRaw.completion_tokens) ?? asFiniteNumber(usageRaw.output_tokens) ?? 0;
    const total =
      asFiniteNumber(usageRaw.total_tokens) ?? (prompt + completion > 0 ? prompt + completion : 0);

    const details = isRecord(usageRaw.prompt_tokens_details)
      ? usageRaw.prompt_tokens_details
      : isRecord(usageRaw.input_tokens_details)
        ? usageRaw.input_tokens_details
        : null;
    const cachedPromptTokens =
      asFiniteNumber(details?.cached_tokens) ??
      asFiniteNumber(usageRaw.cached_tokens) ??
      asFiniteNumber(usageRaw.cache_read_input_tokens) ??
      null;

    if (prompt > 0 || completion > 0 || total > 0 || cachedPromptTokens != null) {
      usage = {
        promptTokens: prompt,
        completionTokens: completion,
        totalTokens: total,
        cachedPromptTokens,
      };
    }
  }

  const costUsd =
    asFiniteNumber(usageRaw?.cost_usd) ??
    asFiniteNumber(usageRaw?.cost) ??
    asFiniteNumber(usageRaw?.total_cost_usd) ??
    asFiniteNumber(usageRaw?.total_cost) ??
    asFiniteNumber(body.cost_usd) ??
    asFiniteNumber(body.cost) ??
    null;

  const savingsUsd =
    asFiniteNumber(usageRaw?.savings_usd) ??
    asFiniteNumber(usageRaw?.savings) ??
    asFiniteNumber(body.savings_usd) ??
    asFiniteNumber(body.savings) ??
    null;

  const servedModel = typeof body.model === "string" && body.model.trim() ? body.model.trim() : null;
  const requestId =
    typeof body.id === "string" && body.id.trim()
      ? body.id.trim()
      : typeof body.request_id === "string" && body.request_id.trim()
        ? body.request_id.trim()
        : null;

  return { usage, costUsd, savingsUsd, servedModel, requestId };
}

/**
 * Extract assistant text content and clean common wrapper noise
 * (markdown fences, reasoning tags) before JSON parsing.
 * Handles both string content and parts-array content — heterogeneous
 * providers behind a router return either shape.
 */
export function extractMessageContent(body: unknown): string {
  if (!isRecord(body)) {
    throw new Error("Runtime response was not an object");
  }
  const choices = Array.isArray(body.choices) ? body.choices : [];
  const first = isRecord(choices[0]) ? choices[0] : null;
  const message = first && isRecord(first.message) ? first.message : null;
  const content = message?.content;

  if (typeof content === "string" && content.trim()) {
    return cleanModelText(content);
  }

  if (Array.isArray(content)) {
    const text = content
      .map((part) => {
        if (typeof part === "string") return part;
        if (isRecord(part) && typeof part.text === "string") return part.text;
        return "";
      })
      .join("")
      .trim();
    if (text) return cleanModelText(text);
  }

  throw new Error("Runtime response did not include assistant text content");
}

/* ---------------- /v1/responses translation ---------------- */

/**
 * Translate chat messages into the Responses API `input` shape.
 * Returns null when messages contain images — the responses transport is
 * used only for text-only features, so image shape drift cannot bite.
 */
export function messagesAsResponsesInput(
  messages: RuntimeChatMessage[],
): Array<{ role: string; content: Array<{ type: "input_text"; text: string }> }> | null {
  const input: Array<{ role: string; content: Array<{ type: "input_text"; text: string }> }> = [];

  for (const message of messages) {
    if (typeof message.content === "string") {
      input.push({
        role: message.role,
        content: [{ type: "input_text", text: message.content }],
      });
      continue;
    }
    // Any non-text part (images) disqualifies the responses transport.
    if (message.content.some((part) => part.type !== "text")) {
      return null;
    }
    input.push({
      role: message.role,
      content: message.content.map((part) => ({
        type: "input_text" as const,
        text: (part as RuntimeTextPart).text,
      })),
    });
  }

  return input;
}

/** Extract assistant text from a /v1/responses payload. */
export function extractResponsesText(body: unknown): string {
  if (!isRecord(body)) {
    throw new Error("Runtime responses payload was not an object");
  }

  if (typeof body.output_text === "string" && body.output_text.trim()) {
    return cleanModelText(body.output_text);
  }

  const output = Array.isArray(body.output) ? body.output : [];
  const pieces: string[] = [];
  for (const item of output) {
    if (!isRecord(item)) continue;
    if (item.type !== undefined && item.type !== "message") continue;
    const content = Array.isArray(item.content) ? item.content : [];
    for (const part of content) {
      if (isRecord(part) && typeof part.text === "string") {
        pieces.push(part.text);
      }
    }
  }

  const text = pieces.join("").trim();
  if (!text) {
    throw new Error("Runtime responses payload did not include output text");
  }
  return cleanModelText(text);
}

/** Parse a Retry-After header (seconds) into a capped delay in ms. */
export function parseRetryAfterMs(value: string | null | undefined, capMs = 8000): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.min(capMs, Math.round(seconds * 1000));
}

export function cleanModelText(text: string): string {
  let cleaned = text
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/<\|begin_of_box\|>/g, "")
    .replace(/<\|end_of_box\|>/g, "")
    .trim();

  const fenceMatch = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  return cleaned;
}

/** Best-effort JSON extraction: parse directly, else widest {...} slice. */
export function parseJsonLoose(text: string): unknown {
  const cleaned = cleanModelText(text);
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Retry / failover classification                                     */
/* ------------------------------------------------------------------ */

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** Model-not-found style failures should try the tier's fallback model. */
export function isModelFallbackEligible(status: number, message: string): boolean {
  if (isRetryableStatus(status)) return true;
  const lower = message.toLowerCase();
  return (
    (status === 404 || status === 400) &&
    lower.includes("model") &&
    (lower.includes("not found") ||
      lower.includes("unknown") ||
      lower.includes("does not exist") ||
      lower.includes("invalid") ||
      lower.includes("unavailable"))
  );
}

function isResponseFormatRejection(status: number, message: string): boolean {
  if (status !== 400) return false;
  const lower = message.toLowerCase();
  return lower.includes("response_format") || lower.includes("json_object");
}

function retryDelayMs(attempt: number): number {
  const base = Math.min(2_400, 420 * 2 ** attempt);
  return base + Math.floor(Math.random() * 200);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ------------------------------------------------------------------ */
/* Core call                                                           */
/* ------------------------------------------------------------------ */

export interface RuntimeCallOptions {
  tier: RuntimeTier;
  feature: string;
  env?: EnvReader;
  /** Override config (tests / evals). */
  config?: RuntimeConfig;
  /**
   * Preferred runtime endpoint. "responses" uses /v1/responses for text-only
   * requests and falls back to /v1/chat/completions automatically on any
   * failure or when messages contain images. Default: "chat".
   */
  transport?: RuntimeTransport;
  signal?: AbortSignal;
}

interface AttemptOutcome {
  ok: boolean;
  status: number;
  message: string;
  payload?: unknown;
  requestId?: string;
}

/**
 * Non-streaming completion through the BTL Runtime with tier-based model
 * resolution, per-model retries, model failover, endpoint-transport fallback
 * (/v1/responses -> /v1/chat/completions), and telemetry capture.
 */
export async function runtimeChat(
  request: RuntimeChatRequest,
  options: RuntimeCallOptions,
): Promise<RuntimeChatSuccess> {
  const config = options.config ?? getRuntimeConfig(options.env);
  const tierModels = config.tierModels[options.tier];
  const modelChain = request.model
    ? [request.model]
    : [tierModels.primary, ...(tierModels.fallback ? [tierModels.fallback] : [])];

  // /v1/responses is only attempted for text-only messages; image parts
  // route straight to chat/completions where the shape is settled.
  const responsesInput =
    options.transport === "responses" ? messagesAsResponsesInput(request.messages) : null;
  let transport: RuntimeTransport = responsesInput ? "responses" : "chat";
  let transportFallback = false;

  const startedAt = Date.now();
  let attempts = 0;
  let lastOutcome: AttemptOutcome | null = null;
  let jsonModeDowngraded = false;

  for (let modelIndex = 0; modelIndex < modelChain.length; modelIndex += 1) {
    const model = modelChain[modelIndex];
    let dropResponseFormat = false;

    for (let attempt = 0; attempt < config.maxAttemptsPerModel; attempt += 1) {
      attempts += 1;

      let url: string;
      let body: Record<string, unknown>;

      if (transport === "responses" && responsesInput) {
        url = `${config.baseUrl}/responses`;
        body = {
          model,
          input: responsesInput,
          temperature: request.temperature ?? 0.3,
        };
        if (request.max_tokens != null) body.max_output_tokens = request.max_tokens;
        if (request.response_format && !dropResponseFormat) {
          body.text = { format: { type: request.response_format.type } };
        }
      } else {
        url = `${config.baseUrl}/chat/completions`;
        body = {
          model,
          messages: request.messages,
          temperature: request.temperature ?? 0.3,
          stream: false,
        };
        if (request.max_tokens != null) body.max_tokens = request.max_tokens;
        if (request.response_format && !dropResponseFormat) {
          body.response_format = request.response_format;
        }
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), config.timeoutMs);
      const externalAbort = () => controller.abort();
      options.signal?.addEventListener("abort", externalAbort, { once: true });

      let response: Response | null = null;
      let networkErrorMessage: string | null = null;

      try {
        response = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (error) {
        networkErrorMessage =
          error instanceof Error ? error.message : "Network request failed";
      } finally {
        clearTimeout(timeout);
        options.signal?.removeEventListener("abort", externalAbort);
      }

      if (networkErrorMessage != null || response == null) {
        if (transport === "responses") {
          // Endpoint-level fallback: retry immediately on chat/completions.
          transport = "chat";
          transportFallback = true;
          continue;
        }
        lastOutcome = {
          ok: false,
          status: 503,
          message: networkErrorMessage ?? "No response from runtime",
        };
        if (attempt < config.maxAttemptsPerModel - 1) {
          await sleep(retryDelayMs(attempt));
          continue;
        }
        break; // move to fallback model
      }

      if (response.ok) {
        // A 200 can still be malformed (invalid JSON, error-shaped body,
        // missing content). Treat parse failures as retryable outcomes
        // instead of letting them escape the retry/failover loop.
        try {
          const payload = await response.json();
          const headerTel = extractHeaderTelemetry(response.headers);
          const bodyTel = extractBodyTelemetry(payload);
          const content =
            transport === "responses"
              ? extractResponsesText(payload)
              : extractMessageContent(payload);

          const costUsd = headerTel.costUsd ?? bodyTel.costUsd;
          if (costUsd == null) {
            // Diagnostic: the gateway's dashboard shows per-request cost,
            // so when none of our candidate fields matched, log what the
            // gateway actually sent so the mapping can be fixed from logs.
            console.warn(
              "[runtime] cost not found in known fields; telemetry headers:",
              JSON.stringify(headerTel.raw),
            );
          }
          const meta: RuntimeCallMeta = {
            feature: options.feature,
            tier: options.tier,
            requestedModel: model,
            servedModel: bodyTel.servedModel ?? model,
            endpoint: config.baseUrl,
            transport,
            transportFallback,
            latencyMs: Date.now() - startedAt,
            attempts,
            fallbackUsed: modelIndex > 0,
            jsonModeDowngraded,
            usage: bodyTel.usage,
            costUsd,
            savingsUsd: headerTel.savingsUsd ?? bodyTel.savingsUsd,
            cacheStatus: headerTel.cacheStatus,
            requestId: headerTel.requestId ?? bodyTel.requestId,
            costSource:
              headerTel.costUsd != null ? "header" : bodyTel.costUsd != null ? "body" : null,
            rawTelemetryHeaders: headerTel.raw,
          };

          return { content, raw: payload, meta };
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "Unparseable success response";
          if (transport === "responses") {
            transport = "chat";
            transportFallback = true;
            continue;
          }
          lastOutcome = { ok: false, status: 502, message };
          if (attempt < config.maxAttemptsPerModel - 1) {
            await sleep(retryDelayMs(attempt));
            continue;
          }
          break;
        }
      }

      const errorText = await response.text();
      const payload = parseJsonLoose(errorText);
      const message = extractErrorMessage(payload, errorText);
      const headerTel = extractHeaderTelemetry(response.headers);

      lastOutcome = {
        ok: false,
        status: response.status,
        message,
        payload,
        requestId: headerTel.requestId ?? undefined,
      };

      if (transport === "responses") {
        // Any /v1/responses failure (404 route missing, model unsupported,
        // schema rejection) falls back to chat/completions without spending
        // the model's retry budget on the endpoint question.
        transport = "chat";
        transportFallback = true;
        continue;
      }

      if (isResponseFormatRejection(response.status, message) && !dropResponseFormat) {
        // Model rejected structured-output mode; retry once in text mode and
        // let parseJsonLoose recover the JSON.
        dropResponseFormat = true;
        jsonModeDowngraded = true;
        continue;
      }

      if (isRetryableStatus(response.status) && attempt < config.maxAttemptsPerModel - 1) {
        const retryAfter =
          response.status === 429 ? parseRetryAfterMs(response.headers.get("retry-after")) : null;
        await sleep(Math.max(retryAfter ?? 0, retryDelayMs(attempt)));
        continue;
      }

      break; // give this model up
    }

    const canFallback =
      modelIndex < modelChain.length - 1 &&
      lastOutcome != null &&
      isModelFallbackEligible(lastOutcome.status, lastOutcome.message);

    if (!canFallback) break;
  }

  const outcome = lastOutcome ?? { ok: false, status: 500, message: "Runtime call failed" };
  throw new RuntimeApiError(`BTL runtime request failed (${outcome.status})`, {
    status: outcome.status,
    requestId: outcome.requestId,
    model: modelChain[modelChain.length - 1],
    tier: options.tier,
    baseUrl: config.baseUrl,
    providerMessage: outcome.message,
    payload: outcome.payload,
    attempts,
    fallbackUsed: modelChain.length > 1,
    code: extractErrorCode(outcome.payload),
  });
}

function extractErrorMessage(payload: unknown, fallback: string): string {
  if (isRecord(payload)) {
    const nested = isRecord(payload.error) ? payload.error : null;
    const candidates = [nested?.message, payload.message, payload.error];
    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    }
  }
  return fallback.trim() || "Runtime call failed";
}

function extractErrorCode(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const nested = isRecord(payload.error) ? payload.error : null;
  const code = nested?.code ?? payload.code;
  if (typeof code === "string" && code.trim()) return code.trim();
  if (typeof code === "number" && Number.isFinite(code)) return String(code);
  return undefined;
}

/* ------------------------------------------------------------------ */
/* Streaming                                                           */
/* ------------------------------------------------------------------ */

export interface RuntimeStreamOptions extends RuntimeCallOptions {
  onDelta?: (textDelta: string) => void;
}

/**
 * Streaming chat completion (SSE). Falls back to a plain streamed request if
 * the gateway rejects `stream_options`, and surfaces the same RuntimeCallMeta
 * shape as the non-streaming path (usage arrives in the final chunk when the
 * gateway supports `include_usage`).
 */
export async function runtimeChatStream(
  request: RuntimeChatRequest,
  options: RuntimeStreamOptions,
): Promise<RuntimeChatSuccess> {
  const config = options.config ?? getRuntimeConfig(options.env);
  const model = request.model ?? config.tierModels[options.tier].primary;
  const startedAt = Date.now();

  const attempt = async (includeUsageOption: boolean): Promise<Response> => {
    const body: Record<string, unknown> = {
      model,
      messages: request.messages,
      temperature: request.temperature ?? 0.3,
      stream: true,
    };
    if (request.max_tokens != null) body.max_tokens = request.max_tokens;
    if (request.response_format) body.response_format = request.response_format;
    if (includeUsageOption) body.stream_options = { include_usage: true };

    return fetch(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: options.signal,
    });
  };

  let response = await attempt(true);
  if (!response.ok) {
    const text = await response.text();
    const message = extractErrorMessage(parseJsonLoose(text), text);
    if (response.status === 400 && message.toLowerCase().includes("stream_options")) {
      response = await attempt(false);
    } else {
      throw new RuntimeApiError(`BTL runtime stream failed (${response.status})`, {
        status: response.status,
        model,
        tier: options.tier,
        baseUrl: config.baseUrl,
        providerMessage: message,
        attempts: 1,
        fallbackUsed: false,
      });
    }
  }

  if (!response.ok || !response.body) {
    const text = response.body ? await response.text() : "Empty stream body";
    throw new RuntimeApiError(`BTL runtime stream failed (${response.status})`, {
      status: response.status,
      model,
      tier: options.tier,
      baseUrl: config.baseUrl,
      providerMessage: extractErrorMessage(parseJsonLoose(text), text),
      attempts: 1,
      fallbackUsed: false,
    });
  }

  const headerTel = extractHeaderTelemetry(response.headers);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  let buffer = "";
  let text = "";
  let finalUsagePayload: unknown = null;
  let servedModel: string | null = null;

  const processLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const data = trimmed.slice(5).trim();
    if (!data || data === "[DONE]") return;
    const chunk = parseJsonLoose(data);
    if (!isRecord(chunk)) return;
    if (typeof chunk.model === "string" && chunk.model.trim()) {
      servedModel = chunk.model.trim();
    }
    if (isRecord(chunk.usage)) {
      finalUsagePayload = { usage: chunk.usage, model: chunk.model, id: chunk.id };
    }
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    const first = isRecord(choices[0]) ? choices[0] : null;
    const delta = first && isRecord(first.delta) ? first.delta : null;
    const piece = delta?.content;
    if (typeof piece === "string" && piece) {
      text += piece;
      options.onDelta?.(piece);
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) processLine(line);
  }
  if (buffer) processLine(buffer);

  const bodyTel = extractBodyTelemetry(finalUsagePayload);
  const costUsd = headerTel.costUsd ?? bodyTel.costUsd;

  return {
    content: cleanModelText(text),
    raw: finalUsagePayload,
    meta: {
      feature: options.feature,
      tier: options.tier,
      requestedModel: model,
      servedModel: servedModel ?? model,
      endpoint: config.baseUrl,
      transport: "chat",
      transportFallback: false,
      latencyMs: Date.now() - startedAt,
      attempts: 1,
      fallbackUsed: false,
      jsonModeDowngraded: false,
      usage: bodyTel.usage,
      costUsd,
      savingsUsd: headerTel.savingsUsd ?? bodyTel.savingsUsd,
      cacheStatus: headerTel.cacheStatus,
      requestId: headerTel.requestId ?? bodyTel.requestId,
      costSource:
        headerTel.costUsd != null ? "header" : bodyTel.costUsd != null ? "body" : null,
      rawTelemetryHeaders: headerTel.raw,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Aggregation                                                         */
/* ------------------------------------------------------------------ */

export interface RuntimeTotals {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens: number;
  /** Sum of reported costs; null when no call reported cost. */
  costUsd: number | null;
  savingsUsd: number | null;
  cacheHits: number;
  latencyMs: number;
  fallbacksUsed: number;
  byFeature: Record<
    string,
    { calls: number; totalTokens: number; costUsd: number | null; latencyMs: number }
  >;
}

export function summarizeRuntimeCalls(calls: RuntimeCallMeta[]): RuntimeTotals {
  const totals: RuntimeTotals = {
    calls: calls.length,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedPromptTokens: 0,
    costUsd: null,
    savingsUsd: null,
    cacheHits: 0,
    latencyMs: 0,
    fallbacksUsed: 0,
    byFeature: {},
  };

  for (const call of calls) {
    totals.promptTokens += call.usage?.promptTokens ?? 0;
    totals.completionTokens += call.usage?.completionTokens ?? 0;
    totals.totalTokens += call.usage?.totalTokens ?? 0;
    totals.cachedPromptTokens += call.usage?.cachedPromptTokens ?? 0;
    totals.latencyMs += call.latencyMs;
    if (call.fallbackUsed) totals.fallbacksUsed += 1;
    if (call.cacheStatus && call.cacheStatus.includes("hit")) totals.cacheHits += 1;

    if (call.costUsd != null) {
      totals.costUsd = (totals.costUsd ?? 0) + call.costUsd;
    }
    if (call.savingsUsd != null) {
      totals.savingsUsd = (totals.savingsUsd ?? 0) + call.savingsUsd;
    }

    const bucket = (totals.byFeature[call.feature] ??= {
      calls: 0,
      totalTokens: 0,
      costUsd: null,
      latencyMs: 0,
    });
    bucket.calls += 1;
    bucket.totalTokens += call.usage?.totalTokens ?? 0;
    bucket.latencyMs += call.latencyMs;
    if (call.costUsd != null) bucket.costUsd = (bucket.costUsd ?? 0) + call.costUsd;
  }

  return totals;
}
