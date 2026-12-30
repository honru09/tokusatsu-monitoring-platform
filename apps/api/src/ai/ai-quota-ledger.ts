// K04: Per-Account UTC-Day Quota Accounting & Dual 429 Error Classification.
//
// Keeps four strictly separated buckets per UTC day:
//   1. settledTokens   - confirmed actual usage (usage.total_tokens, or prompt+completion)
//   2. reservedTokens  - conservative upper-bound hold for currently in-flight attempts
//   3. uncertainTokens - conservative hold for timed-out / interrupted / missing-usage calls
//   4. bufferTokens    - safety margin + remaining realtime/new-item demand reserve (NOT consumed)
//
// Also reconciles upstream x-quota-used / x-quota-remaining / x-quota-limit /
// x-quota-reset headers safely across process restarts, out-of-order responses,
// missing headers, sudden limit drops, and UTC midnight rollovers.

export type FourTwoNineKind =
  | "insufficient_quota"
  | "rate_limit_error"
  | "unknown_429";

export type Classified429 = {
  kind: FourTwoNineKind;
  errorCode: "INSUFFICIENT_QUOTA" | "RATE_LIMIT" | "UNKNOWN_RATE_LIMIT";
  retryable: boolean;
  maxRetries: number;
  cooldownUntil: Date;
  quotaResetAt?: Date;
  retryAfterMs?: number;
  throttleMultiplier: number;
  dropBackgroundSlot: boolean;
  reason: string;
};

export type UpstreamQuotaHeaders = {
  quotaUsed?: number;
  quotaRemaining?: number;
  quotaLimit?: number;
  quotaResetAt?: Date;
  retryAfterMs?: number;
};

export type QuotaLedgerSnapshot = {
  accountId: string;
  utcDay: string;
  configuredLimit: number;
  effectiveLimit: number;
  settledTokens: number;
  reservedTokens: number;
  uncertainTokens: number;
  bufferTokens: number;
  conservativeCommittedTokens: number;
  safeAvailableTokens: number;
  upstreamLimit?: number;
  upstreamUsedFloor: number;
  upstreamResetAt?: string;
  checkpointEstablished: boolean;
  checkpointBaseUsed: number;
  reconciliationDrift: number;
  reconciliationDriftRatio: number;
  sprintBlockedByDrift: boolean;
  exhaustedUntil?: string;
};

type ActiveReservation = {
  attemptId: string;
  utcDay: string;
  reservedTokens: number;
  startedAtMs: number;
};

export function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function nextUtcMidnight(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1),
  );
}

function parseFiniteInt(raw: string | null | undefined): number | undefined {
  if (!raw?.trim()) return undefined;
  const num = Number(raw.trim());
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : undefined;
}

function parseResetDate(
  raw: string | null | undefined,
  now: Date,
): Date | undefined {
  if (!raw?.trim()) return undefined;
  const trimmed = raw.trim();
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric > 0) {
    // Epoch seconds (>= 1e9) vs epoch ms (>= 1e12) vs relative seconds
    if (numeric >= 1_000_000_000_000) return new Date(numeric);
    if (numeric >= 1_000_000_000) return new Date(numeric * 1_000);
    return new Date(now.getTime() + numeric * 1_000);
  }
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) return new Date(parsed);
  return undefined;
}

function parseRetryAfterMs(
  raw: string | null | undefined,
  now: Date,
): number | undefined {
  if (!raw?.trim()) return undefined;
  const trimmed = raw.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.floor(seconds * 1_000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - now.getTime());
  }
  return undefined;
}

export function parseUpstreamQuotaHeaders(
  headers: Headers | Record<string, string | undefined>,
  now = new Date(),
): UpstreamQuotaHeaders {
  const get = (name: string): string | null => {
    if (headers instanceof Headers) return headers.get(name);
    const key = Object.keys(headers).find(
      (k) => k.toLowerCase() === name.toLowerCase(),
    );
    return key ? (headers[key] ?? null) : null;
  };
  return {
    quotaUsed: parseFiniteInt(get("x-quota-used")),
    quotaRemaining: parseFiniteInt(
      get("x-quota-remaining") ?? get("x-ratelimit-remaining-tokens-day"),
    ),
    quotaLimit: parseFiniteInt(get("x-quota-limit")),
    quotaResetAt: parseResetDate(
      get("x-quota-reset") ?? get("x-ratelimit-reset-tokens-day"),
      now,
    ),
    retryAfterMs: parseRetryAfterMs(get("retry-after"), now),
  };
}

/**
 * Computes actual token consumption from OpenAI-compatible usage payload.
 * Uses usage.total_tokens when provided (never double-counts reasoning_tokens
 * already included inside completion_tokens / total_tokens). Returns undefined
 * when usage is absent so callers account it as uncertain rather than zero.
 */
export function extractActualUsageTokens(usage?: {
  total_tokens?: unknown;
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
}): number | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const total = Number(usage.total_tokens);
  if (Number.isFinite(total) && total > 0) return Math.ceil(total);
  const prompt = Number(usage.prompt_tokens);
  const completion = Number(usage.completion_tokens);
  if (
    Number.isFinite(prompt) &&
    prompt >= 0 &&
    Number.isFinite(completion) &&
    completion >= 0 &&
    prompt + completion > 0
  ) {
    return Math.ceil(prompt + completion);
  }
  return undefined;
}

/**
 * Classifies HTTP 429 responses into:
 * 1. insufficient_quota -> hard stop until x-quota-reset (or next UTC midnight), 0 retries
 * 2. rate_limit_error   -> Retry-After + positive jitter (fallback 60s), 0.8x rate, -1 bg slot, max 1 retry
 * 3. unknown_429        -> conservative pause (60s), 0 blind retries until verified
 */
export function classify429Response(params: {
  responseText: string;
  headers: Headers | Record<string, string | undefined>;
  now?: Date;
  jitterSample?: number;
}): Classified429 {
  const now = params.now ?? new Date();
  const parsedHeaders = parseUpstreamQuotaHeaders(params.headers, now);

  let errorType = "";
  let errorCode = "";
  let errorMessage = params.responseText;
  try {
    const parsed = JSON.parse(params.responseText) as {
      error?: { type?: unknown; code?: unknown; message?: unknown };
      type?: unknown;
      code?: unknown;
      message?: unknown;
    };
    errorType = String(parsed.error?.type ?? parsed.type ?? "").toLowerCase();
    errorCode = String(parsed.error?.code ?? parsed.code ?? "").toLowerCase();
    errorMessage = String(
      parsed.error?.message ?? parsed.message ?? params.responseText,
    );
  } catch {
    // Plain-text 429 body; inspect message + headers below.
  }

  const combined = `${errorType} ${errorCode} ${errorMessage}`.toLowerCase();

  const isInsufficientQuota =
    errorType === "insufficient_quota" ||
    errorCode === "insufficient_quota" ||
    /insufficient[_\s-]?quota|daily[_\s-]?quota|quota[_\s-]?exceeded|quota[_\s-]?exhausted|daily\s+limit\s+reached|token\s+limit\s+exceeded/i.test(
      combined,
    ) ||
    parsedHeaders.quotaRemaining === 0;

  if (isInsufficientQuota) {
    const fallbackReset = nextUtcMidnight(now);
    const resetAt =
      parsedHeaders.quotaResetAt && parsedHeaders.quotaResetAt > now
        ? parsedHeaders.quotaResetAt
        : fallbackReset;
    return {
      kind: "insufficient_quota",
      errorCode: "INSUFFICIENT_QUOTA",
      retryable: false,
      maxRetries: 0,
      cooldownUntil: resetAt,
      quotaResetAt: resetAt,
      throttleMultiplier: 0,
      dropBackgroundSlot: true,
      reason: "Upstream daily quota exhausted; locked until UTC reset with 0 retries",
    };
  }

  const isRateLimit =
    errorType === "rate_limit_error" ||
    errorCode === "rate_limit_exceeded" ||
    errorCode === "rate_limit" ||
    /rate[_\s-]?limit|too\s+many\s+requests|rpm|requests\s+per\s+min|concurrency/i.test(
      combined,
    ) ||
    parsedHeaders.retryAfterMs !== undefined;

  if (isRateLimit) {
    const baseMs =
      parsedHeaders.retryAfterMs !== undefined && parsedHeaders.retryAfterMs > 0
        ? Math.min(parsedHeaders.retryAfterMs, 10 * 60_000)
        : 60_000;
    const sample = Number.isFinite(params.jitterSample)
      ? Math.max(0, Math.min(1, params.jitterSample!))
      : Math.random();
    // Positive jitter: +5%..+20% (at least +500ms) so multiple workers don't collide on wakeup.
    const jitterMs = Math.max(500, Math.round(baseMs * (0.05 + sample * 0.15)));
    const cooldownMs = baseMs + jitterMs;
    return {
      kind: "rate_limit_error",
      errorCode: "RATE_LIMIT",
      retryable: true,
      maxRetries: 1,
      cooldownUntil: new Date(now.getTime() + cooldownMs),
      retryAfterMs: cooldownMs,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
      reason: `Upstream rate_limit_error; cooling ${cooldownMs}ms with 0.8x rate backoff`,
    };
  }

  // Unknown 429: conservative pause without infinite retry loop.
  return {
    kind: "unknown_429",
    errorCode: "UNKNOWN_RATE_LIMIT",
    retryable: false,
    maxRetries: 0,
    cooldownUntil: new Date(now.getTime() + 60_000),
    retryAfterMs: 60_000,
    throttleMultiplier: 0.8,
    dropBackgroundSlot: true,
    reason: "Unknown HTTP 429 cause; paused conservatively without blind retries",
  };
}

type DayLedgerState = {
  utcDay: string;
  configuredLimit: number;
  upstreamLimit?: number;
  pendingHigherLimit?: number;
  settledTokens: number;
  uncertainTokens: number;
  upstreamUsedFloor: number;
  upstreamResetAt?: Date;
  checkpointEstablished: boolean;
  checkpointBaseUsed: number;
  postCheckpointSettled: number;
  settledAttemptIds: Set<string>;
  exhaustedUntil?: Date;
};

/**
 * In-process account ledger reconciled with DB + upstream headers.
 * Guarantees:
 * - Separate buckets for settled, reserved, uncertain, buffer.
 * - Each attemptId settles at most once (idempotent against duplicate settlement).
 * - Old-day responses never corrupt or clear the new UTC day.
 * - Mid-day restart checkpointing prevents double-counting upstream + local usage.
 * - Sudden upstream limit drops take effect immediately; increases require confirmation.
 */
export class AccountQuotaLedger {
  private readonly days = new Map<string, DayLedgerState>();
  private readonly reservations = new Map<string, ActiveReservation>();
  private readonly configuredLimit: number;
  private readonly accountId: string;
  private readonly minSafetyMarginRatio: number;

  constructor(options: {
    accountId: string;
    configuredLimit: number;
    minSafetyMarginRatio?: number;
  }) {
    this.accountId = options.accountId;
    this.configuredLimit = Math.max(1, Math.floor(options.configuredLimit));
    this.minSafetyMarginRatio = options.minSafetyMarginRatio ?? 0.01;
  }

  private getOrCreateDay(dayKey: string): DayLedgerState {
    let day = this.days.get(dayKey);
    if (!day) {
      day = {
        utcDay: dayKey,
        configuredLimit: this.configuredLimit,
        settledTokens: 0,
        uncertainTokens: 0,
        upstreamUsedFloor: 0,
        checkpointEstablished: false,
        checkpointBaseUsed: 0,
        postCheckpointSettled: 0,
        settledAttemptIds: new Set<string>(),
      };
      this.days.set(dayKey, day);
    }
    return day;
  }

  /**
   * Hydrate local day totals from durable DB records (e.g., on startup or resourceStatus).
   * Never adds DB totals on top of upstream totals; updates local floor idempotently.
   */
  syncFromDatabase(params: {
    utcDay: string;
    settledTokens: number;
    uncertainTokens: number;
    authoritativeUncertain?: boolean;
  }): void {
    const day = this.getOrCreateDay(params.utcDay);
    day.settledTokens = Math.max(
      day.settledTokens,
      Math.max(0, Math.floor(params.settledTokens)),
    );
    const nextUncertain = Math.max(0, Math.floor(params.uncertainTokens));
    day.uncertainTokens = params.authoritativeUncertain
      ? nextUncertain
      : Math.max(day.uncertainTokens, nextUncertain);
  }

  reserve(attemptId: string, reservedTokens: number, now = new Date()): void {
    if (this.reservations.has(attemptId)) return;
    const dayKey = utcDayKey(now);
    this.getOrCreateDay(dayKey);
    this.reservations.set(attemptId, {
      attemptId,
      utcDay: dayKey,
      reservedTokens: Math.max(0, Math.ceil(reservedTokens)),
      startedAtMs: now.getTime(),
    });
  }

  /**
   * Settles one attempt at most once.
   * - If actualTokens is known, moves attempt into settledTokens for its original UTC day.
   * - If actualTokens is missing (e.g., stream interrupted / timeout / missing usage),
   *   retains conservative hold in uncertainTokens instead of zeroing out.
   */
  settle(params: {
    attemptId: string;
    actualTokens?: number;
    uncertainTokens?: number;
    upstreamHeaders?: UpstreamQuotaHeaders;
    failedBeforeSend?: boolean;
    now?: Date;
  }): { duplicate: boolean; utcDay: string } {
    const now = params.now ?? new Date();
    const reservation = this.reservations.get(params.attemptId);
    const attemptDayKey = reservation?.utcDay ?? utcDayKey(now);
    const day = this.getOrCreateDay(attemptDayKey);

    if (day.settledAttemptIds.has(params.attemptId)) {
      this.reservations.delete(params.attemptId);
      return { duplicate: true, utcDay: attemptDayKey };
    }
    day.settledAttemptIds.add(params.attemptId);
    this.reservations.delete(params.attemptId);

    if (params.upstreamHeaders) {
      this.reconcileUpstreamHeaders(
        params.upstreamHeaders,
        attemptDayKey,
        now,
      );
    }

    if (params.failedBeforeSend) {
      return { duplicate: false, utcDay: attemptDayKey };
    }

    if (
      typeof params.actualTokens === "number" &&
      Number.isFinite(params.actualTokens) &&
      params.actualTokens > 0
    ) {
      const actual = Math.ceil(params.actualTokens);
      day.settledTokens += actual;
      if (day.checkpointEstablished) {
        day.postCheckpointSettled += actual;
      }
    } else {
      // Missing usage or interrupted stream: prefer bounded uncertain hold when provided,
      // otherwise retain conservative reservation hold (never silently zero out).
      const hold =
        typeof params.uncertainTokens === "number" &&
        Number.isFinite(params.uncertainTokens) &&
        params.uncertainTokens >= 0
          ? Math.ceil(params.uncertainTokens)
          : (reservation?.reservedTokens ?? 0);
      if (hold > 0) {
        day.uncertainTokens += hold;
      }
    }

    return { duplicate: false, utcDay: attemptDayKey };
  }

  /**
   * Reconciles upstream quota headers safely for a specific UTC day.
   * - Rejects headers whose reset window belongs to a different UTC day.
   * - Never sums upstream cumulative + local cumulative.
   * - Adopts sudden limit drops immediately; holds limit increases until confirmed twice.
   */
  reconcileUpstreamHeaders(
    headers: UpstreamQuotaHeaders,
    targetDayKey: string,
    now = new Date(),
  ): void {
    // If x-quota-reset is present, verify which UTC window it belongs to.
    if (headers.quotaResetAt) {
      const headerWindowDay = utcDayKey(
        new Date(headers.quotaResetAt.getTime() - 1),
      );
      if (headerWindowDay !== targetDayKey) {
        // Stale/old-day header arriving after UTC midnight: attribute to its own day, never overwrite current day.
        const oldDay = this.getOrCreateDay(headerWindowDay);
        if (headers.quotaUsed !== undefined) {
          oldDay.upstreamUsedFloor = Math.max(
            oldDay.upstreamUsedFloor,
            headers.quotaUsed,
          );
        }
        return;
      }
    }

    const day = this.getOrCreateDay(targetDayKey);
    if (headers.quotaResetAt) {
      day.upstreamResetAt = headers.quotaResetAt;
    }

    if (headers.quotaLimit !== undefined && headers.quotaLimit > 0) {
      if (day.upstreamLimit === undefined) {
        day.upstreamLimit = headers.quotaLimit;
      } else if (headers.quotaLimit < day.upstreamLimit) {
        // Sudden drop -> adopt immediately!
        day.upstreamLimit = headers.quotaLimit;
        day.pendingHigherLimit = undefined;
      } else if (headers.quotaLimit > day.upstreamLimit) {
        // Increase -> require second matching observation before raising.
        if (day.pendingHigherLimit === headers.quotaLimit) {
          day.upstreamLimit = headers.quotaLimit;
          day.pendingHigherLimit = undefined;
        } else {
          day.pendingHigherLimit = headers.quotaLimit;
        }
      }
    }

    const effectiveLimit = this.effectiveLimitFor(day);
    const derivedUsedFromRemaining =
      headers.quotaRemaining !== undefined
        ? Math.max(0, effectiveLimit - headers.quotaRemaining)
        : undefined;
    const candidateUpstreamUsed = Math.max(
      headers.quotaUsed ?? 0,
      derivedUsedFromRemaining ?? 0,
    );

    if (candidateUpstreamUsed > 0) {
      if (!day.checkpointEstablished) {
        // Establish mid-day recovery checkpoint using pre-request upstream header.
        day.checkpointEstablished = true;
        day.checkpointBaseUsed = candidateUpstreamUsed;
        day.postCheckpointSettled = 0;
      }
      day.upstreamUsedFloor = Math.max(
        day.upstreamUsedFloor,
        candidateUpstreamUsed,
      );
    }

    if (headers.quotaRemaining === 0) {
      const resetAt =
        headers.quotaResetAt && headers.quotaResetAt > now
          ? headers.quotaResetAt
          : nextUtcMidnight(now);
      day.exhaustedUntil = resetAt;
    }
  }

  markQuotaExhausted(resetAt: Date, now = new Date()): void {
    const dayKey = utcDayKey(now);
    const day = this.getOrCreateDay(dayKey);
    day.exhaustedUntil = resetAt;
    day.upstreamResetAt = resetAt;
  }

  isExhausted(now = new Date()): { exhausted: boolean; resetAt?: Date } {
    const day = this.days.get(utcDayKey(now));
    if (day?.exhaustedUntil && day.exhaustedUntil > now) {
      return { exhausted: true, resetAt: day.exhaustedUntil };
    }
    return { exhausted: false };
  }

  private effectiveLimitFor(day: DayLedgerState): number {
    if (day.upstreamLimit !== undefined && day.upstreamLimit > 0) {
      return Math.min(day.configuredLimit, day.upstreamLimit);
    }
    return day.configuredLimit;
  }

  snapshot(options: {
    now?: Date;
    realtimeDemandReserveTokens?: number;
  } = {}): QuotaLedgerSnapshot {
    const now = options.now ?? new Date();
    const dayKey = utcDayKey(now);
    const day = this.getOrCreateDay(dayKey);
    const effectiveLimit = this.effectiveLimitFor(day);

    let reservedTokens = 0;
    for (const reservation of this.reservations.values()) {
      if (reservation.utcDay === dayKey) {
        reservedTokens += reservation.reservedTokens;
      }
    }

    // Never sum upstream cumulative + full local cumulative; instead take max of:
    //   1. local settled
    //   2. upstream floor
    //   3. checkpointBaseUsed + postCheckpointSettled
    const checkpointCombined = day.checkpointEstablished
      ? day.checkpointBaseUsed + day.postCheckpointSettled
      : 0;
    const settledConservative = Math.max(
      day.settledTokens,
      day.upstreamUsedFloor,
      checkpointCombined,
    );

    const minMargin = Math.ceil(effectiveLimit * this.minSafetyMarginRatio);
    const bufferTokens =
      Math.max(0, Math.ceil(options.realtimeDemandReserveTokens ?? 0)) +
      minMargin;

    const conservativeCommittedTokens =
      settledConservative + reservedTokens + day.uncertainTokens;
    const safeAvailableTokens = Math.max(
      0,
      effectiveLimit - conservativeCommittedTokens - bufferTokens,
    );

    // Explainable reconciliation drift: discrepancy between upstream floor and local settled
    // (after accounting for checkpoint base when recovered mid-day).
    const expectedUpstreamFromLocal = day.checkpointEstablished
      ? day.checkpointBaseUsed + day.postCheckpointSettled
      : day.settledTokens;
    const reconciliationDrift =
      day.upstreamUsedFloor > 0
        ? Math.abs(day.upstreamUsedFloor - expectedUpstreamFromLocal)
        : 0;
    const reconciliationDriftRatio =
      effectiveLimit > 0 ? reconciliationDrift / effectiveLimit : 0;
    const sprintBlockedByDrift = reconciliationDriftRatio > 0.01;

    return {
      accountId: this.accountId,
      utcDay: dayKey,
      configuredLimit: day.configuredLimit,
      effectiveLimit,
      settledTokens: day.settledTokens,
      reservedTokens,
      uncertainTokens: day.uncertainTokens,
      bufferTokens,
      conservativeCommittedTokens,
      safeAvailableTokens,
      ...(day.upstreamLimit !== undefined
        ? { upstreamLimit: day.upstreamLimit }
        : {}),
      upstreamUsedFloor: day.upstreamUsedFloor,
      ...(day.upstreamResetAt
        ? { upstreamResetAt: day.upstreamResetAt.toISOString() }
        : {}),
      checkpointEstablished: day.checkpointEstablished,
      checkpointBaseUsed: day.checkpointBaseUsed,
      reconciliationDrift,
      reconciliationDriftRatio,
      sprintBlockedByDrift,
      ...(day.exhaustedUntil && day.exhaustedUntil > now
        ? { exhaustedUntil: day.exhaustedUntil.toISOString() }
        : {}),
    };
  }
}
