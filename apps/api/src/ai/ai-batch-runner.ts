import { HttpException } from "@nestjs/common";

export type BatchPackingOptions = {
  maxItems: number;
  maxChars: number;
};

/**
 * Greedily packs items into batches bounded by both item count and total
 * serialized character budget so large MegaSeek requests maximize tokens per
 * request without exceeding context or output limits.
 */
export function packBatchesByBudget<T>(
  items: readonly T[],
  estimateChars: (item: T) => number,
  options: BatchPackingOptions,
): T[][] {
  const maxItems = Math.max(1, Math.floor(options.maxItems));
  const maxChars = Math.max(1, Math.floor(options.maxChars));
  const batches: T[][] = [];
  let current: T[] = [];
  let currentChars = 0;

  for (const item of items) {
    const size = Math.max(1, Math.ceil(estimateChars(item)));
    if (
      current.length > 0 &&
      (current.length >= maxItems || currentChars + size > maxChars)
    ) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(item);
    currentChars += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

const NON_SPLITTABLE_GATEWAY_CODES = new Set([
  "AI_GATEWAY_NOT_CONFIGURED",
  "AI_GATEWAY_DATA_POLICY_BLOCKED",
  "AI_GATEWAY_ALL_PROVIDERS_COOLDOWN",
  "AI_GATEWAY_CAPACITY_COOLDOWN",
  "AI_GATEWAY_CATALOGUE_UNAVAILABLE",
  "AI_GATEWAY_NO_FREE_MODEL",
  "AI_GATEWAY_NO_ELIGIBLE_MODEL",
  "AI_BACKGROUND_QUOTA_DEGRADED",
  "AI_BACKGROUND_QUOTA_STOPPED",
  "AI_VISION_DEFERRED",
  "AI_SCOPE_DISABLED",
]);

const SPLITTABLE_ATTEMPT_CODES = new Set([
  "INVALID_JSON",
  "TRUNCATED_JSON",
  "INVALID_PROVIDER_JSON",
  "OUTPUT_SCHEMA_INVALID",
  "EMPTY_RESPONSE",
  "TIMEOUT",
  "GATEWAY_DEADLINE",
]);

export function extractGatewayErrorCode(error: unknown): string | undefined {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    if (
      response &&
      typeof response === "object" &&
      "code" in response &&
      typeof (response as { code?: unknown }).code === "string"
    ) {
      return (response as { code: string }).code;
    }
  }
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

const MAX_ERROR_REASON_CHARS = 200;

function redactErrorSummaryText(raw: string): string {
  return raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(
      /(?:postgres(?:ql)?|rediss?|mysql|mongodb(?:\+srv)?):\/\/[^\s"'`)\]]+/gi,
      "[DB_URL]",
    )
    .replace(/Failing row contains\s*\([^)]*\)/gi, "Failing row contains ([REDACTED])")
    .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk|ms)-[A-Za-z0-9_-]{8,}\b/gi, "[REDACTED]")
    .replace(/https?:\/\/[^\s"'`)\]]+/gi, "[URL]")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
}

function unescapeRustString(raw: string): string {
  return raw.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

/**
 * Extracts a compact, redacted diagnostic summary (<= 200 chars) from Prisma
 * errors (PrismaClientUnknownRequestError, PrismaClientKnownRequestError,
 * PrismaClientValidationError) by stripping verbose invocation/argument dumps
 * and surfacing the underlying PostgresError or constraint/argument failure.
 */
export function extractPrismaErrorSummary(error: Error): string | null {
  const code =
    "code" in error && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined;
  const rawMessage = typeof error.message === "string" ? error.message : "";
  const isPrismaError =
    /^PrismaClient/i.test(error.name) ||
    (typeof code === "string" && /^P\d{4}$/.test(code)) ||
    /Invalid\s+`[^`]+`\s+invocation|ConnectorError|PostgresError/.test(
      rawMessage,
    );
  if (!isPrismaError) return null;

  // 1. Prefer structured PostgresError (code + message + optional constraint),
  //    deliberately excluding `detail: Some("Failing row contains (...)")`.
  const pgIndex = rawMessage.indexOf("PostgresError");
  if (pgIndex >= 0) {
    const pgTail = rawMessage.slice(pgIndex);
    const pgCode = pgTail.match(/\bcode:\s*"((?:\\.|[^"\\])*)"/)?.[1];
    const pgMsg = pgTail.match(/\bmessage:\s*"((?:\\.|[^"\\])*)"/)?.[1];
    const pgConstraint =
      pgTail.match(/\bconstraint:\s*Some\("((?:\\.|[^"\\])*)"\)/)?.[1] ??
      pgTail.match(/\bconstraint:\s*"((?:\\.|[^"\\])*)"/)?.[1];
    if (pgMsg) {
      const parts = [
        pgCode ? `PostgresError(${unescapeRustString(pgCode)})` : "PostgresError",
        unescapeRustString(pgMsg),
      ];
      if (pgConstraint && !pgMsg.includes(pgConstraint)) {
        parts.push(`constraint=${unescapeRustString(pgConstraint)}`);
      }
      return redactErrorSummaryText(parts.join(": ")).slice(
        0,
        MAX_ERROR_REASON_CHARS,
      );
    }
  }

  // 2. Strip verbose Prisma invocation header, stack/code-frame lines, and
  //    serialized query argument blocks so the real diagnostic survives 200 chars.
  let cleaned = rawMessage
    .replace(/\r/g, "")
    .replace(/^\s*Invalid\s+`[^`]+`\s+invocation:\s*/i, "");

  // Drop code-frame / argument dump lines before the actual diagnostic line
  const lines = cleaned
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const diagnosticStartIdx = lines.findIndex((line) =>
    /^(?:Error occurred during query execution|ConnectorError|Argument\s+`|Unknown argument|Unique constraint|Foreign key constraint|Null constraint|Invalid\s+value|The\s+(?:table|column)|Can't reach database|Timed out|Transaction)/i.test(
      line,
    ),
  );
  if (diagnosticStartIdx >= 0) {
    cleaned = lines.slice(diagnosticStartIdx).join(" ");
  } else {
    // Filter out pure file-path / code-frame noise lines
    const nonFrame = lines.filter(
      (line) =>
        !/^(?:in\s+\/|at\s+|\d+\s+[│|]|→\s*\d+)/.test(line) &&
        !/^[{}\[\],]+$/.test(line),
    );
    cleaned = (nonFrame.length > 0 ? nonFrame : lines).join(" ");
  }

  // Append safe Prisma meta fields (never raw row values) when useful
  const metaParts: string[] = [];
  if (
    "meta" in error &&
    error.meta &&
    typeof error.meta === "object" &&
    !Array.isArray(error.meta)
  ) {
    const meta = error.meta as Record<string, unknown>;
    for (const key of [
      "modelName",
      "constraint",
      "target",
      "column_name",
      "field_name",
      "cause",
    ]) {
      const val = meta[key];
      if (typeof val === "string" && val.trim()) {
        if (!cleaned.includes(val.trim())) metaParts.push(`${key}=${val.trim()}`);
      } else if (Array.isArray(val)) {
        const safeItems = val.filter(
          (entry): entry is string => typeof entry === "string" && !!entry.trim(),
        );
        if (safeItems.length > 0) {
          const joined = safeItems.join(",");
          if (!cleaned.includes(joined)) metaParts.push(`${key}=${joined}`);
        }
      }
    }
  }

  const combined =
    metaParts.length > 0
      ? `${cleaned} [${metaParts.join("; ")}]`
      : cleaned || code || error.name;
  return redactErrorSummaryText(combined).slice(0, MAX_ERROR_REASON_CHARS);
}

export function extractGatewayErrorDetails(error: unknown): {
  code: string;
  reason: string;
} {
  const topCode = extractGatewayErrorCode(error);
  if (error instanceof HttpException) {
    const response = error.getResponse();
    if (response && typeof response === "object") {
      const record = response as {
        code?: unknown;
        message?: unknown;
        attempts?: unknown;
      };
      const attempts = Array.isArray(record.attempts) ? record.attempts : [];
      const lastAttempt =
        attempts.length > 0 &&
        attempts[attempts.length - 1] &&
        typeof attempts[attempts.length - 1] === "object"
          ? (attempts[attempts.length - 1] as {
              code?: unknown;
              message?: unknown;
            })
          : undefined;
      const attemptCode =
        typeof lastAttempt?.code === "string" ? lastAttempt.code : undefined;
      const code =
        topCode && attemptCode && attemptCode !== topCode
          ? `${topCode}:${attemptCode}`
          : (attemptCode ?? topCode ?? `HTTP_${error.getStatus()}`);
      const attemptMessage =
        typeof lastAttempt?.message === "string" && lastAttempt.message.trim()
          ? lastAttempt.message.trim()
          : undefined;
      const topMessage =
        typeof record.message === "string" && record.message.trim()
          ? record.message.trim()
          : error.message;
      return {
        code,
        reason: (attemptMessage ?? topMessage ?? code).slice(
          0,
          MAX_ERROR_REASON_CHARS,
        ),
      };
    }
  }
  if (error instanceof Error) {
    const code = topCode ?? error.name ?? "ERROR";
    const prismaSummary = extractPrismaErrorSummary(error);
    return {
      code,
      reason: (prismaSummary || error.message || code).slice(
        0,
        MAX_ERROR_REASON_CHARS,
      ),
    };
  }
  const text = String(error ?? "unknown_error").slice(
    0,
    MAX_ERROR_REASON_CHARS,
  );
  return { code: topCode ?? "UNKNOWN_ERROR", reason: text };
}

export function isSplittableBatchError(error: unknown): boolean {
  const code = extractGatewayErrorCode(error);
  if (code && NON_SPLITTABLE_GATEWAY_CODES.has(code)) return false;

  if (error instanceof HttpException) {
    const response = error.getResponse();
    if (response && typeof response === "object") {
      const attempts = (response as { attempts?: unknown }).attempts;
      if (Array.isArray(attempts) && attempts.length > 0) {
        return attempts.some(
          (entry) =>
            entry &&
            typeof entry === "object" &&
            typeof (entry as { code?: unknown }).code === "string" &&
            SPLITTABLE_ATTEMPT_CODES.has((entry as { code: string }).code),
        );
      }
      if (
        code === "AI_GATEWAY_UNAVAILABLE" ||
        code === "AI_GATEWAY_DEADLINE_EXCEEDED"
      )
        return true;
    }
  }
  if (error instanceof SyntaxError) return true;
  if (error instanceof Error) {
    return /(?:INVALID_JSON|OUTPUT_SCHEMA_INVALID|EMPTY_RESPONSE|JSON|truncat|schema|length)/i.test(
      error.message,
    );
  }
  return false;
}

export type SplittableBatchResult<TItem, TResult> = {
  results: TResult[];
  failedItems: Array<{ item: TItem; error: unknown }>;
  splits: number;
  requests: number;
  interrupted: boolean;
  sameSliceRetries?: number;
  truncationRegroups?: number;
};

export type SplittableBatchOptions<TItem> = {
  minBatchSize?: number;
  /** Optional hook checked before each sub-batch; returning false stops cleanly. */
  shouldContinue?: () => boolean;
  /** If true, throw when a single item still fails after splitting to minBatchSize. */
  throwOnLeafFailure?: boolean;
  /** If true, accept partial persisted outputs from executeSlice without throwing length mismatch or splitting. */
  allowPartialResults?: boolean;
  /** If true (default), run the smaller sub-slice first after splitting odd-length slices so fast completions bank settled work early. */
  smallBatchFirst?: boolean;
  /**
   * R12: When provided and returning true for a failure (e.g. transient upstream
   * empty response without finish_reason=length), retry the exact same slice ONCE
   * before falling back to splitting.
   */
  shouldRetrySameSliceOnce?: (
    slice: readonly TItem[],
    error: unknown,
  ) => boolean;
  /** Optional brief delay before retrying the same slice once (default 0ms). */
  sameSliceRetryDelayMs?: number;
  onSameSliceRetry?: (slice: readonly TItem[], error: unknown) => void;
  /**
   * R12: Identifies truncation failures (finish_reason=length / TRUNCATED_JSON).
   * When paired with `truncationHalfBatchDirect: true`, a truncated slice is
   * regrouped directly into half-batches (at most one level) instead of
   * cascading recursively down to 1-item leaves.
   */
  isTruncationError?: (error: unknown) => boolean;
  truncationHalfBatchDirect?: boolean;
  onSplit?: (slice: readonly TItem[], error: unknown) => void;
};

/**
 * Executes an AI batch call and automatically splits the slice in half on
 * JSON-parse / output-schema / truncation errors, reusing already-succeeded
 * halves and never splitting on quota/cooldown/auth failures.
 */
export async function executeSplittableBatch<TItem, TResult>(
  items: readonly TItem[],
  executeSlice: (slice: readonly TItem[]) => Promise<TResult[]>,
  options: SplittableBatchOptions<TItem> = {},
): Promise<SplittableBatchResult<TItem, TResult>> {
  const minBatchSize = Math.max(1, Math.floor(options.minBatchSize ?? 1));
  const results: TResult[] = [];
  const failedItems: Array<{ item: TItem; error: unknown }> = [];
  let splits = 0;
  let requests = 0;
  let sameSliceRetries = 0;
  let truncationRegroups = 0;
  let interrupted = false;

  const runSlice = async (
    slice: readonly TItem[],
    truncationDepth = 0,
  ): Promise<void> => {
    if (slice.length === 0) return;
    if (options.shouldContinue && !options.shouldContinue()) {
      interrupted = true;
      return;
    }
    let retriedSameSlice = false;
    for (;;) {
      if (options.shouldContinue && !options.shouldContinue()) {
        interrupted = true;
        return;
      }
      requests += 1;
      try {
        const output = await executeSlice(slice);
        if (!options.allowPartialResults && output.length !== slice.length) {
          throw new Error(
            `Batch length mismatch: expected ${slice.length}, got ${output.length}`,
          );
        }
        results.push(...output);
        return;
      } catch (error) {
        // R12: Retry transient empty responses on the same slice ONCE before splitting.
        if (
          !retriedSameSlice &&
          options.shouldRetrySameSliceOnce?.(slice, error) === true &&
          (!options.shouldContinue || options.shouldContinue())
        ) {
          retriedSameSlice = true;
          sameSliceRetries += 1;
          options.onSameSliceRetry?.(slice, error);
          const delayMs = Math.max(
            0,
            Math.floor(options.sameSliceRetryDelayMs ?? 0),
          );
          if (delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
          continue;
        }

        const isTruncation = options.isTruncationError?.(error) === true;
        if (slice.length > minBatchSize && isSplittableBatchError(error)) {
          // R12: Direct half-batch regrouping on truncation — do not cascade-split
          // a half-batch recursively down to 1-item leaves on repeated truncation.
          if (
            options.truncationHalfBatchDirect &&
            isTruncation &&
            truncationDepth >= 1
          ) {
            if (options.throwOnLeafFailure === true) throw error;
            for (const item of slice) {
              failedItems.push({ item, error });
            }
            return;
          }
          splits += 1;
          if (options.truncationHalfBatchDirect && isTruncation) {
            truncationRegroups += 1;
          }
          options.onSplit?.(slice, error);
          const mid =
            options.smallBatchFirst === false
              ? Math.ceil(slice.length / 2)
              : Math.floor(slice.length / 2);
          const nextTruncationDepth = isTruncation
            ? truncationDepth + 1
            : truncationDepth;
          await runSlice(slice.slice(0, mid), nextTruncationDepth);
          if (!interrupted) {
            await runSlice(slice.slice(mid), nextTruncationDepth);
          }
          return;
        }
        if (
          !isSplittableBatchError(error) ||
          options.throwOnLeafFailure === true
        ) {
          throw error;
        }
        for (const item of slice) {
          failedItems.push({ item, error });
        }
        return;
      }
    }
  };

  await runSlice(items, 0);
  return {
    results,
    failedItems,
    splits,
    requests,
    interrupted,
    ...(sameSliceRetries > 0 ? { sameSliceRetries } : {}),
    ...(truncationRegroups > 0 ? { truncationRegroups } : {}),
  };
}

export type PartialFailureValidationResult<TResult> =
  | { ok: true; value: TResult }
  | { ok: false; reason: string };

export type PartialFailureBatchResult<TItem, TResult> = {
  orderedResults: Array<TResult | undefined>;
  passedCount: number;
  failedItems: Array<{ index: number; item: TItem; reason: string }>;
  retriedBadItems: number;
  splits: number;
  requests: number;
  interrupted: boolean;
};

/**
 * Executes a batch where individual entries can be validated independently.
 * - When a structurally identifiable response returns some good items and some
 *   bad items (e.g. untranslated text or dropped trailing negation), verified
 *   good items are KEPT immediately and ONLY the bad items are retried (at
 *   most `maxBadItemRetries`, default 1).
 * - When the structural boundary cannot be determined (syntax error, truncated
 *   JSON, length mismatch), falls back to safe splitting via
 *   `executeSplittableBatch` so sibling items are isolated and preserved.
 */
export async function executePartialFailureBatch<TItem, TResult>(
  items: readonly TItem[],
  executeSlice: (slice: readonly TItem[]) => Promise<TResult[]>,
  validateItem: (
    item: TItem,
    result: TResult,
    index: number,
  ) => PartialFailureValidationResult<TResult>,
  options: {
    maxBadItemRetries?: number;
    shouldContinue?: () => boolean;
    onBadItemRetry?: (badItems: readonly TItem[]) => void;
    onSplit?: (slice: readonly TItem[], error: unknown) => void;
  } = {},
): Promise<PartialFailureBatchResult<TItem, TResult>> {
  const maxRetries = Math.max(0, Math.min(2, options.maxBadItemRetries ?? 1));
  const orderedResults: Array<TResult | undefined> = Array.from(
    { length: items.length },
    () => undefined,
  );
  const failureReasons = new Map<number, string>();
  let pendingIndices = items.map((_, index) => index);
  let retriedBadItems = 0;
  let splits = 0;
  let requests = 0;
  let interrupted = false;

  for (
    let attempt = 0;
    attempt <= maxRetries && pendingIndices.length > 0;
    attempt += 1
  ) {
    if (options.shouldContinue && !options.shouldContinue()) {
      interrupted = true;
      break;
    }

    const activeIndices = [...pendingIndices];
    const activeItems = activeIndices.map((idx) => items[idx]!);
    if (attempt > 0) {
      retriedBadItems += activeItems.length;
      options.onBadItemRetry?.(activeItems);
    }

    let rawOutputs: Array<TResult | undefined> | null = null;
    try {
      requests += 1;
      const sliceResult = await executeSlice(activeItems);
      if (sliceResult.length !== activeItems.length) {
        throw new Error(
          `Batch length mismatch: expected ${activeItems.length}, got ${sliceResult.length}`,
        );
      }
      rawOutputs = sliceResult;
    } catch (error) {
      if (!isSplittableBatchError(error) || activeItems.length <= 1) {
        if (!isSplittableBatchError(error)) throw error;
        for (const idx of activeIndices) {
          failureReasons.set(
            idx,
            error instanceof Error ? error.message : String(error),
          );
        }
        pendingIndices = [];
        break;
      }
      // Structural boundary ambiguous -> split immediately in half (do not
      // re-run the already failed full slice) and isolate bad sub-slices.
      splits += 1;
      options.onSplit?.(activeItems, error);
      const indexedSlice = activeIndices.map((idx) => ({
        idx,
        item: items[idx]!,
      }));
      const mid = Math.ceil(indexedSlice.length / 2);
      const halves = [indexedSlice.slice(0, mid), indexedSlice.slice(mid)];
      const byIdx = new Map<number, TResult>();
      for (const half of halves) {
        if (half.length === 0) continue;
        if (options.shouldContinue && !options.shouldContinue()) {
          interrupted = true;
          break;
        }
        const splitOutcome = await executeSplittableBatch(
          half,
          async (subSlice) => {
            const outputs = await executeSlice(subSlice.map((e) => e.item));
            if (outputs.length !== subSlice.length) {
              throw new Error(
                `Batch length mismatch: expected ${subSlice.length}, got ${outputs.length}`,
              );
            }
            return subSlice.map((entry, i) => ({
              idx: entry.idx,
              value: outputs[i]!,
            }));
          },
          {
            minBatchSize: 1,
            shouldContinue: options.shouldContinue,
            onSplit: (sub, err) =>
              options.onSplit?.(
                sub.map((e) => e.item),
                err,
              ),
          },
        );
        splits += splitOutcome.splits;
        requests += splitOutcome.requests;
        if (splitOutcome.interrupted) interrupted = true;
        for (const entry of splitOutcome.results) {
          byIdx.set(entry.idx, entry.value);
        }
        for (const failed of splitOutcome.failedItems) {
          failureReasons.set(
            failed.item.idx,
            failed.error instanceof Error
              ? failed.error.message
              : String(failed.error),
          );
        }
      }
      rawOutputs = activeIndices.map((idx) => byIdx.get(idx));
    }

    const nextPending: number[] = [];
    for (let i = 0; i < activeIndices.length; i += 1) {
      const originalIdx = activeIndices[i]!;
      const candidate = rawOutputs[i];
      if (candidate === undefined) {
        if (!failureReasons.has(originalIdx)) {
          failureReasons.set(originalIdx, "missing_output");
        }
        if (attempt < maxRetries) nextPending.push(originalIdx);
        continue;
      }
      const verdict = validateItem(items[originalIdx]!, candidate, originalIdx);
      if (verdict.ok) {
        orderedResults[originalIdx] = verdict.value;
        failureReasons.delete(originalIdx);
      } else {
        failureReasons.set(originalIdx, verdict.reason);
        if (attempt < maxRetries) nextPending.push(originalIdx);
      }
    }
    pendingIndices = nextPending;
  }

  const passedCount = orderedResults.filter((v) => v !== undefined).length;
  const failedItems = [...failureReasons.entries()]
    .filter(([idx]) => orderedResults[idx] === undefined)
    .sort(([a], [b]) => a - b)
    .map(([index, reason]) => ({ index, item: items[index]!, reason }));

  return {
    orderedResults,
    passedCount,
    failedItems,
    retriedBadItems,
    splits,
    requests,
    interrupted,
  };
}
