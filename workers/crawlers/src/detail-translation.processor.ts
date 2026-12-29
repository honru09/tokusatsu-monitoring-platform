import { ItemStatus, prisma, Prisma, ToyType } from "@tokusatsu/db";
import {
  BatchTelemetryRecorder,
  normalizeHttpBaseUrl,
  planUnifiedBatches,
  unifiedBatcherConfigFromEnv,
  type BatchGroupMetrics,
  type SurgePolicyDecision,
  type UnifiedBatcherConfig,
} from "@tokusatsu/shared";
import {
  automaticBackgroundAiEnabled,
  isAutomaticAiUnavailable,
  runAutomaticAiTask,
} from "./background-ai-guard.js";

type TranslationFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export type PendingDetailItem = {
  id: string;
  titleRaw?: string;
  descriptionRaw?: string | null;
  detectedAt?: Date | string | null;
  auctionEndAt?: Date | string | null;
  priorityHint?: "realtime" | "high" | "background";
  sourceKey?: string;
  alreadyCached?: boolean;
};

type BatchDependencies = {
  findPending: (limit: number) => Promise<Array<PendingDetailItem>>;
  countPending: () => Promise<number>;
  /** Re-read one item immediately before its AI call; false skips it. */
  revalidateItem?: (item: PendingDetailItem) => Promise<boolean>;
  fetcher?: TranslationFetch;
  apiBaseUrl?: string;
  batchSize?: number;
  wait?: (milliseconds: number) => Promise<void>;
  nowMs?: number;
  foregroundActive?: boolean;
  foregroundPendingCount?: number;
  freshPendingCountOverride?: number;
  maxBadItemRetries?: number;
  config?: UnifiedBatcherConfig;
  includeTelemetry?: boolean;
};

export class DetailTranslationUnavailableError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "DetailTranslationUnavailableError";
  }
}

async function unavailableCode(response: Response) {
  if (
    [401, 402, 403, 408, 429].includes(response.status) ||
    response.status >= 500
  )
    return "AI_GATEWAY_UNAVAILABLE";
  const body = await response
    .clone()
    .text()
    .catch(() => "");
  try {
    const payload = JSON.parse(body) as { code?: unknown; message?: unknown };
    if (payload.code === "AI_GATEWAY_NOT_CONFIGURED")
      return "AI_GATEWAY_NOT_CONFIGURED";
    if (
      typeof payload.code === "string" &&
      [
        "AI_GATEWAY_UNAVAILABLE",
        "AI_GATEWAY_DEADLINE_EXCEEDED",
        "AI_GATEWAY_CAPACITY_COOLDOWN",
        "AI_GATEWAY_CATALOGUE_UNAVAILABLE",
        "AI_GATEWAY_NO_FREE_MODEL",
        "AI_BACKGROUND_QUOTA_DEGRADED",
        "AI_BACKGROUND_QUOTA_STOPPED",
        "AI_EGRESS_DISABLED",
        "AI_BACKGROUND_DISABLED",
        "AI_ADMISSION_REDIS_UNAVAILABLE",
      ].includes(payload.code)
    )
      return "AI_GATEWAY_UNAVAILABLE";
  } catch {}
  if (/AI Gateway|MegaSeek|模型路由均不可用/i.test(body))
    return "AI_GATEWAY_UNAVAILABLE";
  return undefined;
}

async function sleep(milliseconds: number) {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function fetchTranslationWithRetry(
  url: string,
  fetcher: TranslationFetch = fetch,
  wait: (milliseconds: number) => Promise<void> = sleep,
  attempts = 4,
  priority?: "realtime" | "high" | "background",
) {
  let lastError: unknown;
  const headers: Record<string, string> = { accept: "application/json" };
  if (priority) headers["x-ai-priority"] = priority;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetcher(url, {
        headers,
        signal: AbortSignal.timeout(
          Math.max(
            250_000,
            Math.min(
              Number(process.env.AI_GATEWAY_CLIENT_TIMEOUT_MS ?? 270_000),
              300_000,
            ),
          ),
        ),
      });
      if (response.ok) return response;
      const blockingCode = await unavailableCode(response);
      if (blockingCode)
        throw new DetailTranslationUnavailableError(
          "AI Gateway unavailable",
          blockingCode,
        );
      throw new Error(`Detail translation API ${response.status}`);
    } catch (error) {
      if (error instanceof DetailTranslationUnavailableError) throw error;
      lastError = error;
      if (attempt < attempts)
        await wait(Math.min(30_000, 2_000 * 2 ** (attempt - 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function processDetailTranslationBatch(
  dependencies: BatchDependencies,
) {
  if (!automaticBackgroundAiEnabled())
    return { skipped: "background_automation_not_authorized" } as const;
  const rawBatchSize = dependencies.batchSize ?? 8;
  const batchSize = Math.max(
    1,
    Math.min(
      50,
      Number.isFinite(rawBatchSize) ? Math.floor(rawBatchSize) : 8,
    ),
  );
  const items = await dependencies.findPending(batchSize);
  if (items.length === 0) return { translated: 0, failed: 0, remaining: 0 };

  const config = dependencies.config ?? unifiedBatcherConfigFromEnv();
  const baseUrl = normalizeHttpBaseUrl(dependencies.apiBaseUrl);
  const fetcher = dependencies.fetcher ?? fetch;
  const wait = dependencies.wait ?? sleep;
  const maxBadItemRetries = Math.max(
    0,
    Math.min(2, dependencies.maxBadItemRetries ?? 0),
  );
  const recorder = new BatchTelemetryRecorder();

  const plan = planUnifiedBatches(
    items.map((item) => ({
      id: item.id,
      text: `${item.titleRaw ?? ""}\n${item.descriptionRaw ?? ""}`.trim(),
      payload: item,
      detectedAt: item.detectedAt,
      auctionEndAt: item.auctionEndAt,
      priorityHint: item.priorityHint,
      sourceKey: item.sourceKey,
      alreadyCached: item.alreadyCached,
    })),
    {
      task: "detail",
      nowMs: dependencies.nowMs,
      foregroundActive: dependencies.foregroundActive,
      foregroundPendingCount: dependencies.foregroundPendingCount,
      freshPendingCountOverride: dependencies.freshPendingCountOverride,
      backlogBatchSizeOverride: Math.min(12, batchSize),
      pruneDetailMaxChars: 4_500,
      config,
    },
  );

  const batchesToRun =
    !config.enabled || config.shadowMode
      ? [
          {
            batchId: "legacy:detail#1",
            groupKey: "detail:legacy:mixed:short:normal:any",
            task: "detail" as const,
            deadlineBucket: "backlog" as const,
            language: "mixed" as const,
            lengthTier: "short" as const,
            riskTier: "normal" as const,
            priority: "background" as const,
            targetBatchSize: items.length,
            estimatedChars: 0,
            isolatedUltraLong: false,
            items: plan.batches.flatMap((batch) => batch.items),
          },
        ]
      : plan.batches;

  let translated = plan.cachedItems.length;
  let skippedItems = 0;
  let failed = 0;
  let retriedBadItems = 0;
  let unavailable = false;
  const batchSizes: number[] = [];

  const executeOne = async (
    item: PendingDetailItem,
    priority: "realtime" | "high" | "background",
    isRetry = false,
  ): Promise<{ id: string; cached?: boolean } | null> => {
    // The shared AI guard can hold a call while a status refresh or an
    // operator action moves the item; re-check it before spending one.
    if (
      dependencies.revalidateItem &&
      !(await dependencies.revalidateItem(item))
    )
      return null;
    const response = await runAutomaticAiTask(
      `detail:${isRetry ? "retry:" : ""}${item.id}`,
      () =>
        fetchTranslationWithRetry(
          `${baseUrl}/analysis/item/${encodeURIComponent(item.id)}?costPolicy=free_only`,
          fetcher,
          wait,
          isRetry ? 1 : 4,
          priority === "background" ? undefined : priority,
        ),
      undefined,
      { authorization: "free" },
    );
    const payload = (await response.json()) as {
      translation?: unknown;
      cached?: boolean;
    };
    if (!payload.translation)
      throw new Error(`Detail translation returned no item for ${item.id}`);
    return { id: item.id, cached: Boolean(payload.cached) };
  };

  for (const batch of batchesToRun) {
    const startedAt = Date.now();
    const sliceItems = batch.items.map((entry) => entry.payload);
    batchSizes.push(sliceItems.length);

    const results = await Promise.allSettled(
      sliceItems.map((item) => executeOne(item, batch.priority, false)),
    );

    let batchPassed = 0;
    let batchFailed = 0;
    let batchCacheHits = 0;
    let batchRetried = 0;
    const retryableBadItems: PendingDetailItem[] = [];

    for (let i = 0; i < results.length; i += 1) {
      const result = results[i]!;
      const item = sliceItems[i]!;
      if (result.status === "fulfilled") {
        if (result.value == null) {
          skippedItems += 1;
        } else {
          batchPassed += 1;
          if (result.value.cached) batchCacheHits += 1;
        }
      } else if (isAutomaticAiUnavailable(result.reason)) {
        unavailable = true;
        batchFailed += 1;
      } else if (maxBadItemRetries > 0) {
        retryableBadItems.push(item);
      } else {
        batchFailed += 1;
      }
    }

    // Partial failure: keep all verified sibling items and retry ONLY bad items.
    if (!unavailable && retryableBadItems.length > 0) {
      for (const badItem of retryableBadItems) {
        let recovered = false;
        for (let retry = 0; retry < maxBadItemRetries; retry += 1) {
          batchRetried += 1;
          retriedBadItems += 1;
          try {
            const retried = await executeOne(badItem, batch.priority, true);
            if (retried == null) {
              skippedItems += 1;
              recovered = true;
              break;
            }
            batchPassed += 1;
            if (retried.cached) batchCacheHits += 1;
            recovered = true;
            break;
          } catch (retryErr) {
            if (isAutomaticAiUnavailable(retryErr)) {
              unavailable = true;
              break;
            }
          }
        }
        if (!recovered) batchFailed += 1;
        if (unavailable) break;
      }
    }

    translated += batchPassed;
    failed += batchFailed;

    recorder.record({
      groupKey: batch.groupKey,
      task: "detail",
      deadlineBucket: batch.deadlineBucket,
      language: batch.language,
      lengthTier: batch.lengthTier,
      riskTier: batch.riskTier,
      plannedItems: sliceItems.length,
      sentItems: sliceItems.length,
      passedItems: batchPassed,
      failedItems: batchFailed,
      retriedBadItems: batchRetried,
      cacheHits: batchCacheHits,
      truncatedItems: batch.items.filter((entry) => entry.pruned?.truncated)
        .length,
      durationMs: Date.now() - startedAt,
    });
  }

  const remaining = await dependencies.countPending();
  if (failed > 0)
    console.warn(
      JSON.stringify({
        event: "detail_translation_batch_deferred",
        batchSize: items.length,
        translated,
        failed,
        remaining,
      }),
    );

  const baseResult: {
    translated: number;
    failed: number;
    remaining: number;
    skippedItems?: number;
    deferred?: boolean;
    deferredBacklogCount?: number;
    retriedBadItems?: number;
    cachedHits?: number;
    batchSizes?: number[];
    surgePolicy?: SurgePolicyDecision;
    telemetry?: BatchGroupMetrics[];
  } = {
    translated,
    failed,
    remaining,
    ...(skippedItems ? { skippedItems } : {}),
    ...(unavailable ? { deferred: true } : {}),
  };

  if (dependencies.includeTelemetry) {
    baseResult.deferredBacklogCount = plan.deferredBacklogItems.length;
    baseResult.retriedBadItems = retriedBadItems;
    baseResult.cachedHits = plan.cachedItems.length;
    baseResult.batchSizes = batchSizes;
    baseResult.surgePolicy = plan.surgePolicy;
    baseResult.telemetry = recorder.snapshot();
  }
  return baseResult;
}

/**
 * Detail translation is wanted for live listings and for purchased items
 * (inventory data), but never for ignored or card listings, and never for
 * archived or terminal listings that were not purchased.
 */
const detailTranslationItemWhere: Prisma.ItemWhereInput = {
  deletedAt: null,
  ignored: false,
  categoryToyType: { not: ToyType.card },
  OR: [
    {
      archivedAt: null,
      status: { in: [ItemStatus.active, ItemStatus.unknown] },
    },
    { purchaseRecord: { isNot: null } },
  ],
};

async function itemStillEligibleForDetailTranslation(itemId: string) {
  const row = await prisma.item.findFirst({
    where: {
      id: itemId,
      ...detailTranslationItemWhere,
      translationStatus: { not: "completed" },
    },
    select: { id: true },
  });
  return row != null;
}

async function findPendingHistoricalItems(
  limit: number,
): Promise<PendingDetailItem[]> {
  const commonWhere = detailTranslationItemWhere;
  const select = {
    id: true,
    titleRaw: true,
    descriptionRaw: true,
    detectedAt: true,
    auctionEndAt: true,
  } satisfies Prisma.ItemSelect;

  const pending = await prisma.item.findMany({
    where: {
      ...commonWhere,
      translationStatus: "pending",
    },
    select,
    orderBy: [{ detectedAt: "asc" }, { id: "asc" }],
    take: limit,
  });
  if (pending.length >= limit) return pending;
  const failed = await prisma.item.findMany({
    where: { ...commonWhere, translationStatus: "failed" },
    select,
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: limit - pending.length,
  });
  if (pending.length + failed.length >= limit) return [...pending, ...failed];
  // A request interrupted by an API/container restart can leave a row in
  // processing. Do not duplicate live calls; reclaim only genuinely stale
  // rows after the ordinary pending and failed backlog has been considered.
  const staleProcessing = await prisma.item.findMany({
    where: {
      ...commonWhere,
      translationStatus: "processing",
      updatedAt: { lt: new Date(Date.now() - 15 * 60_000) },
    },
    select,
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: limit - pending.length - failed.length,
  });
  return [...pending, ...failed, ...staleProcessing];
}

async function countPendingHistoricalItems() {
  return prisma.item.count({
    where: {
      ...detailTranslationItemWhere,
      translationStatus: { not: "completed" },
    },
  });
}

export async function processDetailTranslation(options?: {
  foregroundActive?: boolean;
  includeTelemetry?: boolean;
}) {
  return processDetailTranslationBatch({
    findPending: findPendingHistoricalItems,
    countPending: countPendingHistoricalItems,
    revalidateItem: (item) => itemStillEligibleForDetailTranslation(item.id),
    fetcher: fetch,
    apiBaseUrl: normalizeHttpBaseUrl(process.env.API_INTERNAL_URL),
    batchSize: Number(process.env.DETAIL_TRANSLATION_BATCH_SIZE ?? 8),
    maxBadItemRetries: 1,
    foregroundActive: options?.foregroundActive,
    includeTelemetry: options?.includeTelemetry,
  });
}
