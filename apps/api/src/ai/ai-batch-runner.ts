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
  "INVALID_PROVIDER_JSON",
  "OUTPUT_SCHEMA_INVALID",
  "EMPTY_RESPONSE",
  "TIMEOUT",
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
};

export type SplittableBatchOptions<TItem> = {
  minBatchSize?: number;
  /** Optional hook checked before each sub-batch; returning false stops cleanly. */
  shouldContinue?: () => boolean;
  /** If true, throw when a single item still fails after splitting to minBatchSize. */
  throwOnLeafFailure?: boolean;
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
  let interrupted = false;

  const runSlice = async (slice: readonly TItem[]): Promise<void> => {
    if (slice.length === 0) return;
    if (options.shouldContinue && !options.shouldContinue()) {
      interrupted = true;
      return;
    }
    requests += 1;
    try {
      const output = await executeSlice(slice);
      if (output.length !== slice.length) {
        throw new Error(
          `Batch length mismatch: expected ${slice.length}, got ${output.length}`,
        );
      }
      results.push(...output);
      return;
    } catch (error) {
      if (slice.length > minBatchSize && isSplittableBatchError(error)) {
        splits += 1;
        options.onSplit?.(slice, error);
        const mid = Math.ceil(slice.length / 2);
        await runSlice(slice.slice(0, mid));
        if (!interrupted) await runSlice(slice.slice(mid));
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
    }
  };

  await runSlice(items);
  return { results, failedItems, splits, requests, interrupted };
}
