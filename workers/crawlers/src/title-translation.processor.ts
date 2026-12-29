import { prisma } from "@tokusatsu/db";
import {
  BatchTelemetryRecorder,
  normalizeHttpBaseUrl,
  planUnifiedBatches,
  unifiedBatcherConfigFromEnv,
  verifyProtectedTokensPreserved,
  type BatchGroupMetrics,
  type SurgePolicyDecision,
  type UnifiedBatcherConfig,
} from "@tokusatsu/shared";
import {
  AutomaticAiDeferredError,
  automaticBackgroundAiEnabled,
  backgroundAiFetch,
} from "./background-ai-guard.js";

export type TitleTranslationCandidate = {
  id: string;
  titleRaw: string;
  detectedAt?: Date | string | null;
  auctionEndAt?: Date | string | null;
  priorityHint?: "realtime" | "high" | "background";
  sourceKey?: string;
  alreadyCached?: boolean;
};

export type TitleTranslationBatchDependencies = {
  items: readonly TitleTranslationCandidate[];
  countPending: () => Promise<number>;
  apiBaseUrl?: string;
  fetcher?: typeof fetch;
  nowMs?: number;
  foregroundActive?: boolean;
  foregroundPendingCount?: number;
  freshPendingCountOverride?: number;
  realtimeBatchSizeOverride?: number;
  backlogBatchSizeOverride?: number;
  maxBatchChars?: number;
  sharedTextCache?: Map<string, string>;
  config?: UnifiedBatcherConfig;
  includeTelemetry?: boolean;
};

export type TitleTranslationBatchResult = {
  translated: number;
  remaining: number;
  failed?: number;
  deferred?: boolean;
  reason?: string;
  retryAfter?: string;
  deferredBacklogCount?: number;
  retriedBadItems?: number;
  cachedHits?: number;
  batchSizes?: number[];
  surgePolicy?: SurgePolicyDecision;
  telemetry?: BatchGroupMetrics[];
};

function canonicalTitleKey(text: string): string {
  return text.normalize("NFKC").trim();
}

function isVerifiedTitleTranslation(source: string, translated: unknown): translated is string {
  if (typeof translated !== "string" || !translated.trim()) return false;
  const check = verifyProtectedTokensPreserved(source, translated);
  return check.ok;
}

/**
 * K08 Unified title translation executor:
 * - Packs items homogeneously by (deadline, language, lengthTier, riskTier).
 * - Fresh/urgent items run in realtime micro-batches (1/3/8) without waiting for 30.
 * - Backlog/stock items pack into 15/30/50 (default 30) and yield on surge (90/300)
 *   or foreground preemption.
 * - Isolates ultra-long Japanese titles into single-item batches.
 * - Retries ONLY bad items on partial quality failure (e.g. dropped trailing negation),
 *   retaining verified sibling translations and sharing one canonical cache.
 */
export async function processTitleTranslationBatch(
  deps: TitleTranslationBatchDependencies,
): Promise<TitleTranslationBatchResult> {
  if (!automaticBackgroundAiEnabled()) {
    return {
      translated: 0,
      remaining: 0,
      deferred: true,
      reason: "background_automation_not_authorized",
    };
  }
  if (deps.items.length === 0) {
    return { translated: 0, remaining: 0 };
  }

  const config = deps.config ?? unifiedBatcherConfigFromEnv();
  const apiBase = normalizeHttpBaseUrl(
    deps.apiBaseUrl ?? process.env.API_INTERNAL_URL,
  );
  const sharedCache = deps.sharedTextCache ?? new Map<string, string>();
  const recorder = new BatchTelemetryRecorder();

  const plan = planUnifiedBatches(
    deps.items.map((item) => ({
      id: item.id,
      text: item.titleRaw,
      payload: item,
      detectedAt: item.detectedAt,
      auctionEndAt: item.auctionEndAt,
      priorityHint: item.priorityHint,
      sourceKey: item.sourceKey,
      alreadyCached:
        item.alreadyCached || sharedCache.has(canonicalTitleKey(item.titleRaw)),
    })),
    {
      task: "title",
      nowMs: deps.nowMs,
      foregroundActive: deps.foregroundActive,
      foregroundPendingCount: deps.foregroundPendingCount,
      freshPendingCountOverride: deps.freshPendingCountOverride,
      realtimeBatchSizeOverride: deps.realtimeBatchSizeOverride,
      backlogBatchSizeOverride: deps.backlogBatchSizeOverride,
      maxBatchChars: deps.maxBatchChars,
      config,
    },
  );

  // K19 shadow/disabled switch: when unified batcher is disabled, dispatch all
  // non-cached items in one legacy FIFO batch while still logging the shadow plan.
  const batchesToRun =
    !config.enabled || config.shadowMode
      ? plan.batches.length > 0
        ? [
            {
              batchId: "legacy:title#1",
              groupKey: "title:legacy:mixed:short:normal:any",
              task: "title" as const,
              deadlineBucket: "backlog" as const,
              language: "mixed" as const,
              lengthTier: "short" as const,
              riskTier: "normal" as const,
              priority: "background" as const,
              targetBatchSize: deps.items.length,
              estimatedChars: deps.items.reduce(
                (sum, item) => sum + item.titleRaw.length,
                0,
              ),
              isolatedUltraLong: false,
              items: plan.batches.flatMap((batch) => batch.items),
            },
          ]
        : []
      : plan.batches;

  let totalTranslated = plan.cachedItems.length;
  let totalFailed = 0;
  let totalRetriedBad = 0;
  const cachedHits = plan.cachedItems.length;
  const batchSizes: number[] = [];

  const timeoutMs = Math.max(
    250_000,
    Math.min(
      Number(process.env.AI_GATEWAY_CLIENT_TIMEOUT_MS ?? 270_000),
      300_000,
    ),
  );

  const sendSlice = async (
    slice: readonly TitleTranslationCandidate[],
    priority: "realtime" | "high" | "background",
    keyPrefix: string,
  ): Promise<string[]> => {
    const response = await backgroundAiFetch(
      `${keyPrefix}:${slice.map((item) => item.id).join(",")}`,
      `${apiBase}/analysis/translate?costPolicy=free_only`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "x-ai-priority": priority,
        },
        body: JSON.stringify({
          texts: slice.map((item) => item.titleRaw),
          itemIds: slice.map((item) => item.id),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      },
      { authorization: "free", fetcher: deps.fetcher },
    );
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `AI Gateway title translation ${response.status}${body ? `: ${body.slice(0, 160)}` : ""}`,
      );
    }
    const payload = (await response.json()) as { translations?: unknown };
    if (
      !Array.isArray(payload.translations) ||
      payload.translations.length !== slice.length
    ) {
      throw new Error("AI Gateway title translation returned invalid data");
    }
    return payload.translations.map((entry) =>
      typeof entry === "string" ? entry.trim() : "",
    );
  };

  try {
    for (const batch of batchesToRun) {
      const startedAt = Date.now();
      const sliceItems = batch.items.map((entry) => entry.payload);
      batchSizes.push(sliceItems.length);

      const firstPass = await sendSlice(sliceItems, batch.priority, "title");
      const badItems: TitleTranslationCandidate[] = [];
      let batchPassed = 0;

      for (let i = 0; i < sliceItems.length; i += 1) {
        const candidate = sliceItems[i]!;
        const translated = firstPass[i];
        if (isVerifiedTitleTranslation(candidate.titleRaw, translated)) {
          sharedCache.set(canonicalTitleKey(candidate.titleRaw), translated);
          batchPassed += 1;
        } else {
          badItems.push(candidate);
        }
      }

      // Partial failure: keep all verified items and retry ONLY bad items once.
      let batchRetried = 0;
      let batchFailed = 0;
      if (badItems.length > 0) {
        batchRetried = badItems.length;
        totalRetriedBad += badItems.length;
        const retryPass = await sendSlice(
          badItems,
          batch.priority,
          "title-retry",
        );
        for (let i = 0; i < badItems.length; i += 1) {
          const candidate = badItems[i]!;
          const translated = retryPass[i];
          if (isVerifiedTitleTranslation(candidate.titleRaw, translated)) {
            sharedCache.set(canonicalTitleKey(candidate.titleRaw), translated);
            batchPassed += 1;
          } else {
            batchFailed += 1;
          }
        }
      }

      totalTranslated += batchPassed;
      totalFailed += batchFailed;

      recorder.record({
        groupKey: batch.groupKey,
        task: "title",
        deadlineBucket: batch.deadlineBucket,
        language: batch.language,
        lengthTier: batch.lengthTier,
        riskTier: batch.riskTier,
        plannedItems: sliceItems.length,
        sentItems: sliceItems.length,
        passedItems: batchPassed,
        failedItems: batchFailed,
        retriedBadItems: batchRetried,
        cacheHits: 0,
        durationMs: Date.now() - startedAt,
      });
    }

    const remaining = await deps.countPending();
    if (!deps.includeTelemetry) {
      return { translated: totalTranslated, remaining };
    }
    return {
      translated: totalTranslated,
      remaining,
      failed: totalFailed,
      deferredBacklogCount: plan.deferredBacklogItems.length,
      retriedBadItems: totalRetriedBad,
      cachedHits,
      batchSizes,
      surgePolicy: plan.surgePolicy,
      telemetry: recorder.snapshot(),
    };
  } catch (error) {
    const remaining = await deps.countPending();
    if (error instanceof AutomaticAiDeferredError) {
      return {
        translated: totalTranslated,
        remaining,
        deferred: true,
        reason: "ai_gateway_unavailable",
        retryAfter: error.retryAt.toISOString(),
        ...(deps.includeTelemetry
          ? {
              deferredBacklogCount: plan.deferredBacklogItems.length,
              retriedBadItems: totalRetriedBad,
              cachedHits,
              batchSizes,
              surgePolicy: plan.surgePolicy,
              telemetry: recorder.snapshot(),
            }
          : {}),
      };
    }
    console.warn(
      JSON.stringify({
        event: "title_translation_batch_deferred",
        batchSize: deps.items.length,
        translated: totalTranslated,
        remaining,
        error: String(error).slice(0, 300),
      }),
    );
    return {
      translated: totalTranslated,
      remaining,
      deferred: true,
      ...(deps.includeTelemetry
        ? {
            failed: totalFailed,
            deferredBacklogCount: plan.deferredBacklogItems.length,
            retriedBadItems: totalRetriedBad,
            cachedHits,
            batchSizes,
            surgePolicy: plan.surgePolicy,
            telemetry: recorder.snapshot(),
          }
        : {}),
    };
  }
}

/**
 * The worker only talks to the backend. Provider selection, credentials,
 * retries, JSON validation, batch splitting, caching and audit logging belong
 * to AI Gateway / AnalysisService.
 */
export async function processTitleTranslation(options?: {
  foregroundActive?: boolean;
  includeTelemetry?: boolean;
}) {
  if (!automaticBackgroundAiEnabled())
    return { skipped: "background_automation_not_authorized" } as const;
  const configuredBatchSize = Number(
    process.env.TITLE_TRANSLATION_BATCH_SIZE ?? 60,
  );
  const fetchPoolSize = Math.max(
    1,
    Math.min(
      100,
      Number.isFinite(configuredBatchSize)
        ? Math.floor(configuredBatchSize)
        : 60,
    ),
  );
  const items = await prisma.item.findMany({
    where: {
      titleZh: null,
      archivedAt: null,
      deletedAt: null,
      ignored: false,
      purchaseRecord: null,
      status: { in: ["active", "unknown"] },
    },
    select: { id: true, titleRaw: true, detectedAt: true, auctionEndAt: true },
    orderBy: [{ detectedAt: "asc" }, { id: "asc" }],
    take: fetchPoolSize,
  });
  if (items.length === 0) return { translated: 0, remaining: 0 };

  return processTitleTranslationBatch({
    items,
    countPending,
    foregroundActive: options?.foregroundActive,
    includeTelemetry: options?.includeTelemetry,
  });
}

function countPending() {
  return prisma.item.count({
    where: {
      titleZh: null,
      archivedAt: null,
      deletedAt: null,
      ignored: false,
      purchaseRecord: null,
      status: { in: ["active", "unknown"] },
    },
  });
}
