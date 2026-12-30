import { normalizeHttpBaseUrl } from "@tokusatsu/shared";
import {
  AutomaticAiDeferredError,
  automaticBackgroundAiEnabled,
} from "./background-ai-guard.js";

export type FillerApiResponse = {
  kind?: string;
  executedKind?: string;
  skipped?: string;
  stopped?: boolean;
  quotaState?: "normal" | "degraded" | "stopped";
  quotaResetAt?: string;
  processed?: number;
  failed?: number;
  splits?: number;
  requests?: number;
  interrupted?: boolean;
  details?: Record<string, unknown>;
};

export const DEFAULT_AI_FILLER_WORKER_CONCURRENCY = 3;
export const MAX_AI_FILLER_WORKER_CONCURRENCY = 3;
export const DEFAULT_AI_FILLER_WORKER_RPM = 9;
export const MAX_AI_FILLER_WORKER_RPM = 9;
export const DEFAULT_AI_FILLER_MAX_BATCHES_PER_CYCLE = 6;
export const DEFAULT_AI_FILLER_TRANSPORT_RETRY_BASE_MS = 5_000;
export const DEFAULT_AI_FILLER_TRANSPORT_RETRY_MAX_MS = 60_000;

export function resolveAiFillerTransportBackoffMs(
  consecutiveFailures: number,
  env: Record<string, string | undefined> = process.env,
): number {
  const rawBase = Number(env.AI_FILLER_TRANSPORT_RETRY_BASE_MS);
  const baseMs = Number.isFinite(rawBase)
    ? Math.max(1_000, Math.min(60_000, Math.floor(rawBase)))
    : DEFAULT_AI_FILLER_TRANSPORT_RETRY_BASE_MS;
  const rawMax = Number(env.AI_FILLER_TRANSPORT_RETRY_MAX_MS);
  const maxMs = Math.max(
    baseMs,
    Number.isFinite(rawMax)
      ? Math.max(1_000, Math.min(300_000, Math.floor(rawMax)))
      : DEFAULT_AI_FILLER_TRANSPORT_RETRY_MAX_MS,
  );
  const exponent = Math.max(0, Math.min(6, Math.floor(consecutiveFailures) - 1));
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

export function resolveAiFillerWorkerConfig(
  env: Record<string, string | undefined> = process.env,
) {
  const parsePosInt = (name: string, fallback: number, max: number) => {
    const parsed = Number(env[name]);
    const valid =
      Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
    return Math.min(valid, max);
  };
  return {
    concurrency: parsePosInt(
      "AI_FILLER_CONCURRENCY",
      DEFAULT_AI_FILLER_WORKER_CONCURRENCY,
      MAX_AI_FILLER_WORKER_CONCURRENCY,
    ),
    rpm: parsePosInt(
      "AI_FILLER_RPM",
      DEFAULT_AI_FILLER_WORKER_RPM,
      MAX_AI_FILLER_WORKER_RPM,
    ),
    maxBatchesPerCycle: parsePosInt(
      "AI_FILLER_MAX_BATCHES_PER_CYCLE",
      DEFAULT_AI_FILLER_MAX_BATCHES_PER_CYCLE,
      12,
    ),
  };
}

export function aiFillerWorkerEnabled(
  env: Record<string, string | undefined> = process.env,
) {
  const egressOff = env.AI_EGRESS_DISABLED?.trim().toLowerCase();
  if (egressOff === "true" || egressOff === "1" || egressOff === "on")
    return false;
  const bgOff = env.AI_BACKGROUND_DISABLED?.trim().toLowerCase();
  if (bgOff === "true" || bgOff === "1" || bgOff === "on") return false;
  const raw = env.AI_FILLER_ENABLED?.trim().toLowerCase();
  if (raw === "false" || raw === "0" || raw === "off") return false;
  return automaticBackgroundAiEnabled();
}

let fillerPausedUntilMs = 0;
let fillerPauseReason = "";
let consecutiveTransportFailures = 0;

export function resetAiFillerPauseForTests() {
  fillerPausedUntilMs = 0;
  fillerPauseReason = "";
  consecutiveTransportFailures = 0;
}

export function aiFillerPauseState(now = Date.now()) {
  if (fillerPausedUntilMs <= now) return null;
  return {
    reason: fillerPauseReason,
    retryAt: new Date(fillerPausedUntilMs).toISOString(),
  };
}

function parsePauseUntil(
  resetAt: string | undefined,
  fallbackMs: number,
  now: number,
) {
  if (resetAt) {
    const parsed = Date.parse(resetAt);
    if (Number.isFinite(parsed) && parsed > now) {
      // Cap sleep to 24h + 1m so a malformed future date cannot permanently stall.
      return Math.min(parsed + 5_000, now + 86_460_000);
    }
  }
  return now + fallbackMs;
}

export async function processAiFiller(
  options: {
    fetcher?: typeof fetch;
    now?: () => number;
    kind?:
      | "auto"
      | "backfill"
      | "deep_analysis"
      | "duplicate_detection"
      | "market_content";
    maxBatches?: number;
    foregroundActive?: boolean;
    freshPendingCount?: number;
  } = {},
) {
  const nowFn = options.now ?? Date.now;
  const now = nowFn();

  if (!aiFillerWorkerEnabled()) {
    return { skipped: "ai_filler_disabled" } as const;
  }

  if (options.foregroundActive) {
    return {
      skipped: "foreground_preempted",
      deferred: true,
    } as const;
  }

  if (
    typeof options.freshPendingCount === "number" &&
    options.freshPendingCount >= 50
  ) {
    return {
      skipped: "fresh_surge_pause_backlog",
      deferred: true,
    } as const;
  }

  if (fillerPausedUntilMs > now) {
    return {
      skipped: fillerPauseReason || "ai_filler_paused",
      deferred: true,
      retryAfter: new Date(fillerPausedUntilMs).toISOString(),
    } as const;
  }

  const token = process.env.AI_INTERNAL_TOKEN?.trim();
  if (!token) {
    return { skipped: "ai_internal_token_not_configured" } as const;
  }

  const apiBase = normalizeHttpBaseUrl(process.env.API_INTERNAL_URL);
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = Math.max(
    60_000,
    Math.min(
      Number(process.env.AI_GATEWAY_CLIENT_TIMEOUT_MS ?? 360_000),
      420_000,
    ),
  );

  const configuredMaxBatches = Number(
    process.env.AI_FILLER_MAX_BATCHES_PER_CYCLE ??
      DEFAULT_AI_FILLER_MAX_BATCHES_PER_CYCLE,
  );
  const defaultMaxBatches = Number.isFinite(configuredMaxBatches)
    ? Math.max(1, Math.min(12, Math.floor(configuredMaxBatches)))
    : DEFAULT_AI_FILLER_MAX_BATCHES_PER_CYCLE;

  let response: Response;
  try {
    response = await fetcher(`${apiBase}/ai/internal/filler/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "x-ai-internal-token": token,
      },
      body: JSON.stringify({
        kind: options.kind ?? "auto",
        maxBatches: options.maxBatches ?? defaultMaxBatches,
        ...(options.foregroundActive ? { foregroundActive: true } : {}),
        ...(typeof options.freshPendingCount === "number"
          ? { freshPendingCount: options.freshPendingCount }
          : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error instanceof AutomaticAiDeferredError) {
      fillerPausedUntilMs = Math.max(fillerPausedUntilMs, error.retryAt.getTime());
      fillerPauseReason = error.reason;
      return {
        skipped: error.reason,
        deferred: true,
        retryAfter: error.retryAt.toISOString(),
      } as const;
    }
    const isCycleTimeout =
      error instanceof Error &&
      (error.name === "TimeoutError" ||
        error.name === "AbortError" ||
        /\b(?:timeout|aborted)\b/i.test(error.message));
    if (isCycleTimeout) {
      // R10: A single slow filler cycle HTTP timeout must NOT globally freeze
      // all 3 concurrent worker slots for 60s. Return deferred without setting
      // global fillerPausedUntilMs so sibling slots keep feeding MegaSeek.
      console.warn(
        JSON.stringify({
          event: "ai_filler_cycle_timeout_deferred",
          timeoutMs,
          error: String(error).slice(0, 300),
        }),
      );
      return {
        skipped: "ai_filler_cycle_timeout",
        deferred: true,
      } as const;
    }
    consecutiveTransportFailures += 1;
    const transportBackoffMs = resolveAiFillerTransportBackoffMs(
      consecutiveTransportFailures,
    );
    fillerPausedUntilMs = nowFn() + transportBackoffMs;
    fillerPauseReason = "ai_gateway_transport_error";
    console.warn(
      JSON.stringify({
        event: "ai_filler_transport_deferred",
        consecutiveTransportFailures,
        backoffMs: transportBackoffMs,
        error: String(error).slice(0, 300),
      }),
    );
    return {
      skipped: "ai_gateway_transport_error",
      deferred: true,
      retryAfter: new Date(fillerPausedUntilMs).toISOString(),
    } as const;
  }

  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    let code: string | undefined;
    let quotaResetAt: string | undefined;
    try {
      const parsed = JSON.parse(bodyText) as {
        code?: unknown;
        quotaResetAt?: unknown;
      };
      if (typeof parsed.code === "string") code = parsed.code;
      if (typeof parsed.quotaResetAt === "string")
        quotaResetAt = parsed.quotaResetAt;
    } catch {}

    if (code === "AI_BACKGROUND_QUOTA_STOPPED") {
      consecutiveTransportFailures = 0;
      fillerPausedUntilMs = parsePauseUntil(
        quotaResetAt,
        30 * 60_000,
        nowFn(),
      );
      fillerPauseReason = "quota_95_stopped";
      return {
        skipped: "quota_95_stopped",
        stopped: true,
        deferred: true,
        retryAfter: new Date(fillerPausedUntilMs).toISOString(),
      } as const;
    }

    const isTransientStartupGatewayStatus =
      response.status === 502 ||
      response.status === 503 ||
      response.status === 504;
    const backoffMs = isTransientStartupGatewayStatus
      ? (() => {
          consecutiveTransportFailures += 1;
          return resolveAiFillerTransportBackoffMs(consecutiveTransportFailures);
        })()
      : (() => {
          consecutiveTransportFailures = 0;
          return response.status === 429 || response.status >= 500
            ? 60_000
            : 300_000;
        })();
    fillerPausedUntilMs = nowFn() + backoffMs;
    fillerPauseReason = code ?? `gateway_http_${response.status}`;
    return {
      skipped: fillerPauseReason,
      deferred: true,
      retryAfter: new Date(fillerPausedUntilMs).toISOString(),
    } as const;
  }

  consecutiveTransportFailures = 0;
  const payload = (await response.json()) as FillerApiResponse;
  if (payload.stopped) {
    fillerPausedUntilMs = parsePauseUntil(
      payload.quotaResetAt,
      30 * 60_000,
      nowFn(),
    );
    fillerPauseReason = payload.skipped ?? "quota_95_stopped";
    return {
      ...payload,
      deferred: true,
      retryAfter: new Date(fillerPausedUntilMs).toISOString(),
    };
  }

  if (payload.skipped === "no_pending_filler_work") {
    const idleBackoffMs = Math.max(
      15_000,
      Math.min(
        Number(process.env.AI_FILLER_IDLE_BACKOFF_MS ?? 60_000),
        600_000,
      ),
    );
    fillerPausedUntilMs = nowFn() + idleBackoffMs;
    fillerPauseReason = "no_pending_filler_work";
  } else if (payload.quotaState === "degraded") {
    // At 80%..95% daily usage, gently pace filler requests (~1 per 20s = 3 RPM).
    fillerPausedUntilMs = nowFn() + 20_000;
    fillerPauseReason = "quota_80_degraded_pacing";
  } else {
    fillerPausedUntilMs = 0;
    fillerPauseReason = "";
  }

  return payload;
}
