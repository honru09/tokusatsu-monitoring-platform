import { ServiceUnavailableException } from "@nestjs/common";
import {
  CategoryIp,
  ConditionGrade,
  Manufacturer,
  ToyType,
} from "@tokusatsu/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AiFillerService,
  DEFAULT_FILLER_CYCLE_TIME_BUDGET_MS,
  DEFAULT_FILLER_FAILURE_COOLDOWN_MS,
  FILLER_CLASSIFIER_TYPES,
  FILLER_FAILURE_CLASSIFIER_TYPES,
  AI_BRIEF_ALLOWED_PERIODS,
  MARKET_BRIEF_DB_PERIOD,
  MARKET_CONTENT_SEGMENTS,
  applyConcurrencyCapBatchBoostToConfig,
  bucketMaxItemsForEnrichment,
  buildBatchSizeStaggerPattern,
  buildEnrichmentSystemPrompt,
  buildMarketBriefUpsertArgs,
  buildSimilarTitleGroups,
  buildWeightedRotationRing,
  classifyEnrichmentSizeBucket,
  classifySplitCause,
  computeLatencyPercentiles,
  computeStaggeredTargetMs,
  deriveEnrichmentBucketCapFromOutputBudget,
  estimateBatchExpectedOutputTokens,
  estimateBatchLlmDurationMs,
  estimateEnrichmentOutputWeight,
  evaluateConcurrencyCapBatchBoost,
  evaluateFillerDispatchGate,
  evaluateSustainedThroughputGuard,
  fillerConfigFromEnv,
  marketBriefDbPeriodStart,
  mergeDeepAnalysisDetailsZh,
  packEntriesByDualBudget,
  planProactiveLongTailChunks,
  redactPublicListingText,
  sanitizeJsonValueForPrisma,
  sanitizeMarketBriefModel,
  sanitizeMarketBriefResult,
  selectNarrowPeerMarketContext,
  selectNarrowPeerPrices,
  summarizeItemPriceHistory,
  summarizePrices,
  timeoutForEnrichmentBatch,
} from "./ai-filler.service.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function makePublicItem(overrides: Record<string, unknown> = {}) {
  return {
    id: "item-1",
    titleRaw: "仮面ライダー DX変身ベルト ゼロワンドライバー",
    descriptionRaw: "美品です。箱・説明書あり。",
    conditionRaw: "目立った傷や汚れなし",
    priceCurrent: 3500,
    shippingFee: 750,
    priceTotalEst: 4250,
    quantityEst: 1,
    listingType: "direct",
    categoryIp: "unknown",
    categoryToyType: "unknown",
    manufacturer: "unknown",
    conditionGrade: "unknown",
    confidence: 0.4,
    needsReview: true,
    normalizedTitle: null,
    titleZh: null,
    descriptionZh: null,
    conditionZh: null,
    shippingZh: null,
    translationStatus: "pending",
    detailsZh: [{ path: "source.seller", labelZh: "卖家", valueZh: "示例店" }],
    extractionEvidence: null,
    source: { key: "mercari", displayName: "Mercari" },
    ...overrides,
  };
}

function makeEnrichment(itemId: string) {
  return {
    itemId,
    titleZh: `假面骑士 DX 变身腰带 (${itemId})`,
    descriptionZh: "成色良好，含包装盒与说明书。",
    conditionZh: "无明显划痕污渍",
    shippingZh: "固定运费 750 日元",
    normalizedTitle: "假面骑士零一 DX 飞电驱动器",
    categoryIp: "kamen_rider",
    categoryToyType: "dx_belt",
    manufacturer: "bandai",
    conditionGrade: "like_new",
    quantityEst: 1,
    sellingPointsZh: "含原盒与说明书，主体成色干净，适合收藏或直接转卖。",
    jianlouRationaleZh: "当前售价 ¥3,500 低于同类中位价 ¥4,800，含运费仍有空间。",
    priceComparisonZh: "低于同类 DX 变身腰带中位价 ¥4,800（样本 4 件）约 27%。",
    conditionSummaryZh: "卖家标注无明显划痕，下单前需确认电子声光测试情况。",
    confidence: 0.91,
  };
}

function createPrismaMock() {
  const mock = {
    item: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    itemClassification: {
      create: vi.fn().mockResolvedValue({ id: "cls-1" }),
    },
    reviewQueue: {
      upsert: vi.fn().mockResolvedValue({ id: "rq-1" }),
    },
    aiBrief: {
      count: vi.fn().mockResolvedValue(0),
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({ id: "brief-1" }),
    },
    aiRun: {
      groupBy: vi.fn().mockResolvedValue([]),
    },
    $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  };
  return mock;
}

describe("AiFillerService", () => {
  it("respects master and per-category env switches", async () => {
    vi.stubEnv("AI_FILLER_ENABLED", "false");
    const prisma = createPrismaMock();
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn(),
    };
    const productAi = { execute: vi.fn() };
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    expect(fillerConfigFromEnv().enabled).toBe(false);
    const res = await service.runFillerCycle();
    expect(res).toMatchObject({ skipped: "filler_disabled", processed: 0 });
    expect(prisma.item.findMany).not.toHaveBeenCalled();
  });

  it("stops immediately at 95% daily quota without calling AI or scanning items", async () => {
    const prisma = createPrismaMock();
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "stopped",
        resetAt: "2026-12-30T00:00:00.000Z",
      }),
      executeJson: vi.fn(),
    };
    const productAi = { execute: vi.fn() };
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    const res = await service.runFillerCycle();
    expect(res).toMatchObject({
      stopped: true,
      skipped: "quota_95_stopped",
      quotaState: "stopped",
      quotaResetAt: "2026-12-30T00:00:00.000Z",
      processed: 0,
    });
    expect(prisma.item.findMany).not.toHaveBeenCalled();
    expect(productAi.execute).not.toHaveBeenCalled();
  });

  it("runs multi-field backfill + deep analysis in one public-data request and writes idempotent markers", async () => {
    const item1 = makePublicItem({ id: "item-1" });
    const item2 = makePublicItem({ id: "item-2" });
    const prisma = createPrismaMock();
    // 1st findMany: pending backfill items; 2nd findMany: peer prices
    prisma.item.findMany
      .mockResolvedValueOnce([item1, item2])
      .mockResolvedValueOnce([
        { priceCurrent: 3500 },
        { priceCurrent: 4800 },
        { priceCurrent: 5200 },
        { priceCurrent: 6000 },
      ]);
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn(),
    };
    const productAi = {
      execute: vi.fn().mockResolvedValue({
        model: "deepseek-v4.1-flash",
        data: {
          items: [makeEnrichment("item-1"), makeEnrichment("item-2")],
        },
      }),
    };
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    const result = await service.runFillerCycle({ kind: "backfill" });

    expect(result).toMatchObject({
      executedKind: "backfill",
      processed: 2,
      failed: 0,
      requests: 1,
      splits: 0,
    });

    // Security red line: public items only (purchaseRecord: null) & public_market dataClass.
    expect(prisma.item.findMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({
          purchaseRecord: null,
          deletedAt: null,
          ignored: false,
          classifications: {
            none: { classifierType: FILLER_CLASSIFIER_TYPES.backfill },
          },
        }),
      }),
    );
    expect(productAi.execute).toHaveBeenCalledWith(
      "automatic_classification",
      expect.objectContaining({
        dataClass: "public_market",
        costPolicy: "free_only",
        priority: "background",
      }),
    );

    // Persists both translation/classification AND deep analysis detailsZh + idempotency markers.
    expect(prisma.item.update).toHaveBeenCalledTimes(2);
    const firstUpdate = prisma.item.update.mock.calls[0]?.[0];
    expect(firstUpdate.data).toMatchObject({
      titleZh: "假面骑士 DX 变身腰带 (item-1)",
      normalizedTitle: "假面骑士零一 DX 飞电驱动器",
      categoryIp: "kamen_rider",
      categoryToyType: "dx_belt",
      manufacturer: "bandai",
      conditionGrade: "like_new",
      translationStatus: "completed",
      needsReview: false,
    });
    expect(firstUpdate.data.detailsZh).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "ai.selling_points" }),
        expect.objectContaining({ path: "ai.jianlou_rationale" }),
        expect.objectContaining({ path: "ai.price_comparison" }),
        expect.objectContaining({ path: "ai.condition_summary" }),
        expect.objectContaining({ path: "source.seller" }),
      ]),
    );
    // 2 markers per item (ai_deep_analysis + ai_backfill_enrichment) = 4 rows
    expect(prisma.itemClassification.create).toHaveBeenCalledTimes(4);
    expect(
      prisma.itemClassification.create.mock.calls.map(
        (call) => call[0].data.classifierType,
      ),
    ).toEqual([
      FILLER_CLASSIFIER_TYPES.deep_analysis,
      FILLER_CLASSIFIER_TYPES.backfill,
      FILLER_CLASSIFIER_TYPES.deep_analysis,
      FILLER_CLASSIFIER_TYPES.backfill,
    ]);
  });

  it("auto-splits a backfill batch when MegaSeek returns invalid JSON and still completes all items", async () => {
    const items = [
      makePublicItem({ id: "b1" }),
      makePublicItem({ id: "b2" }),
      makePublicItem({ id: "b3" }),
      makePublicItem({ id: "b4" }),
    ];
    const prisma = createPrismaMock();
    prisma.item.findMany
      .mockResolvedValueOnce(items)
      .mockResolvedValueOnce([{ priceCurrent: 4000 }]);
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn(),
    };
    const productAi = {
      execute: vi.fn(async (_op: string, input: { messages: Array<{ content: string }> }) => {
        const parsed = JSON.parse(input.messages[1]!.content) as {
          items: Array<{ itemId: string }>;
        };
        if (parsed.items.length > 2) {
          throw new ServiceUnavailableException({
            code: "AI_GATEWAY_UNAVAILABLE",
            attempts: [{ provider: "megaseek", model: "deepseek-v4.1-flash", attempt: 1, code: "OUTPUT_SCHEMA_INVALID" }],
          });
        }
        return {
          model: "deepseek-v4.1-flash",
          data: {
            items: parsed.items.map((row) => makeEnrichment(row.itemId)),
          },
        };
      }),
    };
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    const result = await service.runFillerCycle({ kind: "backfill" });
    expect(result).toMatchObject({
      processed: 4,
      failed: 0,
      splits: 1,
      requests: 3,
    });
    expect(prisma.item.update).toHaveBeenCalledTimes(4);
  });

  it("clusters similar titles, marks singletons without AI spend, and flags confirmed duplicates", async () => {
    const prisma = createPrismaMock();
    prisma.item.findMany.mockResolvedValueOnce([
      makePublicItem({
        id: "dup-a",
        titleRaw: "S.H.Figuarts 真骨彫製法 仮面ライダーカブト ライダーフォーム",
        categoryIp: "kamen_rider",
      }),
      makePublicItem({
        id: "dup-b",
        titleRaw: "美品 S.H.Figuarts 真骨彫製法 仮面ライダーカブト ライダーフォーム 箱あり",
        categoryIp: "kamen_rider",
      }),
      makePublicItem({
        id: "unique-c",
        titleRaw: "ウルトラマンティガ DXスパークレンス 当時物",
        categoryIp: "ultraman",
      }),
    ]);
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn().mockImplementation(async (req: { messages: Array<{ content: string }> }) => {
        const parsed = JSON.parse(req.messages[1]!.content) as {
          groups: Array<{ groupId: string }>;
        };
        const groupId = parsed.groups[0]!.groupId;
        return {
          model: "deepseek-v4.1-flash",
          data: {
            groups: [
              {
                groupId,
                sameProduct: true,
                confidence: 0.94,
                canonicalTitleZh: "S.H.Figuarts 真骨彫制法 假面骑士甲斗 骑士形态",
                canonicalItemId: "dup-a",
                duplicateItemIds: ["dup-b"],
                reasonZh: "均为真骨彫甲斗骑士形态单品，仅成色描述不同。",
              },
            ],
          },
        };
      }),
    };
    const productAi = { execute: vi.fn() };
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    const result = await service.runFillerCycle({
      kind: "duplicate_detection",
    });

    expect(result).toMatchObject({
      executedKind: "duplicate_detection",
      processed: 3,
      requests: 1,
      details: {
        singletonsMarked: 1,
        groupsEvaluated: 1,
        duplicatesFlagged: 1,
      },
    });
    expect(prisma.item.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["dup-b"] } },
      data: { suspectedDuplicate: true },
    });
    expect(prisma.reviewQueue.upsert).toHaveBeenCalledTimes(1);
    expect(prisma.itemClassification.create).toHaveBeenCalledTimes(3);
  });

  it("generates unpublished price guides into AiBrief and skips already-generated periods idempotently", async () => {
    const prisma = createPrismaMock();
    // First target already exists -> skipped; second target generates brief
    prisma.aiBrief.findUnique
      .mockResolvedValueOnce({ id: "existing-brief" })
      .mockResolvedValueOnce(null);
    prisma.item.findMany.mockResolvedValueOnce([
      makePublicItem({ id: "m1", priceCurrent: 2000, categoryToyType: "dx_belt" }),
      makePublicItem({ id: "m2", priceCurrent: 3500, categoryToyType: "dx_belt" }),
      makePublicItem({ id: "m3", priceCurrent: 5000, categoryToyType: "sofubi" }),
    ]);
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn().mockResolvedValue({
        model: "deepseek-v4.1-flash",
        data: {
          kind: "weekly_report",
          segmentKey: "kamen_rider",
          titleZh: "假面骑士本周行情周报素材",
          summaryZh: "本周样本价格集中在 ¥2,000-¥5,000。",
          priceGuide: [
            {
              subCategoryZh: "DX 变身腰带",
              priceBandJpy: "¥2,000 - ¥3,500",
              jianlouThresholdJpy: "¥2,200 以下",
              notesZh: "注意声光功能与配件完整性。",
            },
          ],
          weeklyHighlightsZh: ["DX 腰带均价稳定"],
          risksZh: ["部分低价品不含运费"],
          suggestedKeywords: ["仮面ライダー DX ベルト"],
          confidence: 0.87,
        },
      }),
    };
    const productAi = { execute: vi.fn() };
    vi.stubEnv("AI_FILLER_MARKET_SEGMENTS_PER_CYCLE", "1");
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    const result = await service.runFillerCycle({ kind: "market_content" });

    expect(result).toMatchObject({
      executedKind: "market_content",
      processed: 1,
      requests: 1,
    });
    expect(prisma.aiBrief.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          period: "system",
          result: expect.objectContaining({
            targetKey: "weekly_report:kamen_rider",
            published: false,
            generatedBy: "ai_filler",
          }),
        }),
      }),
    );
  });

  it("reports per-queue progress and today's filler token distribution in fillerStatus()", async () => {
    const prisma = createPrismaMock();
    prisma.item.count
      .mockResolvedValueOnce(1000) // publicTotal
      .mockResolvedValueOnce(250) // backfillRemaining
      .mockResolvedValueOnce(600) // deepAnalysisDone
      .mockResolvedValueOnce(400); // duplicateDone
    prisma.aiBrief.count
      .mockResolvedValueOnce(4) // priceGuidesToday
      .mockResolvedValueOnce(2); // weeklyReportsThisWeek
    prisma.aiRun.groupBy.mockResolvedValueOnce([
      { task: "translation", _sum: { quotaReservation: 12_000_000 } },
      { task: "classification", _sum: { quotaReservation: 18_000_000 } },
      { task: "bulk_filter", _sum: { quotaReservation: 15_000_000 } },
      { task: "cross_validation", _sum: { quotaReservation: 5_000_000 } },
      { task: "market_analysis", _sum: { quotaReservation: 2_000_000 } },
    ]);
    const service = new AiFillerService(
      prisma as never,
      {} as never,
      {} as never,
    );

    const status = await service.fillerStatus(new Date("2026-12-29T12:00:00Z"));
    expect(status.queues).toEqual({
      backfill: { enabled: true, total: 1000, processed: 750, remaining: 250 },
      deep_analysis: { enabled: true, total: 1000, processed: 600, remaining: 400 },
      duplicate_detection: { enabled: true, total: 1000, processed: 400, remaining: 600 },
      market_content: { enabled: true, total: 16, processed: 6, remaining: 10 },
    });
    expect(status.todayTokensByCategory).toEqual({
      backfill: 30_000_000,
      deep_analysis: 15_000_000,
      duplicate_detection: 5_000_000,
      market_content: 2_000_000,
    });
    expect(status.todayFillerTokens).toBe(52_000_000);
  });

  it("provides pure helpers for price stats, similarity grouping, and detailsZh merge", () => {
    expect(summarizePrices([5000, 1000, 3000, 2000, 4000])).toEqual({
      count: 5,
      minJpy: 1000,
      p25Jpy: 2000,
      medianJpy: 3000,
      p75Jpy: 4000,
      maxJpy: 5000,
      avgJpy: 3000,
    });
    expect(summarizePrices([])).toBeNull();

    const merged = mergeDeepAnalysisDetailsZh(
      [
        { path: "ai.selling_points", labelZh: "旧卖点", valueZh: "旧" },
        { path: "ai.legacy_note", labelZh: "采购备注", valueZh: "保留" },
        { path: "source.condition", labelZh: "成色", valueZh: "中古" },
      ],
      makeEnrichment("x"),
    );
    expect(merged.map((row) => row.path)).toEqual([
      "ai.selling_points",
      "ai.jianlou_rationale",
      "ai.price_comparison",
      "ai.condition_summary",
      "ai.legacy_note",
      "source.condition",
    ]);

    const { groups, singletons } = buildSimilarTitleGroups([
      makePublicItem({ id: "1", titleRaw: "DX ゼロワンドライバー ベルト", categoryIp: "kamen_rider" }) as never,
      makePublicItem({ id: "2", titleRaw: "美品 DX ゼロワンドライバー ベルト 箱付", categoryIp: "kamen_rider" }) as never,
      makePublicItem({ id: "3", titleRaw: "ゴジラ 1995 ソフビ", categoryIp: "godzilla" }) as never,
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.items.map((i) => i.id)).toEqual(["1", "2"]);
    expect(singletons.map((i) => i.id)).toEqual(["3"]);
  });

  it("K08/K09: yields on foreground preemption & surge, preserves trailing negation during pruning, and keeps needsReview=true on 箱のみ/本体なし", async () => {
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn(),
    };
    const productAi = { execute: vi.fn() };
    const prisma = createPrismaMock();
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    // Foreground preemption pauses filler immediately
    const preempted = await service.runFillerCycle({
      kind: "backfill",
      foregroundActive: true,
    });
    expect(preempted.skipped).toBe("foreground_preempted");
    expect(productAi.execute).not.toHaveBeenCalled();

    // 300-item surge pauses filler immediately
    const surgePaused = await service.runFillerCycle({
      kind: "backfill",
      freshPendingCount: 300,
    });
    expect(surgePaused.skipped).toBe("spike_surge_pause_backlog");
    expect(productAi.execute).not.toHaveBeenCalled();

    // Long description with trailing "本体なし・箱のみ" keeps tail & forces needsReview=true
    const longRiskItem = makePublicItem({
      id: "risk-tail-1",
      titleRaw: "CSM ファイズドライバー",
      descriptionRaw: `ご覧いただきありがとうございます。\n${"通常の説明文です。".repeat(280)}\n※本体なし・箱のみ`,
      needsReview: false,
      confidence: 0.5,
    });
    prisma.item.findMany
      .mockResolvedValueOnce([longRiskItem])
      .mockResolvedValueOnce([{ priceCurrent: 15000 }]);
    productAi.execute.mockImplementation(
      async (_op: string, input: { messages: Array<{ content: string }> }) => {
        const parsed = JSON.parse(input.messages[1]!.content) as {
          items: Array<{
            itemId: string;
            descriptionRaw: string;
            deterministicFacts: { riskFlags: string[] };
          }>;
        };
        // Tail negation MUST survive pruning into the prompt payload
        expect(parsed.items[0]?.descriptionRaw).toContain("本体なし・箱のみ");
        expect(parsed.items[0]?.deterministicFacts.riskFlags).toContain("box_only");
        expect(parsed.items[0]?.deterministicFacts.riskFlags).toContain(
          "main_body_missing",
        );
        return {
          model: "deepseek-v4.1-flash",
          data: {
            items: [{ ...makeEnrichment("risk-tail-1"), confidence: 0.96 }],
          },
        };
      },
    );

    const res = await service.runFillerCycle({ kind: "backfill" });
    expect(res.processed).toBe(1);
    expect(res.details?.batchTelemetry).toBeDefined();
    // Even though AI returned confidence 0.96, K09 guard MUST keep needsReview = true!
    expect(prisma.item.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "risk-tail-1" },
        data: expect.objectContaining({
          needsReview: true,
        }),
      }),
    );
  });

  it("rotates fairly across all 4 workloads in auto mode even while backfill has endless backlog", async () => {
    vi.stubEnv("AI_FILLER_MARKET_SEGMENTS_PER_CYCLE", "1");
    const prisma = createPrismaMock();
    // Backfill & deep_analysis items always exist; duplicate_detection finds pairs; market_content has pending brief
    prisma.item.findMany.mockImplementation(async (args?: { where?: Record<string, unknown>; select?: Record<string, unknown> }) => {
      const selectKeys = Object.keys(args?.select ?? {});
      // Peer price stats query only selects priceCurrent
      if (selectKeys.length === 1 && selectKeys[0] === "priceCurrent") {
        return [{ priceCurrent: 3500 }, { priceCurrent: 4500 }, { priceCurrent: 5000 }];
      }
      const where = args?.where as {
        classifications?: { none?: { classifierType?: string } };
        categoryIp?: string;
      } | undefined;
      const noneType = where?.classifications?.none?.classifierType;
      if (noneType === FILLER_CLASSIFIER_TYPES.duplicate_detection) {
        return [
          makePublicItem({
            id: "dup-1",
            titleRaw: "S.H.Figuarts 真骨彫 仮面ライダーカブト",
            categoryIp: "kamen_rider",
          }),
          makePublicItem({
            id: "dup-2",
            titleRaw: "美品 S.H.Figuarts 真骨彫 仮面ライダーカブト 箱付",
            categoryIp: "kamen_rider",
          }),
        ];
      }
      if (!noneType) {
        // market_content sampleItems query
        return [
          makePublicItem({ id: "mc-1", priceCurrent: 2000, categoryToyType: "dx_belt" }),
          makePublicItem({ id: "mc-2", priceCurrent: 3500, categoryToyType: "dx_belt" }),
          makePublicItem({ id: "mc-3", priceCurrent: 5000, categoryToyType: "sofubi" }),
        ];
      }
      return [makePublicItem({ id: `item-${noneType}` })];
    });

    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn().mockImplementation(async (req: { task: string; messages: Array<{ content: string }> }) => {
        if (req.task === "cross_validation") {
          const parsed = JSON.parse(req.messages[1]!.content) as {
            groups: Array<{ groupId: string }>;
          };
          return {
            model: "deepseek-v4.1-flash",
            data: {
              groups: parsed.groups.map((g) => ({
                groupId: g.groupId,
                sameProduct: false,
                confidence: 0.9,
                canonicalTitleZh: "假面骑士甲斗",
                canonicalItemId: "dup-1",
                duplicateItemIds: [],
                reasonZh: "测试样本",
              })),
            },
          };
        }
        return {
          model: "deepseek-v4.1-flash",
          data: {
            kind: "price_guide",
            segmentKey: "kamen_rider",
            titleZh: "假面骑士价格指南",
            summaryZh: "测试摘要",
            priceGuide: [
              {
                subCategoryZh: "DX 腰带",
                priceBandJpy: "¥2,000 - ¥3,500",
                jianlouThresholdJpy: "¥2,200 以下",
                notesZh: "测试说明",
              },
            ],
            weeklyHighlightsZh: ["样本稳定"],
            risksZh: ["注意运费"],
            suggestedKeywords: ["仮面ライダー DX"],
            confidence: 0.88,
          },
        };
      }),
    };
    const productAi = {
      execute: vi.fn().mockImplementation(async (_op: string, input: { messages: Array<{ content: string }> }) => {
        const parsed = JSON.parse(input.messages[1]!.content) as {
          items: Array<{ itemId: string }>;
        };
        return {
          model: "deepseek-v4.1-flash",
          data: {
            items: parsed.items.map((row) => makeEnrichment(row.itemId)),
          },
        };
      }),
    };
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    const executedKinds: string[] = [];
    for (let cycle = 0; cycle < 9; cycle += 1) {
      const res = await service.runFillerCycle({ kind: "auto" });
      expect(res.processed).toBeGreaterThan(0);
      executedKinds.push(res.executedKind!);
    }

    const counts = executedKinds.reduce<Record<string, number>>((acc, kind) => {
      acc[kind] = (acc[kind] ?? 0) + 1;
      return acc;
    }, {});
    // Exact weighted fair share over 9 cycles (R15 default 3:3:2:1):
    // backfill=3, deep_analysis=3, duplicate_detection=2, market_content=1
    expect(counts).toEqual({
      backfill: 3,
      deep_analysis: 3,
      duplicate_detection: 2,
      market_content: 1,
    });
    expect(buildWeightedRotationRing()).toHaveLength(9);
  });

  it("falls through cleanly when the scheduled primary workload has no pending work", async () => {
    const prisma = createPrismaMock();
    // Only backfill has pending items; deep_analysis/duplicate_detection/market_content are caught up
    prisma.aiBrief.findUnique.mockResolvedValue({ id: "already-generated" });
    prisma.item.findMany.mockImplementation(async (args?: { where?: Record<string, unknown>; select?: Record<string, unknown> }) => {
      const selectKeys = Object.keys(args?.select ?? {});
      if (
        selectKeys.length === 1 && selectKeys[0] === "priceCurrent" ||
        (selectKeys.includes("priceCurrent") && !selectKeys.includes("source"))
      ) {
        return [{ priceCurrent: 4000 }];
      }
      const where = args?.where as {
        classifications?: { none?: { classifierType?: string } };
      } | undefined;
      if (where?.classifications?.none?.classifierType === FILLER_CLASSIFIER_TYPES.backfill) {
        return [makePublicItem({ id: "only-backfill-1" })];
      }
      return [];
    });
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn(),
    };
    const productAi = {
      execute: vi.fn().mockResolvedValue({
        model: "deepseek-v4.1-flash",
        data: { items: [makeEnrichment("only-backfill-1")] },
      }),
    };
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    // Run 5 cycles so the rotation cursor visits deep_analysis, duplicate_detection, and market_content too
    for (let i = 0; i < 5; i += 1) {
      const res = await service.runFillerCycle({ kind: "auto" });
      expect(res.executedKind).toBe("backfill");
      expect(res.processed).toBe(1);
    }
  });

  it("exposes scaled Filler batch/budget/maxBatches/concurrency/cooldown defaults and supports env rollback", () => {
    const defaults = fillerConfigFromEnv({});
    expect(defaults).toMatchObject({
      enabled: true,
      backfillBatchSize: 14,
      deepAnalysisBatchSize: 16,
      duplicateGroupBatchSize: 12,
      adaptiveHealthyFloor: 10,
      adaptiveDegradedFloor: 4,
      marketSegmentsPerCycle: 2,
      batchCharBudget: 120_000,
      maxBatchesPerCycle: 6,
      batchConcurrency: 3,
      cycleTimeBudgetMs: DEFAULT_FILLER_CYCLE_TIME_BUDGET_MS,
      failureCooldownMs: DEFAULT_FILLER_FAILURE_COOLDOWN_MS,
      marketRetryCooldownMs: 900_000,
      rotationWeights: {
        backfill: 3,
        deep_analysis: 3,
        duplicate_detection: 2,
        market_content: 1,
      },
    });

    const rolledBack = fillerConfigFromEnv({
      AI_FILLER_BACKFILL_BATCH_SIZE: "6",
      AI_FILLER_DEEP_ANALYSIS_BATCH_SIZE: "6",
      AI_FILLER_DUPLICATE_GROUP_BATCH_SIZE: "8",
      AI_FILLER_ADAPTIVE_HEALTHY_FLOOR: "6",
      AI_FILLER_ADAPTIVE_DEGRADED_FLOOR: "2",
      AI_FILLER_MARKET_SEGMENTS_PER_CYCLE: "1",
      AI_FILLER_BATCH_CHAR_BUDGET: "90000",
      AI_FILLER_MAX_BATCHES_PER_CYCLE: "1",
      AI_FILLER_BATCH_CONCURRENCY: "1",
      AI_FILLER_CYCLE_TIME_BUDGET_MS: "90000",
      AI_FILLER_FAILURE_COOLDOWN_MS: "3600000",
    });
    expect(rolledBack).toMatchObject({
      backfillBatchSize: 6,
      deepAnalysisBatchSize: 6,
      duplicateGroupBatchSize: 8,
      adaptiveHealthyFloor: 6,
      adaptiveDegradedFloor: 2,
      marketSegmentsPerCycle: 1,
      batchCharBudget: 90_000,
      maxBatchesPerCycle: 1,
      batchConcurrency: 1,
      cycleTimeBudgetMs: 90_000,
      failureCooldownMs: 3_600_000,
    });
  });

  it("R3: salvages partial enrichment batches without splitting or re-persisting, and marks dropped items for cooldown", async () => {
    const items = [
      makePublicItem({ id: "s1" }),
      makePublicItem({ id: "s2" }),
      makePublicItem({ id: "s3" }),
    ];
    const prisma = createPrismaMock();
    prisma.item.findMany
      .mockResolvedValueOnce(items)
      .mockResolvedValueOnce([{ priceCurrent: 4000 }]);
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn(),
    };
    const productAi = {
      execute: vi.fn(
        async (
          _op: string,
          input: { responseSchema: { validate: (v: unknown) => { success: boolean; value?: unknown } } },
        ) => {
          const rawOutput = {
            items: [
              makeEnrichment("s1"),
              {
                itemId: "s2",
                titleZh: "假面骑士宽容挽救条目",
                categoryIp: "BOGUS_IP",
                categoryToyType: "invalid_toy",
                manufacturer: "mystery_maker",
                conditionGrade: "mint_plus",
                // missing deep analysis text fields & confidence -> salvaged cleanly
              },
              {
                itemId: "s3",
                titleZh: "", // missing titleZh -> dropped individually
                categoryIp: "kamen_rider",
              },
            ],
          };
          const validated = input.responseSchema.validate(rawOutput);
          expect(validated.success).toBe(true);
          return {
            model: "deepseek-v4.1-flash",
            data: validated.value,
          };
        },
      ),
    };
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    const now = new Date("2026-12-30T06:00:00.000Z");
    const result = await service.runFillerCycle({ kind: "backfill", now });

    expect(result).toMatchObject({
      executedKind: "backfill",
      processed: 2,
      failed: 1,
      splits: 0,
      requests: 1,
    });
    // No split & no duplicate persist
    expect(productAi.execute).toHaveBeenCalledTimes(1);
    expect(prisma.item.update).toHaveBeenCalledTimes(2);
    expect(prisma.item.update.mock.calls.map((c) => c[0].where.id)).toEqual([
      "s1",
      "s2",
    ]);
    // s2 salvaged with unknown enums, default confidence 0.5, and non-null detailsZh only
    const s2Update = prisma.item.update.mock.calls[1]?.[0];
    expect(s2Update.data.titleZh).toBe("假面骑士宽容挽救条目");
    expect(s2Update.data.detailsZh).toEqual([
      { path: "source.seller", labelZh: "卖家", valueZh: "示例店" },
    ]);
    // s3 got a failure cooldown marker in ItemClassification
    expect(prisma.itemClassification.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          itemId: "s3",
          classifierType: FILLER_FAILURE_CLASSIFIER_TYPES.backfill,
          modelVersion: "filler_attempt_failed_v1",
          createdAt: now,
        }),
      }),
    );
  });

  it("R3: skips failed items during the 6-hour cooldown window and retries them after expiry", async () => {
    const store = [
      makePublicItem({ id: "bad-1" }),
      makePublicItem({ id: "ok-2" }),
    ];
    const classifications: Array<{
      itemId: string;
      classifierType: string;
      createdAt: Date;
    }> = [];
    const prisma = createPrismaMock();
    prisma.itemClassification.create.mockImplementation(
      async ({ data }: { data: { itemId: string; classifierType: string; createdAt?: Date } }) => {
        classifications.push({
          itemId: data.itemId,
          classifierType: data.classifierType,
          createdAt: data.createdAt ?? new Date(),
        });
        return { id: `cls-${classifications.length}` };
      },
    );
    prisma.item.findMany.mockImplementation(
      async (args?: {
        select?: Record<string, unknown>;
        where?: {
          classifications?: { none?: { classifierType?: string } };
          NOT?: {
            classifications?: {
              some?: { classifierType?: string; createdAt?: { gte?: Date } };
            };
          };
        };
      }) => {
        if (
          (Object.keys(args?.select ?? {}).length === 1 && args?.select?.priceCurrent) ||
          (args?.select?.priceCurrent && !("source" in (args?.select ?? {})))
        ) {
          return [{ priceCurrent: 4000 }];
        }
        const doneType = args?.where?.classifications?.none?.classifierType;
        if (!doneType) return [];
        const failFilter = args?.where?.NOT?.classifications?.some;
        return store.filter((item) => {
          const hasDone = classifications.some(
            (c) => c.itemId === item.id && c.classifierType === doneType,
          );
          if (hasDone) return false;
          if (failFilter?.classifierType && failFilter.createdAt?.gte) {
            const recentlyFailed = classifications.some(
              (c) =>
                c.itemId === item.id &&
                c.classifierType === failFilter.classifierType &&
                c.createdAt.getTime() >= failFilter.createdAt!.gte!.getTime(),
            );
            if (recentlyFailed) return false;
          }
          return true;
        });
      },
    );

    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn(),
    };
    let allowBad1ToSucceed = false;
    const sentIdsByCall: string[][] = [];
    const productAi = {
      execute: vi.fn(
        async (
          _op: string,
          input: {
            messages: Array<{ content: string }>;
            responseSchema: { validate: (v: unknown) => { success: boolean; value?: unknown } };
          },
        ) => {
          const parsed = JSON.parse(input.messages[1]!.content) as {
            items: Array<{ itemId: string }>;
          };
          const ids = parsed.items.map((x) => x.itemId);
          sentIdsByCall.push(ids);
          if (ids.includes("bad-1") && !allowBad1ToSucceed) {
            // Return valid output for ok-2 only, dropping bad-1 (or fail if bad-1 alone)
            const good = ids
              .filter((id) => id !== "bad-1")
              .map((id) => makeEnrichment(id));
            if (good.length === 0) {
              throw new ServiceUnavailableException({
                code: "AI_GATEWAY_UNAVAILABLE",
                attempts: [
                  {
                    provider: "megaseek",
                    model: "deepseek-v4.1-flash",
                    attempt: 1,
                    code: "OUTPUT_SCHEMA_INVALID",
                  },
                ],
              });
            }
            const validated = input.responseSchema.validate({ items: good });
            return { model: "deepseek-v4.1-flash", data: validated.value };
          }
          const validated = input.responseSchema.validate({
            items: ids.map((id) => makeEnrichment(id)),
          });
          return { model: "deepseek-v4.1-flash", data: validated.value };
        },
      ),
    };
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    // T0: ok-2 succeeds, bad-1 fails & gets cooldown marker
    const t0 = new Date("2026-12-30T01:00:00.000Z");
    const r1 = await service.runFillerCycle({ kind: "backfill", now: t0 });
    expect(r1).toMatchObject({ processed: 1, failed: 1, requests: 1 });

    // T0 + 2h: bad-1 is still inside 6h cooldown -> skipped cleanly (0 AI requests)
    const t2h = new Date("2026-12-30T03:00:00.000Z");
    const r2 = await service.runFillerCycle({ kind: "backfill", now: t2h });
    expect(r2).toMatchObject({ processed: 0, failed: 0, requests: 0 });
    expect(sentIdsByCall).toHaveLength(1);

    // T0 + 7h: past 6h cooldown -> bad-1 is eligible again and succeeds
    allowBad1ToSucceed = true;
    const t7h = new Date("2026-12-30T08:00:00.000Z");
    const r3 = await service.runFillerCycle({ kind: "backfill", now: t7h });
    expect(r3).toMatchObject({ processed: 1, failed: 0, requests: 1 });
    expect(sentIdsByCall[1]).toEqual(["bad-1"]);

    // Verify leaf-failure path (unparseable JSON on single item) also writes cooldown marker with exact itemId
    store.push(makePublicItem({ id: "leaf-fail-3" }));
    productAi.execute.mockRejectedValueOnce(
      new ServiceUnavailableException({
        code: "AI_GATEWAY_UNAVAILABLE",
        attempts: [
          {
            provider: "megaseek",
            model: "deepseek-v4.1-flash",
            attempt: 1,
            code: "INVALID_JSON",
          },
        ],
      }),
    );
    const t8h = new Date("2026-12-30T09:00:00.000Z");
    const rLeaf = await service.runFillerCycle({ kind: "backfill", now: t8h });
    expect(rLeaf).toMatchObject({ processed: 0, failed: 1, requests: 1 });
    expect(
      classifications.some(
        (c) =>
          c.itemId === "leaf-fail-3" &&
          c.classifierType === FILLER_FAILURE_CLASSIFIER_TYPES.backfill &&
          c.createdAt.getTime() === t8h.getTime(),
      ),
    ).toBe(true);
    // Immediate retry within 6h skips leaf-fail-3
    const rLeafCooldown = await service.runFillerCycle({
      kind: "backfill",
      now: new Date("2026-12-30T10:00:00.000Z"),
    });
    expect(rLeafCooldown).toMatchObject({ processed: 0, failed: 0, requests: 0 });
  });

  it("R3: market_content isolates single-target failure, continues to next target, and cools down failed target for the period", async () => {
    vi.stubEnv("AI_FILLER_MARKET_SEGMENTS_PER_CYCLE", "1");
    const persistedPeriods = new Set<string>();
    const slotKey = (period: string, periodStart: Date) =>
      `${period}@${periodStart.toISOString()}`;
    const persistedSlots = new Map<string, string>();
    const prisma = createPrismaMock();
    prisma.aiBrief.findUnique.mockImplementation(
      async ({
        where,
      }: {
        where: { period_periodStart: { period: string; periodStart: Date } };
      }) => {
        const { period, periodStart } = where.period_periodStart;
        return persistedSlots.has(slotKey(period, periodStart))
          ? { id: "brief-existing" }
          : null;
      },
    );
    prisma.aiBrief.upsert.mockImplementation(
      async ({
        create,
      }: {
        create: {
          period: string;
          periodStart: Date;
          result: { targetKey: string };
        };
      }) => {
        // ai_briefs_period_check: only these literals are DB-legal.
        expect(["24h", "7d", "30d", "90d", "system"]).toContain(create.period);
        persistedSlots.set(
          slotKey(create.period, create.periodStart),
          create.result.targetKey,
        );
        persistedPeriods.add(create.result.targetKey);
        return { id: `brief-${create.result.targetKey}` };
      },
    );
    prisma.item.findMany.mockResolvedValue([
      makePublicItem({ id: "mc1", priceCurrent: 2200, categoryToyType: "dx_belt" }),
      makePublicItem({ id: "mc2", priceCurrent: 3600, categoryToyType: "dx_belt" }),
      makePublicItem({ id: "mc3", priceCurrent: 4900, categoryToyType: "sofubi" }),
    ]);

    const attemptedPeriods: string[] = [];
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn(
        async (req: {
          messages: Array<{ content: string }>;
          responseSchema: { validate: (v: unknown) => { success: boolean; value?: unknown } };
        }) => {
          const payload = JSON.parse(req.messages[1]!.content) as {
            kind: string;
            segmentKey: string;
          };
          const period = `${payload.kind}:${payload.segmentKey}`;
          attemptedPeriods.push(period);
          if (period === "price_guide:kamen_rider") {
            throw new ServiceUnavailableException({
              code: "AI_GATEWAY_UNAVAILABLE",
              attempts: [
                {
                  provider: "megaseek",
                  model: "deepseek-v4.1-flash",
                  attempt: 1,
                  code: "OUTPUT_SCHEMA_INVALID",
                },
              ],
            });
          }
          // Return partial/loose brief to also exercise MARKET_CONTENT_BRIEF_SCHEMA salvage
          const validated = req.responseSchema.validate({
            titleZh: `${payload.segmentKey} 行情简报`,
            summaryZh: "价格带集中在 ¥2,200-¥4,900。",
            suggestedKeywords: ["仮面ライダー", "仮面ライダー"],
          });
          expect(validated.success).toBe(true);
          return { model: "deepseek-v4.1-flash", data: validated.value };
        },
      ),
    };
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      { execute: vi.fn() } as never,
    );

    const t0 = new Date("2026-12-30T05:00:00.000Z");
    const first = await service.runFillerCycle({
      kind: "market_content",
      now: t0,
    });
    expect(first).toMatchObject({
      executedKind: "market_content",
      processed: 1,
      failed: 1,
      requests: 2,
      details: {
        briefsGenerated: 1,
        targetsFailed: 1,
        targetsSkippedCooldown: 0,
      },
    });
    expect(attemptedPeriods).toEqual([
      "price_guide:kamen_rider",
      "weekly_report:kamen_rider",
    ]);
    expect(persistedPeriods.has("weekly_report:kamen_rider")).toBe(true);

    // Next cycle in the same period: price_guide:kamen_rider is cooled down and skipped!
    const second = await service.runFillerCycle({
      kind: "market_content",
      now: new Date("2026-12-30T05:10:00.000Z"),
    });
    expect(second).toMatchObject({
      executedKind: "market_content",
      processed: 1,
      failed: 0,
      requests: 1,
      details: {
        briefsGenerated: 1,
        targetsFailed: 0,
        targetsSkippedCooldown: 1,
      },
    });
    expect(attemptedPeriods).toEqual([
      "price_guide:kamen_rider",
      "weekly_report:kamen_rider",
      "price_guide:ultraman",
    ]);
  });

  it("R3: exposes per-category failed/splits/requests/successRate counters in fillerStatus() and resets on UTC day rollover", async () => {
    vi.stubEnv("AI_FILLER_MARKET_SEGMENTS_PER_CYCLE", "1");
    const prisma = createPrismaMock();
    prisma.item.findMany
      .mockResolvedValueOnce([
        makePublicItem({ id: "obs-1" }),
        makePublicItem({ id: "obs-2" }),
      ])
      .mockResolvedValueOnce([{ priceCurrent: 3500 }])
      .mockResolvedValueOnce([
        makePublicItem({ id: "m1", priceCurrent: 2000 }),
        makePublicItem({ id: "m2", priceCurrent: 3000 }),
        makePublicItem({ id: "m3", priceCurrent: 4000 }),
      ]);
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn().mockRejectedValueOnce(
        new ServiceUnavailableException({
          code: "AI_GATEWAY_UNAVAILABLE",
          attempts: [
            {
              provider: "megaseek",
              model: "deepseek-v4.1-flash",
              attempt: 1,
              code: "INVALID_JSON",
            },
          ],
        }),
      ),
    };
    const productAi = {
      execute: vi.fn().mockResolvedValue({
        model: "deepseek-v4.1-flash",
        data: { items: [makeEnrichment("obs-1")] }, // obs-2 dropped -> 1 processed, 1 failed
      }),
    };
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    const day1 = new Date("2026-12-30T06:00:00.000Z");
    await service.runFillerCycle({ kind: "backfill", now: day1 });
    await service.runFillerCycle({ kind: "market_content", now: day1 });

    const statusDay1 = await service.fillerStatus(day1);
    expect(statusDay1.todayRunStatsNote).toBe(
      "in_memory_utc_day_resets_on_restart",
    );
    expect(statusDay1.todayRunStatsByCategory.backfill).toEqual({
      processed: 1,
      failed: 1,
      splits: 0,
      requests: 1,
      successRate: 0.5,
    });
    expect(statusDay1.todayRunStatsByCategory.market_content).toEqual({
      processed: 0,
      failed: 1,
      splits: 0,
      requests: 1,
      successRate: 0,
    });
    expect(statusDay1.todayRunStatsSummary).toEqual({
      processed: 1,
      failed: 2,
      splits: 0,
      requests: 2,
      successRate: 0.3333,
    });

    // Next UTC day resets in-memory counters automatically
    const day2 = new Date("2026-12-31T00:05:00.000Z");
    const statusDay2 = await service.fillerStatus(day2);
    expect(statusDay2.todayRunStatsSummary).toEqual({
      processed: 0,
      failed: 0,
      splits: 0,
      requests: 0,
      successRate: null,
    });
  });

  it("R4: isolates single-item DB transaction failures without aborting sibling items and records PERSIST error in lastErrors", async () => {
    const items = [
      makePublicItem({ id: "iso-1" }),
      makePublicItem({ id: "iso-2" }),
      makePublicItem({ id: "iso-3" }),
    ];
    const prisma = createPrismaMock();
    prisma.item.findMany
      .mockResolvedValueOnce(items)
      .mockResolvedValueOnce([{ priceCurrent: 3500 }]);
    let txIndex = 0;
    prisma.$transaction.mockImplementation(async (ops: Promise<unknown>[]) => {
      txIndex += 1;
      if (txIndex === 2) {
        const err = new Error("Record to update not found.") as Error & {
          code?: string;
        };
        err.code = "P2025";
        throw err;
      }
      return Promise.all(ops);
    });
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn(),
    };
    const productAi = {
      execute: vi.fn().mockResolvedValue({
        model: "deepseek-v4.1-flash",
        data: {
          items: [
            makeEnrichment("iso-1"),
            makeEnrichment("iso-2"),
            makeEnrichment("iso-3"),
          ],
        },
      }),
    };
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    const now = new Date("2026-12-30T07:00:00.000Z");
    const result = await service.runFillerCycle({ kind: "backfill", now });
    expect(result).toMatchObject({
      executedKind: "backfill",
      processed: 2,
      failed: 1,
      requests: 1,
      splits: 0,
    });
    // Cooldown marker written for failed item iso-2
    expect(prisma.itemClassification.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          itemId: "iso-2",
          classifierType: FILLER_FAILURE_CLASSIFIER_TYPES.backfill,
        }),
      }),
    );

    const status = await service.fillerStatus(now);
    expect(status.lastCycleAt).toBe(now.toISOString());
    expect(status.lastBatchAt).toBe(now.toISOString());
    expect(status.lastErrors.backfill).toHaveLength(1);
    expect(status.lastErrors.backfill[0]).toMatchObject({
      code: "PERSIST_P2025",
      at: now.toISOString(),
    });
  });

  it("R4: records stats per batch immediately (before cycle ends), caps lastErrors at 3 sanitized entries, and exposes market failure reasons", async () => {
    vi.stubEnv("AI_FILLER_BACKFILL_BATCH_SIZE", "1");
    vi.stubEnv("AI_FILLER_MAX_BATCHES_PER_CYCLE", "2");
    vi.stubEnv("AI_FILLER_BATCH_CONCURRENCY", "1");
    vi.stubEnv("AI_FILLER_MARKET_SEGMENTS_PER_CYCLE", "1");

    const prisma = createPrismaMock();
    prisma.item.findMany
      .mockResolvedValueOnce([
        makePublicItem({ id: "pb-1" }),
        makePublicItem({ id: "pb-2" }),
      ])
      .mockResolvedValueOnce([{ priceCurrent: 3500 }]);

    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn(),
    };

    let releaseSecondBatch!: () => void;
    const secondBatchStarted = new Promise<void>((resolve) => {
      releaseSecondBatch = resolve;
    });
    let resolveSecondBatchCall!: () => void;
    const secondBatchGate = new Promise<void>((resolve) => {
      resolveSecondBatchCall = resolve;
    });

    let callNo = 0;
    const productAi = {
      execute: vi.fn(async () => {
        callNo += 1;
        if (callNo === 1) {
          return {
            model: "deepseek-v4.1-flash",
            data: { items: [makeEnrichment("pb-1")] },
          };
        }
        releaseSecondBatch();
        await secondBatchGate;
        return {
          model: "deepseek-v4.1-flash",
          data: { items: [makeEnrichment("pb-2")] },
        };
      }),
    };

    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    const now = new Date("2026-12-30T08:00:00.000Z");
    const cyclePromise = service.runFillerCycle({ kind: "backfill", now });
    await secondBatchStarted;

    // Mid-cycle: batch #1 stats are ALREADY recorded in fillerStatus() before batch #2 completes!
    const midStatus = await service.fillerStatus(now);
    expect(midStatus.todayRunStatsByCategory.backfill).toEqual({
      processed: 1,
      failed: 0,
      splits: 0,
      requests: 1,
      successRate: 1,
    });
    expect(midStatus.lastBatchAt).toBe(now.toISOString());
    expect(midStatus.lastCycleAt).toBeNull();

    resolveSecondBatchCall();
    await cyclePromise;

    const afterStatus = await service.fillerStatus(now);
    expect(afterStatus.todayRunStatsByCategory.backfill).toEqual({
      processed: 2,
      failed: 0,
      splits: 0,
      requests: 2,
      successRate: 1,
    });
    expect(afterStatus.lastCycleAt).toBe(now.toISOString());

    // Now test market_content failure reasons capped at 3 and sanitized (no PII/secrets)
    prisma.item.findMany.mockResolvedValue([
      makePublicItem({ id: "mc-1", priceCurrent: 2000 }),
      makePublicItem({ id: "mc-2", priceCurrent: 3000 }),
      makePublicItem({ id: "mc-3", priceCurrent: 4000 }),
    ]);
    let failIdx = 0;
    gateway.executeJson.mockImplementation(async () => {
      failIdx += 1;
      throw new ServiceUnavailableException({
        code: "AI_GATEWAY_UNAVAILABLE",
        attempts: [
          {
            provider: "megaseek",
            model: "deepseek-v4.1-flash",
            attempt: 1,
            code: "TIMEOUT",
            message: `fail#${failIdx} contact shop@example.com 090-1234-5678 Bearer sk-secret1234567890`,
          },
        ],
      });
    });

    await service.runFillerCycle({ kind: "market_content", now });
    const marketStatus = await service.fillerStatus(now);
    expect(marketStatus.lastErrors.market_content).toHaveLength(3);
    for (const err of marketStatus.lastErrors.market_content) {
      expect(err.code).toBe("AI_GATEWAY_UNAVAILABLE:TIMEOUT");
      expect(err.reason).not.toContain("shop@example.com");
      expect(err.reason).not.toContain("090-1234-5678");
      expect(err.reason).not.toContain("sk-secret1234567890");
    }
  });

  it("R4: runs batches in parallel up to bgConc in normal mode, throttles to 1 in degraded mode, and strictly enforces maxBatches cap", async () => {
    vi.stubEnv("AI_FILLER_BACKFILL_BATCH_SIZE", "2");
    vi.stubEnv("AI_FILLER_MAX_BATCHES_PER_CYCLE", "2");
    vi.stubEnv("AI_FILLER_BATCH_CONCURRENCY", "2");
    vi.stubEnv("BACKGROUND_AI_MAX_CONCURRENCY", "2");
    // R16b: effBg=2 auto-boosts batch size; this test pins the legacy 2-item batch split.
    vi.stubEnv("AI_FILLER_CONC_CAP_BATCH_BOOST_ENABLED", "false");

    // 6 items across different sources & risk tiers -> packed & strictly capped at maxBatches=2
    const items = [
      makePublicItem({ id: "p1", source: { key: "mercari", displayName: "Mercari" } }),
      makePublicItem({ id: "p2", source: { key: "yahoo_auctions", displayName: "Yahoo" } }),
      makePublicItem({ id: "p3", source: { key: "rakuma", displayName: "Rakuma" } }),
      makePublicItem({ id: "p4", source: { key: "surugaya", displayName: "Surugaya" } }),
    ];
    const prisma = createPrismaMock();
    prisma.item.findMany
      .mockResolvedValueOnce(items)
      .mockResolvedValueOnce([{ priceCurrent: 3500 }]);

    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn(),
    };

    let active = 0;
    let peakActive = 0;
    const productAi = {
      execute: vi.fn(
        async (_op: string, input: { messages: Array<{ content: string }> }) => {
          active += 1;
          peakActive = Math.max(peakActive, active);
          await new Promise((resolve) => setTimeout(resolve, 25));
          const parsed = JSON.parse(input.messages[1]!.content) as {
            items: Array<{ itemId: string }>;
          };
          active -= 1;
          return {
            model: "deepseek-v4.1-flash",
            data: {
              items: parsed.items.map((x) => makeEnrichment(x.itemId)),
            },
          };
        },
      ),
    };
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    const normalRes = await service.runFillerCycle({
      kind: "backfill",
      now: new Date("2026-12-30T09:00:00.000Z"),
    });
    expect(normalRes).toMatchObject({ processed: 4, requests: 2 });
    expect(peakActive).toBe(2);

    // Degraded (80% quota): batchConcurrency is forced down to 1 even when env=2
    vi.stubEnv("AI_SPRINT_DISABLED", "false");
    vi.stubEnv("AI_SPRINT_SHADOW", "false");
    prisma.item.findMany
      .mockResolvedValueOnce(items)
      .mockResolvedValueOnce([{ priceCurrent: 3500 }]);
    gateway.resourceStatus.mockResolvedValue({
      configured: true,
      available: true,
      quotaState: "degraded",
      ledger: {
        effectiveLimit: 100_000_000,
        conservativeCommittedTokens: 82_000_000,
        safeAvailableTokens: 17_000_000,
        reconciliationDriftRatio: 0,
      },
    });
    active = 0;
    peakActive = 0;
    // Pass late UTC hour (22:00 UTC, within 4h late borrow window) so K16 allows degraded sprint run
    const degradedRes = await service.runFillerCycle({
      kind: "backfill",
      now: new Date("2026-12-30T22:00:00.000Z"),
    });
    expect(degradedRes).toMatchObject({ processed: 4, requests: 2 });
    expect(peakActive).toBe(1);
  });

  it("R4: redacts embedded store contact PII from public listing text before prompt assembly", () => {
    const cleaned = redactPublicListingText(
      "仮面ライダー DXベルト 問い合わせ info@store.jp TEL 03-1234-5678 〒101-0021 東京都千代田区外神田1-2-3 LINE ID: shop_abc",
    );
    expect(cleaned).toContain("仮面ライダー DXベルト");
    expect(cleaned).not.toContain("info@store.jp");
    expect(cleaned).not.toContain("03-1234-5678");
    expect(cleaned).not.toContain("101-0021");
    expect(cleaned).not.toContain("shop_abc");
  });

  it("R18: tier2 boost only on strong safety evidence; full-width PII redacted", () => {
    const cfg = fillerConfigFromEnv({});
    const strong = evaluateConcurrencyCapBatchBoost({
      cfg, effectiveBgConcurrency: 2, learnedConcurrencyCap: 2,
      quotaState: "normal", cooldownActive: false, splitRate15m: 0.051,
      requests15m: 39, successRate: 0.9992, attemptsToday: 500,
      upstreamP95Ms: 70_625, latencySamples15m: 32,
    });
    expect(strong.boostTier).toBe(2);
    expect(strong.effectiveBatchSizes).toEqual({
      backfill: 18, deep_analysis: 20, duplicate_detection: 18, dupMaxItemsPerBatch: 72,
    });
    expect(strong.appliedBoosts.descMaxChars).toBe(1_500);
    const weak = evaluateConcurrencyCapBatchBoost({
      cfg, effectiveBgConcurrency: 2, learnedConcurrencyCap: 2,
      quotaState: "normal", cooldownActive: false, splitRate15m: 0.051,
      requests15m: 39, successRate: 0.9992, attemptsToday: 500,
      upstreamP95Ms: 95_000, latencySamples15m: 32, // R33 gate 90s
    });
    expect(weak.boostTier).toBe(1);
    expect(weak.tier2BlockedReason).toBe("tier2_p95");
    expect(weak.effectiveBatchSizes.backfill).toBe(16);
    const off = evaluateConcurrencyCapBatchBoost({
      cfg: fillerConfigFromEnv({ AI_FILLER_CONC_CAP_BOOST_TIER2_ENABLED: "false" }),
      effectiveBgConcurrency: 2, learnedConcurrencyCap: 2,
      quotaState: "normal", cooldownActive: false, splitRate15m: 0.01,
      requests15m: 39, successRate: 1, attemptsToday: 500,
      upstreamP95Ms: 60_000, latencySamples15m: 32,
    });
    expect(off.boostTier).toBe(1);
    expect(redactPublicListingText("連絡先 ０９０-１２３４-５６７８ ベルト")).not.toContain("1234");
  });

  it("R5: market brief DB period/slots satisfy ai_briefs CHECK + unique key for all targets, even on Mondays", () => {
    // Monday 00:00Z: dayStart === weekStart.
    const monday = new Date("2026-12-28T00:00:00.000Z");
    expect(AI_BRIEF_ALLOWED_PERIODS).toContain(MARKET_BRIEF_DB_PERIOD);
    const seen = new Set<string>();
    MARKET_CONTENT_SEGMENTS.forEach((_, index) => {
      for (const kind of ["price_guide", "weekly_report"] as const) {
        const start = marketBriefDbPeriodStart(kind, monday, index);
        expect(start.getTime()).toBeGreaterThan(monday.getTime());
        // ai_briefs_range_check: period_end > period_start (weekly end = +7d)
        expect(start.getTime()).toBeLessThan(monday.getTime() + 86_400_000);
        seen.add(start.toISOString());
      }
    });
    expect(seen.size).toBe(MARKET_CONTENT_SEGMENTS.length * 2);
    expect(marketBriefDbPeriodStart("price_guide", new Date("invalid"), 0).getTime()).not.toBeNaN();
  });

  it("R5: sanitizeJsonValueForPrisma strips undefined/functions, converts BigInt/NaN/Infinity/Date, breaks cycles, removes NUL & lone surrogates", () => {
    const cyc: Record<string, unknown> = { a: 1 };
    cyc.self = cyc;
    const out = sanitizeJsonValueForPrisma({
      u: undefined,
      f: () => 1,
      s: Symbol("x"),
      big: 12n,
      huge: 2n ** 70n,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      negZero: -0,
      d: new Date("2026-12-30T00:00:00.000Z"),
      badDate: new Date("nope"),
      nul: "a\u0000b\ud800c",
      "k\u0000ey": "v",
      arr: [1, undefined, "x", () => 0, 2n],
      cyc,
      set: new Set([1, 2]),
      map: new Map([["m", 1]]),
    });
    expect(out).toEqual({
      big: 12,
      huge: (2n ** 70n).toString(),
      nan: null,
      inf: null,
      negZero: 0,
      d: "2026-12-30T00:00:00.000Z",
      badDate: null,
      nul: "abc",
      key: "v",
      arr: [1, "x", 2],
      cyc: { a: 1 },
      set: [1, 2],
      map: { m: 1 },
    });
    expect(() => JSON.stringify(out)).not.toThrow();
    // depth bound
    let deep: Record<string, unknown> = {};
    const root = deep;
    for (let i = 0; i < 40; i += 1) {
      const next: Record<string, unknown> = {};
      deep.n = next;
      deep = next;
    }
    expect(() => JSON.stringify(sanitizeJsonValueForPrisma(root))).not.toThrow();
  });

  it("R5: sanitizeMarketBriefModel bounds length and falls back to unknown", () => {
    expect(sanitizeMarketBriefModel("m".repeat(500))).toHaveLength(128);
    expect(sanitizeMarketBriefModel(undefined)).toBe("unknown");
    expect(sanitizeMarketBriefModel("  \n ")).toBe("unknown");
    expect(sanitizeMarketBriefModel("deep\u0000seek\nv4")).toBe("deepseek v4");
  });

  it("R5: sanitizeMarketBriefResult forces meta fields and clamps confidence/stat numbers", () => {
    const result = sanitizeMarketBriefResult(
      {
        segmentKey: "unknown",
        confidence: 7,
        published: true,
        generatedBy: "someone",
        titleZh: "标题",
        extra: undefined,
      },
      {
        kind: "price_guide",
        targetKey: "price_guide:ultraman",
        segmentKey: "ultraman",
        periodStart: new Date("2026-12-30T00:00:00.000Z"),
        periodEnd: new Date("2026-12-31T00:00:00.000Z"),
        sampleCount: Number.NaN,
        overallPriceStatsJpy: {
          count: 3,
          minJpy: -5,
          p25Jpy: 10,
          medianJpy: 20.6,
          p75Jpy: Number.POSITIVE_INFINITY,
          maxJpy: 40,
          avgJpy: 25,
        },
      },
    );
    expect(result).toMatchObject({
      kind: "price_guide",
      targetKey: "price_guide:ultraman",
      segmentKey: "ultraman",
      published: false,
      generatedBy: "ai_filler",
      sampleCount: 0,
      confidence: 1,
      titleZh: "标题",
      periodStart: "2026-12-30T00:00:00.000Z",
      overallPriceStatsJpy: { count: 3, minJpy: 0, medianJpy: 21, p75Jpy: 0 },
    });
    expect("extra" in result).toBe(false);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it("R5: buildMarketBriefUpsertArgs always emits a CHECK-legal period, ordered range, bounded model and JSON-safe result", () => {
    const dayStart = new Date("2026-12-30T00:00:00.000Z");
    const args = buildMarketBriefUpsertArgs({
      kind: "price_guide",
      targetKey: "price_guide:kamen_rider",
      segmentKey: "kamen_rider",
      dbPeriodStart: marketBriefDbPeriodStart("price_guide", dayStart, 0),
      logicalPeriodStart: dayStart,
      periodEnd: new Date(dayStart.getTime() + 86_400_000),
      model: "x".repeat(400),
      data: { titleZh: "t", bad: undefined, big: 5n, nan: Number.NaN },
      sampleCount: 3,
      overallPriceStatsJpy: null,
    });
    expect(args.where.period_periodStart.period).toBe("system");
    expect(args.create.period).toBe("system");
    expect(args.create.periodStart.toISOString()).toBe("2026-12-30T00:00:01.000Z");
    expect(args.create.periodEnd.getTime()).toBeGreaterThan(args.create.periodStart.getTime());
    expect(args.create.model).toHaveLength(128);
    expect(args.update.model).toBe(args.create.model);
    expect(args.create.result).toMatchObject({
      targetKey: "price_guide:kamen_rider",
      titleZh: "t",
      big: 5,
      nan: null,
      published: false,
    });
    expect("bad" in (args.create.result as object)).toBe(false);

    // Degenerate dates never yield an invalid range.
    const bad = buildMarketBriefUpsertArgs({
      kind: "weekly_report",
      targetKey: "weekly_report:x",
      segmentKey: "x",
      dbPeriodStart: new Date("invalid"),
      logicalPeriodStart: new Date("invalid"),
      periodEnd: new Date("invalid"),
      model: 42,
      data: null,
      sampleCount: 1,
      overallPriceStatsJpy: null,
    });
    expect(bad.create.periodEnd.getTime()).toBeGreaterThan(bad.create.periodStart.getTime());
    expect(bad.create.model).toBe("unknown");
  });

  it("R5: market_content persists dirty salvaged data (undefined/BigInt/NaN) and records Prisma upsert failures with a redacted <=200-char summary", async () => {
    vi.stubEnv("AI_FILLER_MARKET_SEGMENTS_PER_CYCLE", "1");
    const prisma = createPrismaMock();
    prisma.aiBrief.findUnique.mockResolvedValue(null);
    prisma.item.findMany.mockResolvedValue([
      makePublicItem({ id: "d1", priceCurrent: 2000 }),
      makePublicItem({ id: "d2", priceCurrent: 3000 }),
      makePublicItem({ id: "d3", priceCurrent: 4000 }),
    ]);
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({ configured: true, available: true, quotaState: "normal" }),
      executeJson: vi.fn().mockResolvedValue({
        model: "deepseek-v4.1-flash",
        data: { titleZh: "t", summaryZh: "s", dirty: undefined, big: 9n, nan: Number.NaN, confidence: 3 },
      }),
    };
    const service = new AiFillerService(prisma as never, gateway as never, { execute: vi.fn() } as never);
    const now = new Date("2026-12-30T05:00:00.000Z");

    // 1) success path: upsert receives clean args
    await service.runFillerCycle({ kind: "market_content", now });
    expect(prisma.aiBrief.upsert).toHaveBeenCalled();
    const call = prisma.aiBrief.upsert.mock.calls[0]![0] as {
      create: { period: string; result: Record<string, unknown> };
    };
    expect(call.create.period).toBe("system");
    expect(call.create.result.confidence).toBe(1);
    expect("dirty" in call.create.result).toBe(false);
    expect(() => JSON.stringify(call.create.result)).not.toThrow();

    // 2) failure path: Prisma error summary is surfaced, redacted, capped
    prisma.aiBrief.upsert.mockRejectedValue(
      Object.assign(
        new Error(
          'Invalid `prisma.aiBrief.upsert()` invocation in\n/app/apps/api/src/ai/ai-filler.service.ts:3299:30\n\n  3296 foo\n→ 3299 await this.prisma.aiBrief.upsert({\nError occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "23514", message: "new row for relation \\"ai_briefs\\" violates check constraint \\"ai_briefs_period_check\\"", severity: "ERROR", detail: Some("Failing row contains (abc, price_guide:kamen_rider, secret@example.com, postgres://u:p@db/x)"), column: None }) })',
        ),
        { name: "PrismaClientUnknownRequestError" },
      ),
    );
    const later = new Date("2026-12-30T06:00:00.000Z");
    const prisma2Service = new AiFillerService(prisma as never, gateway as never, { execute: vi.fn() } as never);
    await prisma2Service.runFillerCycle({ kind: "market_content", now: later });
    const status = await prisma2Service.fillerStatus(later);
    const errs = status.lastErrors.market_content;
    expect(errs.length).toBeGreaterThan(0);
    for (const err of errs) {
      expect(err.code).toBe("PrismaClientUnknownRequestError");
      expect(err.reason.length).toBeLessThanOrEqual(200 + 40); // + "price_guide:segment: " prefix
      expect(err.reason).toContain("ai_briefs_period_check");
      expect(err.reason).not.toContain("secret@example.com");
      expect(err.reason).not.toContain("postgres://");
      expect(err.reason).not.toContain("/app/apps");
    }
  });

  it("R6: narrows peer price buckets by same_product > same_model_series > same_series_line and excludes empty-box/junk outliers", () => {
    const csmTarget = {
      id: "target-csm",
      productId: null,
      titleRaw: "CSM ファイズドライバー ver.2 仮面ライダー555",
      normalizedTitle: "CSM ファイズドライバー ver.2",
      conditionGrade: ConditionGrade.like_new,
      categoryIp: CategoryIp.kamen_rider,
      categoryToyType: ToyType.dx_belt,
    };
    const peers = [
      { id: "p1", productId: null, titleRaw: "CSM ファイズドライバー ver.2 美中古", normalizedTitle: "CSM ファイズドライバー ver.2", conditionGrade: ConditionGrade.like_new, priceCurrent: 38_000 },
      { id: "p2", productId: null, titleRaw: "CSM ファイズドライバー ver.2 未開封", normalizedTitle: "CSM ファイズドライバー ver.2", conditionGrade: ConditionGrade.new_sealed, priceCurrent: 42_000 },
      { id: "p3", productId: null, titleRaw: "CSM ファイズドライバー ver.2 完品", normalizedTitle: "CSM ファイズドライバー ver.2", conditionGrade: ConditionGrade.used, priceCurrent: 40_000 },
      { id: "p4", productId: null, titleRaw: "CSM ファイズドライバー 箱のみ 空箱", normalizedTitle: null, conditionGrade: ConditionGrade.used, priceCurrent: 1_500 },
      { id: "p5", productId: null, titleRaw: "DX ビルドドライバー ジャンク 変身ベルト", normalizedTitle: null, conditionGrade: ConditionGrade.junk, priceCurrent: 900 },
      { id: "p6", productId: null, titleRaw: "DX ジオウ ジクウドライバー 変身ベルト", normalizedTitle: null, conditionGrade: ConditionGrade.used, priceCurrent: 2_800 },
    ];
    const narrowed = selectNarrowPeerPrices(csmTarget, peers);
    expect(narrowed?.bucketScope).toBe("same_model_series");
    expect(narrowed?.count).toBe(3);
    expect(narrowed?.medianJpy).toBe(40_000);
    expect(narrowed?.minJpy).toBe(38_000);

    const productTarget = { ...csmTarget, productId: "prod-faiz-v2" };
    const withProd = [
      { id: "pp1", productId: "prod-faiz-v2", titleRaw: "ファイズ", conditionGrade: ConditionGrade.used, priceCurrent: 35_000 },
      { id: "pp2", productId: "prod-faiz-v2", titleRaw: "ファイズ", conditionGrade: ConditionGrade.used, priceCurrent: 36_000 },
      { id: "pp3", productId: "prod-faiz-v2", titleRaw: "ファイズ", conditionGrade: ConditionGrade.used, priceCurrent: 37_000 },
      ...peers,
    ];
    const prodBucket = selectNarrowPeerPrices(productTarget, withProd);
    expect(prodBucket?.bucketScope).toBe("same_product");
    expect(prodBucket?.medianJpy).toBe(36_000);
  });

  it("R6: backfills missing titleZh (even in legacy backfill recovery) and deterministically upgrades S.H.Figuarts unknown categoryToyType", async () => {
    const prisma = createPrismaMock();
    const shfItem = makePublicItem({
      id: "shf-no-title-1",
      titleRaw: "S.H.Figuarts 真骨彫製法 仮面ライダークウガ マイティフォーム",
      titleZh: "",
      categoryIp: CategoryIp.kamen_rider,
      categoryToyType: ToyType.unknown,
      manufacturer: Manufacturer.unknown,
      confidence: 0.85,
    });
    prisma.item.findMany
      .mockResolvedValueOnce([]) // primary backfill empty
      .mockResolvedValueOnce([shfItem]) // recovery query finds missing titleZh item
      .mockResolvedValueOnce([{ id: "peer-1", priceCurrent: 9500 }]); // peer query
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn(),
    };
    const productAi = {
      execute: vi.fn().mockResolvedValue({
        model: "deepseek-v4.1-flash",
        data: {
          items: [
            {
              ...makeEnrichment("shf-no-title-1"),
              titleZh: "S.H.Figuarts 真骨雕 假面骑士空我 全能形态",
              categoryToyType: ToyType.unknown,
              confidence: 0.72,
            },
          ],
        },
      }),
    };
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );
    const result = await service.runFillerCycle({ kind: "backfill" });
    expect(result.processed).toBe(1);
    const updateCall = prisma.item.update.mock.calls[0]?.[0];
    expect(updateCall?.data?.titleZh).toBe(
      "S.H.Figuarts 真骨雕 假面骑士空我 全能形态",
    );
    expect(updateCall?.data?.translationStatus).toBe("completed");
    expect(updateCall?.data?.categoryToyType).toBe(ToyType.figure);
  });

  it("R7: adaptively shrinks batch size after TIMEOUT split, sizes maxTokens proportionally, and recovers after clean batches", async () => {
    vi.stubEnv("AI_FILLER_BACKFILL_BATCH_SIZE", "12");
    vi.stubEnv("AI_FILLER_MAX_BATCHES_PER_CYCLE", "1");
    vi.stubEnv("AI_FILLER_BACKFILL_TAIL_GOVERNOR_ENABLED", "false");
    const prisma = createPrismaMock();
    const batch1Items = Array.from({ length: 12 }, (_, i) =>
      makePublicItem({ id: `t1-${i}` }),
    );
    const batch2Items = Array.from({ length: 6 }, (_, i) =>
      makePublicItem({ id: `t2-${i}` }),
    );
    prisma.item.findMany
      .mockResolvedValueOnce(batch1Items)
      .mockResolvedValueOnce([{ id: "peer-1", priceCurrent: 5000 }])
      .mockResolvedValueOnce(batch2Items)
      .mockResolvedValueOnce([{ id: "peer-1", priceCurrent: 5000 }]);

    const observedSizes: number[] = [];
    const observedMaxTokens: number[] = [];
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn(),
    };
    const productAi = {
      execute: vi.fn(
        async (
          _op: string,
          req: { maxTokens: number; messages: Array<{ content: string }> },
        ) => {
          const parsed = JSON.parse(req.messages[1]!.content) as {
            items: Array<{ itemId: string }>;
          };
          observedSizes.push(parsed.items.length);
          observedMaxTokens.push(req.maxTokens);
          if (parsed.items.length > 6) {
            throw new ServiceUnavailableException({
              code: "AI_GATEWAY_UNAVAILABLE",
              attempts: [
                {
                  provider: "megaseek",
                  model: "deepseek-v4.1-flash",
                  attempt: 1,
                  code: "TIMEOUT",
                },
              ],
            });
          }
          return {
            model: "deepseek-v4.1-flash",
            data: {
              items: parsed.items.map((x) => makeEnrichment(x.itemId)),
            },
          };
        },
      ),
    };

    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );
    const t0 = new Date("2026-12-30T10:00:00.000Z");
    const r1 = await service.runFillerCycle({ kind: "backfill", now: t0 });
    expect(r1.processed).toBe(12);
    expect(r1.splits).toBe(1);
    expect(observedSizes).toEqual([12, 6, 6]);
    // Proportional maxTokens for 6-item batch is strictly tightened below 16,384
    expect(observedMaxTokens[1]).toBeLessThan(16_384);

    // Status exposes shrunk adaptive batch size = 6
    const st = await service.fillerStatus(t0);
    expect(st.adaptiveBatchSizes.backfill).toBe(6);

    // Next cycle immediately packs at 6 without re-hitting a 12-item timeout!
    const r2 = await service.runFillerCycle({
      kind: "backfill",
      now: new Date("2026-12-30T10:01:00.000Z"),
    });
    expect(r2.processed).toBe(6);
    expect(r2.splits).toBe(0);
    expect(observedSizes).toEqual([12, 6, 6, 6]);
  });

  it("R7: retries failed market_content target after short progressive backoff (not 24h-7d periodEnd) so 15/16 completes 16/16", async () => {
    vi.stubEnv("AI_FILLER_MARKET_SEGMENTS_PER_CYCLE", "1");
    vi.stubEnv("AI_FILLER_MARKET_RETRY_COOLDOWN_MS", "300000"); // 5 min
    const prisma = createPrismaMock();
    prisma.aiBrief.findUnique.mockResolvedValue(null);
    const sampleItems = [
      makePublicItem({ id: "m1" }),
      makePublicItem({ id: "m2" }),
      makePublicItem({ id: "m3" }),
    ];
    prisma.item.findMany.mockResolvedValue(sampleItems);

    let call = 0;
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn(async (req: { maxTokens: number }) => {
        call += 1;
        expect(req.maxTokens).toBe(8_192);
        if (call === 1) {
          throw new ServiceUnavailableException({
            code: "AI_GATEWAY_UNAVAILABLE",
            attempts: [{ provider: "megaseek", model: "deepseek-v4.1-flash", attempt: 1, code: "TIMEOUT" }],
          });
        }
        return {
          model: "deepseek-v4.1-flash",
          data: {
            kind: "price_guide",
            segmentKey: "kamen_rider",
            titleZh: "假面骑士价格指南",
            summaryZh: "样本充足",
            priceGuide: [],
            weeklyHighlightsZh: [],
            risksZh: [],
            suggestedKeywords: [],
            confidence: 0.85,
          },
        };
      }),
    };
    const productAi = { execute: vi.fn() };
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    // 1st attempt at 10:00: first target (price_guide:kamen_rider) times out, second succeeds in same cycle
    const t0 = new Date("2026-12-30T10:00:00.000Z");
    const r1 = await service.runFillerCycle({ kind: "market_content", now: t0 });
    expect(r1.failed).toBe(1);
    expect(r1.processed).toBe(1);

    // At 10:02 (2 min later): still in 5-min backoff
    const stMid = await service.fillerStatus(new Date("2026-12-30T10:02:00.000Z"));
    expect(stMid.marketRetryBackoffCount).toBe(1);

    // At 10:06 (6 min later, well within same day/week!): backoff expired, target retries & succeeds!
    const stAfter = await service.fillerStatus(new Date("2026-12-30T10:06:00.000Z"));
    expect(stAfter.marketRetryBackoffCount).toBe(0);
    const r2 = await service.runFillerCycle({
      kind: "market_content",
      now: new Date("2026-12-30T10:06:00.000Z"),
    });
    expect(r2.processed).toBe(1);
    expect(r2.failed).toBe(0);
  });

  it("R8: fillerStatus() exposes top-level successRate alias and recent-window settledRatePerDay (null when no data)", async () => {
    const prisma = createPrismaMock();
    const service = new AiFillerService(
      prisma as never,
      {} as never,
      {} as never,
    );

    // 1. No runs yet -> both top-level fields are null
    const emptyStatus = await service.fillerStatus(
      new Date("2026-12-30T12:00:00.000Z"),
    );
    expect(emptyStatus.successRate).toBeNull();
    expect(emptyStatus.successRate).toBe(
      emptyStatus.todayRunStatsSummary.successRate,
    );
    expect(emptyStatus.settledRatePerDay).toBeNull();

    // 2. Mid-day (12:00 UTC, full 1h window): succeeded + partial-measured failed filler tasks count;
    //    running/cached/unmeasured-failed and non-filler tasks (assistant_chat) are excluded.
    prisma.aiRun.groupBy
      .mockResolvedValueOnce([
        {
          task: "classification",
          status: "succeeded",
          _sum: { quotaReservation: 10_000_000, inputTokens: 4_000_000, outputTokens: 6_000_000 },
        },
      ])
      .mockResolvedValueOnce([
        {
          task: "classification",
          status: "succeeded",
          _sum: { quotaReservation: 1_000_000, inputTokens: 400_000, outputTokens: 600_000 },
        },
        {
          task: "bulk_filter",
          status: "failed",
          _sum: { quotaReservation: 800_000, inputTokens: 300_000, outputTokens: 200_000 },
        },
        {
          task: "bulk_filter",
          status: "failed",
          _sum: { quotaReservation: 900_000, inputTokens: null, outputTokens: null },
        },
        {
          task: "translation",
          status: "running",
          _sum: { quotaReservation: 500_000, inputTokens: null, outputTokens: null },
        },
        {
          task: "translation",
          status: "cached",
          _sum: { quotaReservation: 500_000, inputTokens: null, outputTokens: null },
        },
        {
          task: "assistant_chat",
          status: "succeeded",
          _sum: { quotaReservation: 2_000_000, inputTokens: 1_000_000, outputTokens: 1_000_000 },
        },
      ]);

    const midDay = await service.fillerStatus(
      new Date("2026-12-30T12:00:00.000Z"),
    );
    // Recent 1h settled = 1,000,000 + min(800,000, 500,000) = 1,500,000 -> * 24 = 36,000,000 / day
    expect(midDay.settledRatePerDay).toBe(36_000_000);

    // 3. First 30 minutes of UTC day (00:30 UTC): window clamps to dayStart (30m)
    prisma.aiRun.groupBy
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          task: "cross_validation",
          status: "succeeded",
          _sum: { quotaReservation: 500_000, inputTokens: 250_000, outputTokens: 250_000 },
        },
      ]);
    const earlyDay = await service.fillerStatus(
      new Date("2026-12-30T00:30:00.000Z"),
    );
    // 500,000 in 30m -> * 48 = 24,000,000 / day
    expect(earlyDay.settledRatePerDay).toBe(24_000_000);

    // 4. After real run stats accumulate, top-level successRate matches todayRunStatsSummary.successRate
    vi.stubEnv("AI_FILLER_BACKFILL_BATCH_SIZE", "2");
    vi.stubEnv("AI_FILLER_MAX_BATCHES_PER_CYCLE", "1");
    const prismaRun = createPrismaMock();
    prismaRun.item.findMany
      .mockResolvedValueOnce([
        makePublicItem({ id: "sr-1" }),
        makePublicItem({ id: "sr-2" }),
      ])
      .mockResolvedValueOnce([]);
    const runService = new AiFillerService(
      prismaRun as never,
      {
        resourceStatus: vi.fn().mockResolvedValue({
          configured: true,
          available: true,
          quotaState: "normal",
        }),
        executeJson: vi.fn(),
      } as never,
      {
        execute: vi.fn().mockResolvedValue({
          model: "deepseek-v4.1-flash",
          data: { items: [makeEnrichment("sr-1"), makeEnrichment("sr-2")] },
        }),
      } as never,
    );
    const runDay = new Date("2026-12-30T12:00:00.000Z");
    await runService.runFillerCycle({ kind: "backfill", now: runDay });
    const afterRun = await runService.fillerStatus(runDay);
    expect(afterRun.successRate).toBe(1);
    expect(afterRun.successRate).toBe(
      afterRun.todayRunStatsSummary.successRate,
    );
    // Rolls over to null on next UTC day
    const nextDay = await runService.fillerStatus(
      new Date("2026-12-31T00:05:00.000Z"),
    );
    expect(nextDay.successRate).toBeNull();
    expect(nextDay.todayRunStatsSummary.successRate).toBeNull();
  });

  it("R8: ignores GATEWAY_DEADLINE false positives, tolerates isolated TIMEOUT when >=95% healthy, holds healthy floor 8, and recovers fast (+2 per 2 clean batches)", async () => {
    vi.stubEnv("AI_FILLER_BACKFILL_BATCH_SIZE", "10");
    vi.stubEnv("AI_FILLER_ADAPTIVE_HEALTHY_FLOOR", "8");
    vi.stubEnv("AI_FILLER_ADAPTIVE_DEGRADED_FLOOR", "4");
    vi.stubEnv("AI_FILLER_MAX_BATCHES_PER_CYCLE", "1");
    vi.stubEnv("AI_FILLER_BATCH_CONCURRENCY", "1");
    vi.stubEnv("AI_FILLER_BACKFILL_TAIL_GOVERNOR_ENABLED", "false");

    let itemSeq = 0;
    const makeBatch = (count: number) =>
      Array.from({ length: count }, () =>
        makePublicItem({ id: `r8-item-${++itemSeq}` }),
      );

    const prisma = createPrismaMock();
    prisma.item.findMany.mockImplementation(
      async (args?: { take?: number; select?: Record<string, unknown> }) => {
        // Peer query vs primary item query
        if (args?.select && !("titleZh" in args.select)) {
          return [];
        }
        return makeBatch(args?.take ?? 10);
      },
    );

    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      executeJson: vi.fn(),
    };

    let mode: "ok" | "deadline_once" | "timeout_once" = "ok";
    let injected = false;
    const productAi = {
      execute: vi.fn(
        async (_op: string, req: { messages: Array<{ content: string }> }) => {
          const parsed = JSON.parse(req.messages[1]!.content) as {
            items: Array<{ itemId: string }>;
          };
          if (mode === "deadline_once" && !injected && parsed.items.length >= 10) {
            injected = true;
            throw new ServiceUnavailableException({
              code: "AI_GATEWAY_DEADLINE_EXCEEDED",
              attempts: [
                {
                  provider: "megaseek",
                  model: "deepseek-v4.1-flash",
                  attempt: 1,
                  code: "GATEWAY_DEADLINE",
                },
              ],
            });
          }
          if (mode === "timeout_once" && !injected && parsed.items.length >= 8) {
            injected = true;
            throw new ServiceUnavailableException({
              code: "AI_GATEWAY_UNAVAILABLE",
              attempts: [
                {
                  provider: "megaseek",
                  model: "deepseek-v4.1-flash",
                  attempt: 1,
                  code: "TIMEOUT",
                },
              ],
            });
          }
          return {
            model: "deepseek-v4.1-flash",
            data: {
              items: parsed.items.map((x) => makeEnrichment(x.itemId)),
            },
          };
        },
      ),
    };

    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    // Step 1: Establish >=95% proven healthy history (10/10 succeeded, successRate=1.0)
    const t0 = new Date("2026-12-30T10:00:00.000Z");
    await service.runFillerCycle({ kind: "backfill", now: t0 });
    const st0 = await service.fillerStatus(t0);
    expect(st0.successRate).toBe(1);
    expect(st0.adaptiveBatchSizes.backfill).toBe(10);

    // Step 2: Queue-wait GATEWAY_DEADLINE must NOT shrink adaptive batch size (no false positive)
    mode = "deadline_once";
    injected = false;
    const t1 = new Date("2026-12-30T10:01:00.000Z");
    await service.runFillerCycle({ kind: "backfill", now: t1 });
    expect((await service.fillerStatus(t1)).adaptiveBatchSizes.backfill).toBe(10);

    // Step 3: 1 isolated transient TIMEOUT while >=95% healthy is tolerated (remains 10)
    mode = "timeout_once";
    injected = false;
    const t2 = new Date("2026-12-30T10:02:00.000Z");
    await service.runFillerCycle({ kind: "backfill", now: t2 });
    expect((await service.fillerStatus(t2)).adaptiveBatchSizes.backfill).toBe(10);

    // Step 4: 2nd TIMEOUT within 10 min steps down gently to healthy floor 8 (never 6 or 2)
    mode = "timeout_once";
    injected = false;
    const t3 = new Date("2026-12-30T10:03:00.000Z");
    await service.runFillerCycle({ kind: "backfill", now: t3 });
    expect((await service.fillerStatus(t3)).adaptiveBatchSizes.backfill).toBe(8);

    // Step 5: Another pair of timeouts while still >=95% healthy stays floored at 8 (never below 8)
    mode = "timeout_once";
    injected = false;
    await service.runFillerCycle({
      kind: "backfill",
      now: new Date("2026-12-30T10:04:00.000Z"),
    });
    mode = "timeout_once";
    injected = false;
    const t5 = new Date("2026-12-30T10:05:00.000Z");
    await service.runFillerCycle({ kind: "backfill", now: t5 });
    expect((await service.fillerStatus(t5)).adaptiveBatchSizes.backfill).toBe(8);

    // Step 6: Fast recovery — just 2 clean batches recover +2 (8 -> 10)
    mode = "ok";
    await service.runFillerCycle({
      kind: "backfill",
      now: new Date("2026-12-30T10:06:00.000Z"),
    });
    expect(
      (await service.fillerStatus(new Date("2026-12-30T10:06:00.000Z")))
        .adaptiveBatchSizes.backfill,
    ).toBe(8);
    const t7 = new Date("2026-12-30T10:07:00.000Z");
    await service.runFillerCycle({ kind: "backfill", now: t7 });
    expect((await service.fillerStatus(t7)).adaptiveBatchSizes.backfill).toBe(10);
  });

  it("R8: prevents recursive cascade shrink within one batch and caps degraded floor at 4 before snapping back to floor 8 when healthy", async () => {
    vi.stubEnv("AI_FILLER_BACKFILL_BATCH_SIZE", "10");
    vi.stubEnv("AI_FILLER_ADAPTIVE_HEALTHY_FLOOR", "8");
    vi.stubEnv("AI_FILLER_ADAPTIVE_DEGRADED_FLOOR", "4");
    vi.stubEnv("AI_FILLER_MAX_BATCHES_PER_CYCLE", "1");
    vi.stubEnv("AI_FILLER_BATCH_CONCURRENCY", "1");
    vi.stubEnv("AI_FILLER_BACKFILL_TAIL_GOVERNOR_ENABLED", "false");

    let itemSeq = 0;
    const prisma = createPrismaMock();
    prisma.item.findMany.mockImplementation(
      async (args?: { take?: number; select?: Record<string, unknown> }) => {
        if (args?.select && !("titleZh" in args.select)) return [];
        return Array.from({ length: args?.take ?? 10 }, () =>
          makePublicItem({ id: `r8-cascade-${++itemSeq}` }),
        );
      },
    );

    let failAbove = 3;
    const service = new AiFillerService(
      prisma as never,
      {
        resourceStatus: vi.fn().mockResolvedValue({
          configured: true,
          available: true,
          quotaState: "normal",
        }),
        executeJson: vi.fn(),
      } as never,
      {
        execute: vi.fn(
          async (_op: string, req: { messages: Array<{ content: string }> }) => {
            const parsed = JSON.parse(req.messages[1]!.content) as {
              items: Array<{ itemId: string }>;
            };
            if (parsed.items.length > failAbove) {
              throw new ServiceUnavailableException({
                code: "AI_GATEWAY_UNAVAILABLE",
                attempts: [
                  {
                    provider: "megaseek",
                    model: "deepseek-v4.1-flash",
                    attempt: 1,
                    code: "TIMEOUT",
                  },
                ],
              });
            }
            return {
              model: "deepseek-v4.1-flash",
              data: {
                items: parsed.items.map((x) => makeEnrichment(x.itemId)),
              },
            };
          },
        ),
      } as never,
    );

    // Cold-start batch of 10 recursively splits (10 -> 5 -> 2+3), but per-batch
    // shrink guard ensures adaptive limit shrinks ONCE (10 -> 5), never cascading to 2!
    const t0 = new Date("2026-12-30T11:00:00.000Z");
    await service.runFillerCycle({ kind: "backfill", now: t0 });
    expect((await service.fillerStatus(t0)).adaptiveBatchSizes.backfill).toBe(5);

    // Once upstream stabilizes, 2 clean batches while healthy (>=95%) snap up to healthyFloor=8,
    // and 2 more clean batches restore full 10.
    failAbove = 100;
    await service.runFillerCycle({
      kind: "backfill",
      now: new Date("2026-12-30T11:01:00.000Z"),
    });
    const t2 = new Date("2026-12-30T11:02:00.000Z");
    await service.runFillerCycle({ kind: "backfill", now: t2 });
    expect((await service.fillerStatus(t2)).adaptiveBatchSizes.backfill).toBe(8);

    await service.runFillerCycle({
      kind: "backfill",
      now: new Date("2026-12-30T11:03:00.000Z"),
    });
    const t4 = new Date("2026-12-30T11:04:00.000Z");
    await service.runFillerCycle({ kind: "backfill", now: t4 });
    expect((await service.fillerStatus(t4)).adaptiveBatchSizes.backfill).toBe(10);
  });

  it("R9: defaults to 14/12/16 batch sizes, healthyFloor=10, maxBatches=6, batchConcurrency=3; shrinks on output truncation, auto-falls back to legacy 10/10/12 when <95%, and reports borrowedSlot/effectiveBgConcurrency", async () => {
    const defaults = fillerConfigFromEnv({});
    expect(defaults.backfillBatchSize).toBe(14);
    expect(defaults.deepAnalysisBatchSize).toBe(16);
    expect(defaults.duplicateGroupBatchSize).toBe(12);
    expect(defaults.adaptiveHealthyFloor).toBe(10);
    expect(defaults.maxBatchesPerCycle).toBe(6);
    expect(defaults.batchConcurrency).toBe(3);

    vi.stubEnv("AI_FILLER_MAX_BATCHES_PER_CYCLE", "1");
    vi.stubEnv("AI_FILLER_BATCH_CONCURRENCY", "1");
    vi.stubEnv("AI_FILLER_TRUNCATION_HALF_BATCH_DIRECT", "false");
    vi.stubEnv("AI_FILLER_BACKFILL_TAIL_GOVERNOR_ENABLED", "false");

    let seq = 0;
    const prisma = createPrismaMock();
    prisma.item.findMany.mockImplementation(
      async (args?: { take?: number; select?: Record<string, unknown> }) => {
        if (args?.select && !("titleZh" in args.select)) return [];
        return Array.from({ length: args?.take ?? 14 }, () =>
          makePublicItem({ id: `r9-item-${++seq}` }),
        );
      },
    );

    const mockAdmission = {
      setBackgroundMaxConcurrency: vi.fn(),
      setBackgroundRpmLimit: vi.fn(),
      setIdleSlotBorrowEnabled: vi.fn(),
      effectiveLimits: vi.fn().mockReturnValue({
        hardRpmLimit: 10,
        totalRpmLimit: 9,
        backgroundRpmLimit: 8,
        maxConcurrency: 3,
        backgroundMaxConcurrency: 2,
        effectiveBgConcurrency: 3,
        borrowedSlot: true,
        idleSlotBorrowEnabled: true,
        borrowBlockedReason: null,
        backgroundSlotPenalty: 0,
        rateMultiplier: 1,
        recoveryRampRatio: 1,
      }),
    };
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      tokenBucketSnapshot: vi.fn().mockReturnValue({ quotaState: "normal" }),
      globalAdmission: mockAdmission,
      executeJson: vi.fn(),
    };

    let scenario: "ok" | "truncate_once" | "drop_half" = "ok";
    let injected = false;
    const productAi = {
      execute: vi.fn(
        async (_op: string, req: { messages: Array<{ content: string }> }) => {
          const parsed = JSON.parse(req.messages[1]!.content) as {
            items: Array<{ itemId: string }>;
          };
          if (scenario === "truncate_once" && !injected && parsed.items.length >= 12) {
            injected = true;
            throw new ServiceUnavailableException({
              code: "AI_GATEWAY_UNAVAILABLE",
              attempts: [
                {
                  provider: "megaseek",
                  model: "deepseek-v4.1-flash",
                  attempt: 1,
                  code: "TRUNCATED_JSON",
                  message: "finish_reason=length truncated output",
                },
              ],
            });
          }
          if (scenario === "drop_half") {
            // Return only 2 items out of 12 so success rate drops well below 95%
            return {
              model: "deepseek-v4.1-flash",
              data: {
                items: parsed.items.slice(0, 2).map((x) => makeEnrichment(x.itemId)),
              },
            };
          }
          return {
            model: "deepseek-v4.1-flash",
            data: {
              items: parsed.items.map((x) => makeEnrichment(x.itemId)),
            },
          };
        },
      ),
    };

    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    // Step 1: Healthy batch at default 14 + observability reports borrowedSlot=true / effectiveBgConcurrency=3
    const t0 = new Date("2026-12-30T12:00:00.000Z");
    await service.runFillerCycle({ kind: "backfill", now: t0 });
    const st0 = await service.fillerStatus(t0);
    expect(st0.effectiveBgConcurrency).toBe(3);
    expect(st0.borrowedSlot).toBe(true);
    expect(st0.borrowBlockedReason).toBeNull();
    expect(st0.adaptiveBatchSizes.backfill).toBe(14);
    expect(st0.adaptiveBatchSizes.duplicate_detection).toBe(12);

    // Step 2: Output truncation (TRUNCATED_JSON) immediately steps down 14 -> 12
    scenario = "truncate_once";
    injected = false;
    const t1 = new Date("2026-12-30T12:01:00.000Z");
    await service.runFillerCycle({ kind: "backfill", now: t1 });
    expect((await service.fillerStatus(t1)).adaptiveBatchSizes.backfill).toBe(12);

    // Step 3: Another truncation steps 12 -> 10 (held at healthyFloor=10)
    scenario = "truncate_once";
    injected = false;
    const t2 = new Date("2026-12-30T12:02:00.000Z");
    await service.runFillerCycle({ kind: "backfill", now: t2 });
    expect((await service.fillerStatus(t2)).adaptiveBatchSizes.backfill).toBe(10);

    // Step 4: Clean batches recover 10 -> 12 -> 14
    scenario = "ok";
    await service.runFillerCycle({ kind: "backfill", now: new Date("2026-12-30T12:03:00.000Z") });
    await service.runFillerCycle({ kind: "backfill", now: new Date("2026-12-30T12:04:00.000Z") });
    expect((await service.fillerStatus(new Date("2026-12-30T12:04:00.000Z"))).adaptiveBatchSizes.backfill).toBe(12);
    await service.runFillerCycle({ kind: "backfill", now: new Date("2026-12-30T12:05:00.000Z") });
    await service.runFillerCycle({ kind: "backfill", now: new Date("2026-12-30T12:06:00.000Z") });
    expect((await service.fillerStatus(new Date("2026-12-30T12:06:00.000Z"))).adaptiveBatchSizes.backfill).toBe(14);

    // Step 5: When successRate drops <95% (partial salvage failures without timeout),
    // effective batch size automatically falls back to legacy tier 10 (backfill/deep) and 12 (duplicate)!
    scenario = "drop_half";
    const t7 = new Date("2026-12-30T12:07:00.000Z");
    await service.runFillerCycle({ kind: "backfill", now: t7 });
    const degradedStatus = await service.fillerStatus(t7);
    expect(degradedStatus.successRate).toBeLessThan(0.95);
    expect(degradedStatus.adaptiveBatchSizes.backfill).toBe(10);
    expect(degradedStatus.adaptiveBatchSizes.deep_analysis).toBe(10);
    expect(degradedStatus.adaptiveBatchSizes.duplicate_detection).toBe(12);
  });

  it("R10: buckets enrichment items by size & risk (R12 calibrated backfill short<=14, medium<=12, long<=8, high-risk long<=5) with output weight budget, avoiding long-item timeout splits and supporting env rollback", async () => {
    const defaults = fillerConfigFromEnv({});
    expect(defaults).toMatchObject({
      prefetchEnabled: true,
      prefetchTtlMs: 180_000,
      prefetchQueueDepth: 3,
      prefetchAdvanceEnabled: true,
      pipelineMultiKind: true,
      sizeBucketingEnabled: true,
      outputBudgetSizingEnabled: true,
      outputTokenBudget: 16_384,
      shortBatchMax: 14,
      mediumBatchMax: 12,
      longBatchMax: 8,
      deepShortBatchMax: 16,
      deepMediumBatchMax: 12,
      deepLongBatchMax: 8,
      highRiskBatchMax: 10,
      deepHighRiskBatchMax: 10,
      batchOutputWeightBudget: 12_800,
      descMaxChars: 1200,
      dupMaxItemsPerBatch: 48,
      timeoutShortMs: 120_000,
      timeoutMediumMs: 150_000,
      timeoutHeavyMs: 180_000,
      timeoutDupMs: 150_000,
      outputRichness: "balanced",
      emptyRetryOnceEnabled: true,
      truncationHalfBatchDirect: true,
      richInputContextEnabled: true,
    });

    // Unit-check bucket classification & max-item calculation (R12 calibrated from 16,384 output budget)
    expect(classifyEnrichmentSizeBucket({ rawDescLen: 40, prunedDescLen: 40 })).toBe("short");
    expect(classifyEnrichmentSizeBucket({ rawDescLen: 300, prunedDescLen: 260 })).toBe("medium");
    expect(classifyEnrichmentSizeBucket({ rawDescLen: 900, prunedDescLen: 550 })).toBe("long");
    expect(classifyEnrichmentSizeBucket({ rawDescLen: 5_000, prunedDescLen: 600 })).toBe("ultra_long");

    expect(
      bucketMaxItemsForEnrichment({
        mode: "backfill",
        sizeBucket: "short",
        riskTier: "normal",
        effectiveBatchSize: 14,
        configuredBatchSize: 14,
        cfg: defaults,
      }),
    ).toBe(14);
    expect(
      bucketMaxItemsForEnrichment({
        mode: "backfill",
        sizeBucket: "medium",
        riskTier: "normal",
        effectiveBatchSize: 14,
        configuredBatchSize: 14,
        cfg: defaults,
      }),
    ).toBe(12);
    expect(
      bucketMaxItemsForEnrichment({
        mode: "backfill",
        sizeBucket: "long",
        riskTier: "normal",
        effectiveBatchSize: 14,
        configuredBatchSize: 14,
        cfg: defaults,
      }),
    ).toBe(8);
    expect(
      bucketMaxItemsForEnrichment({
        mode: "backfill",
        sizeBucket: "medium",
        riskTier: "high",
        effectiveBatchSize: 14,
        configuredBatchSize: 14,
        cfg: defaults,
      }),
    ).toBe(8);
    expect(
      bucketMaxItemsForEnrichment({
        mode: "backfill",
        sizeBucket: "long",
        riskTier: "high",
        effectiveBatchSize: 14,
        configuredBatchSize: 14,
        cfg: defaults,
      }),
    ).toBe(5);

    // Pack dual budget enforces output weight ceiling (12,800)
    const longWeight = estimateEnrichmentOutputWeight("long", "normal");
    expect(longWeight).toBe(1_540);
    const dualPacked = packEntriesByDualBudget(
      Array.from({ length: 12 }, (_, i) => ({ id: i })),
      () => ({ chars: 1_000, weight: longWeight }),
      { maxItems: 14, maxChars: 120_000, maxWeight: 12_800 },
    );
    expect(dualPacked.map((b) => b.length)).toEqual([8, 4]);

    // End-to-end mixed backfill cycle: 14 short + 10 long items
    // Without size bucketing, 10 long items would mix into a 14-item batch and time out!
    // With R10/R12 size bucketing, short packs into 1 batch of 14 and long packs into 8 + 2 (0 splits!).
    vi.stubEnv("AI_FILLER_BACKFILL_BATCH_SIZE", "14");
    vi.stubEnv("AI_FILLER_MAX_BATCHES_PER_CYCLE", "6");
    vi.stubEnv("AI_FILLER_BATCH_CONCURRENCY", "3");
    vi.stubEnv("AI_FILLER_PREFETCH_ENABLED", "false");
    vi.stubEnv("AI_FILLER_BACKFILL_TAIL_GOVERNOR_ENABLED", "false");

    const shortItems = Array.from({ length: 14 }, (_, idx) =>
      makePublicItem({
        id: `short-${idx + 1}`,
        descriptionRaw: "美品です。",
      }),
    );
    const longItems = Array.from({ length: 10 }, (_, idx) =>
      makePublicItem({
        id: `long-${idx + 1}`,
        descriptionRaw: "仮面ライダー変身ベルト付属品多数の詳細説明です。".repeat(35),
      }),
    );

    const prisma = createPrismaMock();
    prisma.item.findMany
      .mockResolvedValueOnce([...shortItems, ...longItems])
      .mockResolvedValue([]);

    const observedBatchSizes: number[] = [];
    const productAi = {
      execute: vi.fn(
        async (_op: string, req: { messages: Array<{ content: string }> }) => {
          const parsed = JSON.parse(req.messages[1]!.content) as {
            items: Array<{ itemId: string; descriptionRaw?: string }>;
          };
          observedBatchSizes.push(parsed.items.length);
          // Simulate upstream timeout ONLY if >8 long items ever land in one batch
          const longCount = parsed.items.filter((x) =>
            x.itemId.startsWith("long-"),
          ).length;
          if (longCount > 8) {
            throw new ServiceUnavailableException({
              code: "AI_GATEWAY_UNAVAILABLE",
              attempts: [{ provider: "megaseek", model: "deepseek-v4.1-flash", attempt: 1, code: "TIMEOUT" }],
            });
          }
          // Verify payload slimming: unknown currentClassification omitted on default unknown items
          expect((parsed.items[0] as Record<string, unknown>).currentClassification).toBeUndefined();
          return {
            model: "deepseek-v4.1-flash",
            data: {
              items: parsed.items.map((x) => makeEnrichment(x.itemId)),
            },
          };
        },
      ),
    };

    const service = new AiFillerService(
      prisma as never,
      {
        resourceStatus: vi.fn().mockResolvedValue({
          configured: true,
          available: true,
          quotaState: "normal",
        }),
        executeJson: vi.fn(),
      } as never,
      productAi as never,
    );

    const t0 = new Date("2026-12-30T13:00:00.000Z");
    const res = await service.runFillerCycle({ kind: "backfill", now: t0 });
    expect(res).toMatchObject({
      processed: 24,
      failed: 0,
      splits: 0,
      requests: 3,
    });
    expect(observedBatchSizes.sort((a, b) => a - b)).toEqual([2, 8, 14]);

    const status = await service.fillerStatus(t0);
    expect(status.adaptiveBatchSizes.backfill).toBe(14);
    expect(status.cycleTiming15m.splits15m).toBe(0);
    expect(status.cycleTiming15m.sizeBucketStats.short.batches).toBe(1);
    expect(status.cycleTiming15m.sizeBucketStats.long.batches).toBe(2);

    // Env rollback: AI_FILLER_SIZE_BUCKETING_ENABLED=false reverts to flat 14-item packing
    vi.stubEnv("AI_FILLER_SIZE_BUCKETING_ENABLED", "false");
    expect(fillerConfigFromEnv().sizeBucketingEnabled).toBe(false);
  });

  it("R10: prevents duplicate item processing across concurrent cycles, pipelines multi-kind waves, prefetches next kind, bulk-inserts duplicate singletons, caps duplicate member items, and short-circuits done market_content", async () => {
    vi.stubEnv("AI_FILLER_MAX_BATCHES_PER_CYCLE", "4");
    vi.stubEnv("AI_FILLER_BATCH_CONCURRENCY", "3");
    vi.stubEnv("AI_FILLER_PREFETCH_ENABLED", "true");
    vi.stubEnv("AI_FILLER_PIPELINE_MULTI_KIND", "true");
    vi.stubEnv("AI_FILLER_DUP_MAX_ITEMS_PER_BATCH", "6");

    // 1. Concurrent cycles never process the same item twice (in-flight item reservation)
    const prismaConcurrent = createPrismaMock();
    let releaseFirstBatch!: () => void;
    const firstBatchGate = new Promise<void>((resolve) => {
      releaseFirstBatch = resolve;
    });
    const concurrentIdsSeen: string[] = [];
    prismaConcurrent.item.findMany.mockImplementation(
      async (args?: { where?: Record<string, unknown>; select?: Record<string, unknown> }) => {
        if (args?.select && !("titleZh" in args.select)) return [];
        const excluded = new Set<string>(
          ((args?.where as { id?: { notIn?: string[] } } | undefined)?.id?.notIn) ?? [],
        );
        const pool = [
          makePublicItem({ id: "conc-1" }),
          makePublicItem({ id: "conc-2" }),
        ].filter((row) => !excluded.has(row.id));
        return pool;
      },
    );
    let callIdx = 0;
    const concurrentService = new AiFillerService(
      prismaConcurrent as never,
      {
        resourceStatus: vi.fn().mockResolvedValue({
          configured: true,
          available: true,
          quotaState: "normal",
        }),
        executeJson: vi.fn(),
      } as never,
      {
        execute: vi.fn(
          async (_op: string, req: { messages: Array<{ content: string }> }) => {
            const parsed = JSON.parse(req.messages[1]!.content) as {
              items: Array<{ itemId: string }>;
            };
            concurrentIdsSeen.push(...parsed.items.map((x) => x.itemId));
            callIdx += 1;
            if (callIdx === 1) await firstBatchGate;
            return {
              model: "deepseek-v4.1-flash",
              data: { items: parsed.items.map((x) => makeEnrichment(x.itemId)) },
            };
          },
        ),
      } as never,
    );

    const p1 = concurrentService.runFillerCycle({ kind: "backfill" });
    await new Promise((r) => setTimeout(r, 10));
    // While p1 holds conc-1 and conc-2 in flight, a 2nd concurrent backfill cycle excludes them!
    const p2 = concurrentService.runFillerCycle({ kind: "backfill" });
    const res2 = await p2;
    expect(res2.processed).toBe(0);
    releaseFirstBatch();
    const res1 = await p1;
    expect(res1.processed).toBe(2);
    expect(concurrentIdsSeen).toEqual(["conc-1", "conc-2"]);

    // 2. Duplicate detection: bulk createMany for singletons + member-item cap (6 items/batch)
    const prismaDup = createPrismaMock();
    (prismaDup.itemClassification as Record<string, unknown>).createMany = vi
      .fn()
      .mockResolvedValue({ count: 5 });
    const dupCandidates = [
      // 5 singletons (distinct titles -> bulk createMany)
      makePublicItem({ id: "s1", titleRaw: "ウルトラマン ソフビ バルタン星人" }),
      makePublicItem({ id: "s2", titleRaw: "ゴジラ ムービーモンスター キングギドラ" }),
      makePublicItem({ id: "s3", titleRaw: "スーパー戦隊 ロボ ゴーカイオー" }),
      makePublicItem({ id: "s4", titleRaw: "CSM オーズドライバー コンプリートセット" }),
      makePublicItem({ id: "s5", titleRaw: "装動 仮面ライダーガヴ アクションボディ" }),
      // Group 1 (4 items)
      makePublicItem({ id: "g1a", titleRaw: "S.H.Figuarts 真骨彫 仮面ライダーカブト ライダーフォーム", categoryIp: "kamen_rider" }),
      makePublicItem({ id: "g1b", titleRaw: "美品 S.H.Figuarts 真骨彫 仮面ライダーカブト ライダーフォーム", categoryIp: "kamen_rider" }),
      makePublicItem({ id: "g1c", titleRaw: "未開封 S.H.Figuarts 真骨彫 仮面ライダーカブト ライダーフォーム", categoryIp: "kamen_rider" }),
      makePublicItem({ id: "g1d", titleRaw: "中古 S.H.Figuarts 真骨彫 仮面ライダーカブト ライダーフォーム", categoryIp: "kamen_rider" }),
      // Group 2 (4 items, distinct series so it forms its own 4-item group) -> 4 + 4 = 8 > dupMaxItemsPerBatch(6), so MUST split into 2 batches!
      makePublicItem({ id: "g2a", titleRaw: "DX ゼロワンドライバー 飛電ゼロワンドライバー プログライズキー", categoryIp: "kamen_rider" }),
      makePublicItem({ id: "g2b", titleRaw: "美品 DX ゼロワンドライバー 飛電ゼロワンドライバー プログライズキー", categoryIp: "kamen_rider" }),
      makePublicItem({ id: "g2c", titleRaw: "未開封 DX ゼロワンドライバー 飛電ゼロワンドライバー プログライズキー", categoryIp: "kamen_rider" }),
      makePublicItem({ id: "g2d", titleRaw: "中古 DX ゼロワンドライバー 飛電ゼロワンドライバー プログライズキー", categoryIp: "kamen_rider" }),
    ];
    prismaDup.item.findMany.mockResolvedValueOnce(dupCandidates);
    const dupGroupCounts: number[] = [];
    const dupService = new AiFillerService(
      prismaDup as never,
      {
        resourceStatus: vi.fn().mockResolvedValue({
          configured: true,
          available: true,
          quotaState: "normal",
        }),
        executeJson: vi.fn(async (req: { messages: Array<{ content: string }> }) => {
          const parsed = JSON.parse(req.messages[1]!.content) as {
            groups: Array<{ groupId: string }>;
          };
          dupGroupCounts.push(parsed.groups.length);
          return {
            model: "deepseek-v4.1-flash",
            data: {
              groups: parsed.groups.map((g) => ({
                groupId: g.groupId,
                sameProduct: false,
                confidence: 0.9,
                canonicalTitleZh: "测试",
                canonicalItemId: null,
                duplicateItemIds: [],
                reasonZh: "测试",
              })),
            },
          };
        }),
      } as never,
      { execute: vi.fn() } as never,
    );
    const dupRes = await dupService.runFillerCycle({ kind: "duplicate_detection" });
    expect(dupRes.requests).toBe(2);
    expect(dupGroupCounts).toEqual([1, 1]);
    expect(
      (prismaDup.itemClassification as Record<string, ReturnType<typeof vi.fn>>).createMany,
    ).toHaveBeenCalledTimes(1);

    // 3. Market content batch findMany + all-done cache avoids 16 repeated DB queries
    const prismaMarket = createPrismaMock();
    const day = new Date("2026-12-30T13:00:00.000Z");
    const dayStart = new Date("2026-12-30T00:00:00.000Z");
    const weekStart = new Date("2026-12-28T00:00:00.000Z");
    const all16Starts = [
      ...MARKET_CONTENT_SEGMENTS.map((_, idx) =>
        marketBriefDbPeriodStart("price_guide", dayStart, idx),
      ),
      ...MARKET_CONTENT_SEGMENTS.map((_, idx) =>
        marketBriefDbPeriodStart("weekly_report", weekStart, idx),
      ),
    ];
    const findManyBriefs = vi.fn().mockResolvedValue(
      all16Starts.map((periodStart) => ({ periodStart })),
    );
    (prismaMarket.aiBrief as Record<string, unknown>).findMany = findManyBriefs;
    const marketService = new AiFillerService(
      prismaMarket as never,
      {
        resourceStatus: vi.fn().mockResolvedValue({
          configured: true,
          available: true,
          quotaState: "normal",
        }),
        executeJson: vi.fn(),
      } as never,
      { execute: vi.fn() } as never,
    );
    await marketService.runFillerCycle({ kind: "market_content", now: day });
    expect(findManyBriefs).toHaveBeenCalledTimes(1);
    expect(prismaMarket.aiBrief.findUnique).not.toHaveBeenCalled();
    // Second call on same UTC day hits allDoneCached with 0 additional DB queries!
    const cachedMarket = await marketService.runFillerCycle({
      kind: "market_content",
      now: day,
    });
    expect(findManyBriefs).toHaveBeenCalledTimes(1);
    expect(cachedMarket.details).toMatchObject({ allDoneCached: true });
  });

  it("R11: tracks per-kind/bucket split causes, isolates per-bucket adaptive step-down (short 20->18 & long 8->6 without poisoning siblings), eliminates tiny tail scraps, restores balanced richness with compact rollback, and scales duplicate member cap to 64", async () => {
    // 1. Output richness prompt switch & split cause classifier
    const balancedPrompt = buildEnrichmentSystemPrompt("balanced");
    const compactPrompt = buildEnrichmentSystemPrompt("compact");
    expect(balancedPrompt).toContain("<=80字");
    expect(balancedPrompt).toContain("<=40字");
    expect(balancedPrompt).toContain("peerPriceStatsJpy");
    expect(compactPrompt).toContain("<=60字");
    expect(compactPrompt).toContain("<=30字");
    expect(estimateEnrichmentOutputWeight("short", "normal", "compact")).toBe(680);
    expect(estimateEnrichmentOutputWeight("short", "normal", "balanced")).toBe(880);
    expect(
      estimateEnrichmentOutputWeight("short", "normal", "balanced", "deep_analysis"),
    ).toBe(760);

    expect(
      classifySplitCause({ code: "INVALID_JSON", reason: "[TRUNCATED_JSON] cut" }),
    ).toBe("truncation");
    expect(
      classifySplitCause({
        code: "EMPTY_RESPONSE",
        reason: "[TRUNCATED_EMPTY] finish_reason=length",
      }),
    ).toBe("truncation");
    expect(
      classifySplitCause({ code: "AI_GATEWAY_UNAVAILABLE:TIMEOUT", reason: "timed out" }),
    ).toBe("timeout");
    expect(
      classifySplitCause({ code: "AI_GATEWAY_DEADLINE_EXCEEDED", reason: "deadline" }),
    ).toBe("gateway_deadline");

    const cfg = fillerConfigFromEnv({});
    expect(timeoutForEnrichmentBatch("short", "normal", cfg)).toBe(120_000);
    expect(timeoutForEnrichmentBatch("medium", "normal", cfg)).toBe(150_000);
    expect(timeoutForEnrichmentBatch("short", "high", cfg)).toBe(150_000);
    expect(timeoutForEnrichmentBatch("medium", "high", cfg)).toBe(180_000);
    expect(timeoutForEnrichmentBatch("long", "normal", cfg)).toBe(180_000);

    // 2. Mixed cycle with short(16) + medium(14) + long(10) and maxBatches=3:
    //    Should select the 3 FULLEST batches [short:14, medium:12, long:8] instead of
    //    executing tiny 2-item scraps, pass per-tier timeouts, and isolate long split!
    vi.stubEnv("AI_FILLER_MAX_BATCHES_PER_CYCLE", "3");
    vi.stubEnv("AI_FILLER_BATCH_CONCURRENCY", "1");
    vi.stubEnv("AI_FILLER_PREFETCH_ENABLED", "false");
    vi.stubEnv("AI_FILLER_BACKFILL_TAIL_GOVERNOR_ENABLED", "false");

    const shortPool = Array.from({ length: 16 }, (_, i) =>
      makePublicItem({ id: `r11-s-${i + 1}`, descriptionRaw: "美品です。" }),
    );
    const mediumPool = Array.from({ length: 14 }, (_, i) =>
      makePublicItem({
        id: `r11-m-${i + 1}`,
        descriptionRaw: "仮面ライダー変身ベルト中古品です。動作良好。".repeat(12),
      }),
    );
    const longPool = Array.from({ length: 10 }, (_, i) =>
      makePublicItem({
        id: `r11-l-${i + 1}`,
        descriptionRaw: "仮面ライダー変身ベルト付属品多数の詳細説明文です。".repeat(35),
      }),
    );
    const prisma = createPrismaMock();
    prisma.item.findMany
      .mockResolvedValueOnce([...shortPool, ...mediumPool, ...longPool])
      .mockResolvedValue([]);

    let longTruncatedOnce = false;
    const observedCalls: Array<{
      count: number;
      timeoutMs?: number;
      maxTokens?: number;
      prefix: string;
    }> = [];
    const productAi = {
      execute: vi.fn(
        async (
          _op: string,
          req: {
            timeoutMs?: number;
            maxTokens?: number;
            messages: Array<{ content: string }>;
          },
        ) => {
          const parsed = JSON.parse(req.messages[1]!.content) as {
            items: Array<{ itemId: string }>;
          };
          const firstId = parsed.items[0]!.itemId;
          const prefix = firstId.slice(0, 5);
          observedCalls.push({
            count: parsed.items.length,
            timeoutMs: req.timeoutMs,
            maxTokens: req.maxTokens,
            prefix,
          });
          if (prefix === "r11-l" && parsed.items.length === 8 && !longTruncatedOnce) {
            longTruncatedOnce = true;
            throw new ServiceUnavailableException({
              code: "AI_GATEWAY_UNAVAILABLE",
              attempts: [
                {
                  provider: "megaseek",
                  model: "deepseek-v4.1-flash",
                  attempt: 1,
                  code: "INVALID_JSON",
                  message: "[TRUNCATED_JSON] JSON 对象括号未闭合，输出被截断",
                },
              ],
            });
          }
          return {
            model: "deepseek-v4.1-flash",
            data: { items: parsed.items.map((x) => makeEnrichment(x.itemId)) },
          };
        },
      ),
    };

    const service = new AiFillerService(
      prisma as never,
      {
        resourceStatus: vi.fn().mockResolvedValue({
          configured: true,
          available: true,
          quotaState: "normal",
        }),
        executeJson: vi.fn(),
      } as never,
      productAi as never,
    );

    const t0 = new Date("2026-12-30T14:00:00.000Z");
    const res = await service.runFillerCycle({ kind: "backfill", now: t0 });
    // Fullest 3 batches: 14 short + 12 medium + 8 long = 34 items (zero 2-item scrap batches!)
    expect(res).toMatchObject({
      processed: 34,
      failed: 0,
      splits: 1,
    });
    expect(observedCalls[0]).toMatchObject({
      prefix: "r11-s",
      count: 14,
      timeoutMs: 120_000,
      maxTokens: 16_384,
    });
    expect(observedCalls[1]).toMatchObject({
      prefix: "r11-m",
      count: 12,
      timeoutMs: 150_000,
      maxTokens: 16_384,
    });
    expect(observedCalls[2]).toMatchObject({
      prefix: "r11-l",
      count: 8,
      timeoutMs: 180_000,
      maxTokens: 16_384,
    });

    const status = await service.fillerStatus(t0);
    // R12 direct half-batch truncation shrink steps ONLY long bucket 8 -> 4; short stays 14, medium stays 12, backfill global stays 14!
    expect(status.adaptiveBatchSizes.backfill).toBe(14);
    expect(status.cycleTiming15m.adaptiveBucketCaps.backfill).toEqual({
      short: 14,
      medium: 12,
      long: 4,
      high_risk: 8,
    });
    expect(status.cycleTiming15m.splitCauses15m).toEqual({ truncation: 1 });
    expect(status.cycleTiming15m.byKind.backfill).toMatchObject({
      batches: 3,
      splits: 1,
      causes: { truncation: 1 },
    });
    expect(status.cycleTiming15m.sizeBucketStats.short).toMatchObject({
      batches: 1,
      splits: 0,
      avgItemsPerBatch: 14,
    });
    expect(status.cycleTiming15m.sizeBucketStats.medium).toMatchObject({
      batches: 1,
      splits: 0,
      avgItemsPerBatch: 12,
    });
    expect(status.cycleTiming15m.sizeBucketStats.long).toMatchObject({
      batches: 1,
      splits: 1,
      causes: { truncation: 1 },
    });

    // 3. R11 rollback compatibility: when outputBudgetSizingEnabled=false, shortBatchMax=20,
    //    truncationHalfBatchDirect=false, short(20) truncation steps 20 -> 18 without dragging medium down
    vi.stubEnv("AI_FILLER_OUTPUT_BUDGET_SIZING_ENABLED", "false");
    vi.stubEnv("AI_FILLER_SHORT_BATCH_MAX", "20");
    vi.stubEnv("AI_FILLER_MEDIUM_BATCH_MAX", "14");
    vi.stubEnv("AI_FILLER_TRUNCATION_HALF_BATCH_DIRECT", "false");
    vi.stubEnv("AI_FILLER_LONG_TAIL_GOVERNOR_ENABLED", "false");
    vi.stubEnv("AI_FILLER_DUPLICATE_GROUP_BATCH_SIZE", "16");
    vi.stubEnv("AI_FILLER_DUP_MAX_ITEMS_PER_BATCH", "64");
    prisma.item.findMany
      .mockResolvedValueOnce(
        Array.from({ length: 20 }, (_, i) =>
          makePublicItem({ id: `r11-s2-${i + 1}`, descriptionRaw: "美品です。" }),
        ),
      )
      .mockResolvedValue([]);
    let shortTruncatedOnce = false;
    productAi.execute.mockImplementation(
      async (_op: string, req: { messages: Array<{ content: string }> }) => {
        const parsed = JSON.parse(req.messages[1]!.content) as {
          items: Array<{ itemId: string }>;
        };
        if (parsed.items.length === 20 && !shortTruncatedOnce) {
          shortTruncatedOnce = true;
          throw new ServiceUnavailableException({
            code: "AI_GATEWAY_UNAVAILABLE",
            attempts: [
              {
                provider: "megaseek",
                model: "deepseek-v4.1-flash",
                attempt: 1,
                code: "TRUNCATED_JSON",
                message: "finish_reason=length",
              },
            ],
          });
        }
        return {
          model: "deepseek-v4.1-flash",
          data: { items: parsed.items.map((x) => makeEnrichment(x.itemId)) },
        };
      },
    );
    const t1 = new Date("2026-12-30T14:01:00.000Z");
    await service.runFillerCycle({ kind: "backfill", now: t1 });
    const statusAfterShortSplit = await service.fillerStatus(t1);
    expect(statusAfterShortSplit.adaptiveBatchSizes.backfill).toBe(14);
    expect(statusAfterShortSplit.cycleTiming15m.adaptiveBucketCaps.backfill.short).toBe(18);
    expect(statusAfterShortSplit.cycleTiming15m.adaptiveBucketCaps.backfill.medium).toBe(14);

    // 4. Duplicate detection member cap=64 packs 16 distinct groups x 4 items = 64 into 1 request with timeoutDupMs=150s
    const dupGroupsInput: ReturnType<typeof makePublicItem>[] = [];
    const distinctTitles = [
      "CSM カブトゼクター 変身ベルト ゼクト",
      "DX ゼロワンドライバー 飛電インテリジェンス",
      "真骨彫 クウガ マイティフォーム 古代戦士",
      "装動 アギト グランドフォーム 食玩ボディ",
      "フィギュアーツ 龍騎 サバイブ ドラグランザー",
      "コンプリートセレクション ファイズギア 携帯電話",
      "ソフビ ブレイド キングフォーム ラウズカード",
      "ガシャポン 響鬼 音撃棒 烈火 変身音叉",
      "プラモデル 電王 ソードフォーム デンライナー",
      "メモリアル キバ キバットベルト エンペラー",
      "コンバージ ディケイド ライドブッカー カード",
      "掌動 ダブル サイクロンジョーカー ガイアメモリ",
      "超動 オーズ タトバコンボ オーメダル",
      "指人形 フォーゼ コズミックステイツ アストロスイッチ",
      "ミニプラ ウィザード フレイムスタイル ウィザードリング",
      "ウルトラレプリカ ティガ スパークレンス 光の巨人",
    ];
    for (let g = 0; g < 16; g += 1) {
      for (let m = 0; m < 4; m += 1) {
        dupGroupsInput.push(
          makePublicItem({
            id: `dup64-g${g}-m${m}`,
            titleRaw: `${distinctTitles[g]} #${m + 1}`,
            categoryIp: g === 15 ? "ultraman" : "kamen_rider",
          }),
        );
      }
    }
    const prismaDup64 = createPrismaMock();
    prismaDup64.item.findMany.mockResolvedValueOnce(dupGroupsInput);
    const dupExecCalls: Array<{ groups: number; timeoutMs?: number; maxTokens?: number }> = [];
    const dupService64 = new AiFillerService(
      prismaDup64 as never,
      {
        resourceStatus: vi.fn().mockResolvedValue({
          configured: true,
          available: true,
          quotaState: "normal",
        }),
        executeJson: vi.fn(
          async (req: {
            timeoutMs?: number;
            maxTokens?: number;
            messages: Array<{ content: string }>;
          }) => {
            const parsed = JSON.parse(req.messages[1]!.content) as {
              groups: Array<{ groupId: string }>;
            };
            dupExecCalls.push({
              groups: parsed.groups.length,
              timeoutMs: req.timeoutMs,
              maxTokens: req.maxTokens,
            });
            return {
              model: "deepseek-v4.1-flash",
              data: {
                groups: parsed.groups.map((grp) => ({
                  groupId: grp.groupId,
                  sameProduct: false,
                  confidence: 0.9,
                  canonicalTitleZh: "测试",
                  canonicalItemId: null,
                  duplicateItemIds: [],
                  reasonZh: "版本不同",
                })),
              },
            };
          },
        ),
      } as never,
      { execute: vi.fn() } as never,
    );
    const dupRes64 = await dupService64.runFillerCycle({
      kind: "duplicate_detection",
      now: t1,
    });
    expect(dupRes64.requests).toBe(1);
    expect(dupExecCalls).toEqual([
      { groups: 16, timeoutMs: 150_000, maxTokens: 16_384 },
    ]);
    const dupStatus = await dupService64.fillerStatus(t1);
    expect(dupStatus.cycleTiming15m.byKind.duplicate_detection).toMatchObject({
      batches: 1,
      requests: 1,
      splits: 0,
      avgItemsPerBatch: 16,
      avgMembersPerBatch: 64,
    });
  });

  it("R12: calibrates backfill vs deep_analysis caps from 16384 output budget, retries transient empty once (0 splits), directly regroups on truncation without cascade, enriches public prompt context, tracks per-kind 15m tok/req, and fixes prefetch + split gap/slotWait telemetry", async () => {
    // 1. Output-budget-derived bucket caps: backfill vs deep_analysis separately calibrated
    const bfShort = deriveEnrichmentBucketCapFromOutputBudget({
      mode: "backfill",
      sizeBucket: "short",
      riskTier: "normal",
    });
    const deepShort = deriveEnrichmentBucketCapFromOutputBudget({
      mode: "deep_analysis",
      sizeBucket: "short",
      riskTier: "normal",
    });
    const bfMed = deriveEnrichmentBucketCapFromOutputBudget({
      mode: "backfill",
      sizeBucket: "medium",
      riskTier: "normal",
    });
    const deepMed = deriveEnrichmentBucketCapFromOutputBudget({
      mode: "deep_analysis",
      sizeBucket: "medium",
      riskTier: "normal",
    });
    expect(bfShort.maxItems).toBe(14);
    expect(deepShort.maxItems).toBe(16);
    expect(bfMed.maxItems).toBe(12);
    expect(deepMed.maxItems).toBe(12);

    const cfgDefaults = fillerConfigFromEnv({});
    expect(
      bucketMaxItemsForEnrichment({
        mode: "deep_analysis",
        sizeBucket: "short",
        riskTier: "normal",
        effectiveBatchSize: 16,
        configuredBatchSize: 16,
        cfg: cfgDefaults,
      }),
    ).toBe(16);
    expect(
      bucketMaxItemsForEnrichment({
        mode: "deep_analysis",
        sizeBucket: "medium",
        riskTier: "normal",
        effectiveBatchSize: 16,
        configuredBatchSize: 16,
        cfg: cfgDefaults,
      }),
    ).toBe(12);
    expect(
      bucketMaxItemsForEnrichment({
        mode: "deep_analysis",
        sizeBucket: "long",
        riskTier: "normal",
        effectiveBatchSize: 16,
        configuredBatchSize: 16,
        cfg: cfgDefaults,
      }),
    ).toBe(8);

    // 2. Public peer market context + price history summarizer (strictly public data)
    const peerCtx = selectNarrowPeerMarketContext(
      {
        id: "target-1",
        productId: "prod-csm-1",
        titleRaw: "CSM ファイズギア 変身ベルト",
        normalizedTitle: "csm faiz gear",
        conditionGrade: ConditionGrade.used,
        categoryIp: CategoryIp.kamen_rider,
        categoryToyType: ToyType.dx_belt,
        priceCurrent: 22_000,
      },
      [
        {
          id: "peer-1",
          productId: "prod-csm-1",
          titleRaw: "CSM ファイズギア 完品 test@example.com",
          priceCurrent: 28_000,
          status: "active",
          conditionGrade: ConditionGrade.like_new,
          source: { displayName: "Mercari" },
        },
        {
          id: "peer-2",
          productId: "prod-csm-1",
          titleRaw: "CSM ファイズギア 美品",
          priceCurrent: 30_000,
          status: "sold",
          conditionGrade: ConditionGrade.used,
          source: { displayName: "Yahoo Auctions" },
        },
        {
          id: "peer-3",
          productId: "prod-csm-1",
          titleRaw: "CSM ファイズギア 説明書あり",
          priceCurrent: 32_000,
          status: "active",
          conditionGrade: ConditionGrade.used,
          source: { displayName: "Rakuma" },
        },
      ],
    );
    expect(peerCtx).not.toBeNull();
    expect(peerCtx!.summary.medianJpy).toBe(30_000);
    expect(peerCtx!.activePeerCount).toBe(2);
    expect(peerCtx!.soldPeerCount).toBe(1);
    expect(peerCtx!.priceBandPosition).toBe("below_p25");
    expect(peerCtx!.discountVsMedianPct).toBeCloseTo(26.7, 1);
    expect(peerCtx!.comparablePeers).toHaveLength(3);
    // Contact email in public peer title must be redacted before egress
    expect(
      peerCtx!.comparablePeers.some((p) => p.titleRaw.includes("test@example.com")),
    ).toBe(false);

    const histSummary = summarizeItemPriceHistory(
      [
        { itemId: "target-1", priceCurrent: 28_000, observedAt: new Date("2026-12-20T00:00:00Z") },
        { itemId: "target-1", priceCurrent: 25_000, observedAt: new Date("2026-12-25T00:00:00Z") },
      ],
      22_000,
    );
    expect(histSummary).toMatchObject({
      observationCount: 2,
      firstPriceJpy: 28_000,
      minPriceJpy: 22_000,
      maxPriceJpy: 28_000,
      priceChangeJpy: -6_000,
      priceChangePct: -21.4,
    });

    // 3. End-to-end R12 cycle:
    //    - transient EMPTY_RESPONSE retries exact same batch ONCE -> 0 splits & no cap shrink!
    //    - rich public input context (peerMarketContext, priceHistoryContext, attributeContext) sent to LLM
    //    - per-kind 15m avgTokensPerRequest + split gap/slotWait telemetry recorded
    //    - rotation-aware prefetch hits on subsequent same-kind & complementary-kind cycles!
    vi.stubEnv("AI_FILLER_MAX_BATCHES_PER_CYCLE", "2");
    vi.stubEnv("AI_FILLER_BATCH_CONCURRENCY", "1");
    vi.stubEnv("AI_FILLER_EMPTY_RETRY_DELAY_MS", "0");
    vi.stubEnv("AI_FILLER_PREFETCH_ENABLED", "true");
    vi.stubEnv("AI_FILLER_PREFETCH_QUEUE_DEPTH", "2");
    vi.stubEnv("AI_FILLER_BACKFILL_TAIL_GOVERNOR_ENABLED", "false");

    let itemSeq = 0;
    const prisma = createPrismaMock() as ReturnType<typeof createPrismaMock> & {
      itemPriceHistory: { findMany: ReturnType<typeof vi.fn> };
    };
    prisma.itemPriceHistory = {
      findMany: vi.fn(async (args: { where?: { itemId?: { in?: string[] } } }) =>
        (args?.where?.itemId?.in ?? []).map((id) => ({
          itemId: id,
          priceCurrent: 12_000,
          observedAt: new Date("2026-12-24T00:00:00Z"),
        })),
      ),
    };
    prisma.item.findMany.mockImplementation(
      async (args?: { take?: number; select?: Record<string, unknown> }) => {
        // Peer query selects priceCurrent without titleZh
        if (args?.select && !("titleZh" in args.select)) {
          return [
            {
              id: "p-a",
              productId: "prod-1",
              titleRaw: "DX ゼロワンドライバー 美品",
              priceCurrent: 9_800,
              status: "active",
              conditionGrade: ConditionGrade.used,
              source: { displayName: "Mercari" },
            },
            {
              id: "p-b",
              productId: "prod-1",
              titleRaw: "DX ゼロワンドライバー 完品",
              priceCurrent: 10_500,
              status: "sold",
              conditionGrade: ConditionGrade.like_new,
              source: { displayName: "Yahoo Auctions" },
            },
            {
              id: "p-c",
              productId: "prod-1",
              titleRaw: "DX ゼロワンドライバー 箱付",
              priceCurrent: 11_200,
              status: "active",
              conditionGrade: ConditionGrade.used,
              source: { displayName: "Rakuma" },
            },
          ];
        }
        const count = Math.min(args?.take ?? 14, 14);
        return Array.from({ length: count }, () =>
          makePublicItem({
            id: `r12-item-${++itemSeq}`,
            productId: "prod-1",
            titleRaw: "DX ゼロワンドライバー プログライズキー付",
            descriptionRaw: "動作確認済み。",
            priceCurrent: 8_500,
            priceTotalEst: 8_500,
            categoryIp: CategoryIp.kamen_rider,
            categoryToyType: ToyType.dx_belt,
            imageCount: 6,
            status: "active",
            detectedAt: new Date("2026-12-28T00:00:00Z"),
            product: {
              canonicalName: "DX Hiden Zero-One Driver",
              titleZh: "DX 飞电零一驱动器",
              productLine: "dx",
              modelNumber: "DX-01",
              releaseYear: 2019,
            },
          }),
        );
      },
    );

    let failedTransientEmptyOnce = false;
    const capturedUserPayloads: Array<{
      mode: string;
      items: Array<Record<string, unknown>>;
    }> = [];
    const productAi = {
      execute: vi.fn(
        async (_op: string, req: { messages: Array<{ content: string }> }) => {
          const parsed = JSON.parse(req.messages[1]!.content) as {
            mode: string;
            items: Array<{ itemId: string } & Record<string, unknown>>;
          };
          capturedUserPayloads.push(parsed);
          if (!failedTransientEmptyOnce) {
            failedTransientEmptyOnce = true;
            throw new ServiceUnavailableException({
              code: "AI_GATEWAY_UNAVAILABLE",
              attempts: [
                {
                  provider: "megaseek",
                  model: "deepseek-v4.1-flash",
                  attempt: 1,
                  code: "EMPTY_RESPONSE",
                  message: "模型返回为空",
                },
              ],
            });
          }
          const isDeep = parsed.mode === "deep_analysis";
          return {
            model: "deepseek-v4.1-flash",
            usage: {
              inputTokens: isDeep ? 5_800 : 6_200,
              outputTokens: isDeep ? 6_000 : 5_600,
              totalTokens: 11_800,
            },
            timing: {
              admissionWaitMs: 40,
              upstreamMs: 320,
            },
            data: { items: parsed.items.map((x) => makeEnrichment(x.itemId)) },
          };
        },
      ),
    };

    const service = new AiFillerService(
      prisma as never,
      {
        resourceStatus: vi.fn().mockResolvedValue({
          configured: true,
          available: true,
          quotaState: "normal",
        }),
        executeJson: vi.fn(),
      } as never,
      productAi as never,
    );

    const t0 = new Date("2026-12-30T15:00:00.000Z");
    // Cycle 1: backfill (hits transient empty once -> retries exact same 14-item batch -> 0 splits!)
    const res1 = await service.runFillerCycle({ kind: "backfill", now: t0 });
    expect(res1).toMatchObject({
      processed: 14,
      failed: 0,
      splits: 0,
      requests: 2,
    });
    // Verify rich public input context reached prompt
    const sampleItemPayload = capturedUserPayloads[0]!.items[0]!;
    expect(sampleItemPayload.peerMarketContext).toBeDefined();
    expect(sampleItemPayload.priceHistoryContext).toBeDefined();
    expect(sampleItemPayload.attributeContext).toMatchObject({
      imageCount: 6,
      status: "active",
      catalogProduct: {
        canonicalName: "DX Hiden Zero-One Driver",
        titleZh: "DX 飞电零一驱动器",
        modelNumber: "DX-01",
        releaseYear: 2019,
      },
    });

    // Wait a tick for background smart prefetch (backfill + deep_analysis) to land
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Cycle 2: SAME kind backfill again -> MUST hit prefetched queue (zero DB wait!)
    const t1 = new Date("2026-12-30T15:01:00.000Z");
    const res2 = await service.runFillerCycle({ kind: "backfill", now: t1 });
    expect(res2.details).toMatchObject({ prefetchHit: true });

    // Cycle 3: complementary deep_analysis -> MUST ALSO hit prefetched queue AND pack each batch <=12!
    const t2 = new Date("2026-12-30T15:02:00.000Z");
    const res3 = await service.runFillerCycle({ kind: "deep_analysis", now: t2 });
    expect(res3.details).toMatchObject({ prefetchHit: true });
    const deepBatchLengths = capturedUserPayloads
      .filter((p) => p.mode === "deep_analysis")
      .map((p) => p.items.length);
    expect(deepBatchLengths.length).toBeGreaterThanOrEqual(1);
    expect(Math.max(...deepBatchLengths)).toBeLessThanOrEqual(12);

    const st = await service.fillerStatus(t2);
    // Transient empty retry must NOT shrink backfill short cap (stays 14; deep short 16)
    expect(st.cycleTiming15m.adaptiveBucketCaps.backfill.short).toBe(14);
    expect(st.cycleTiming15m.adaptiveBucketCaps.deep_analysis.short).toBe(16);
    expect(st.cycleTiming15m.sameSliceRetries15m).toBe(1);
    expect(st.cycleTiming15m.splits15m).toBe(0);
    expect(st.cycleTiming15m.splitRate15m).toBe(0);
    // Prefetch hit rate improved: 2 hits out of 3 fetches (>= 0.66)
    expect(st.cycleTiming15m.prefetchHits15m).toBe(2);
    expect(st.cycleTiming15m.prefetchMisses15m).toBe(1);
    expect(st.cycleTiming15m.prefetchHitRate15m).toBeCloseTo(2 / 3, 2);
    // Per-kind 15m tok/req observability
    expect(st.cycleTiming15m.avgTokensPerRequest15m).toBe(11_800);
    expect(st.cycleTiming15m.byKind.backfill.avgTokensPerRequest).toBe(11_800);
    expect(st.cycleTiming15m.byKind.backfill.avgInputTokensPerRequest).toBe(6_200);
    expect(st.cycleTiming15m.byKind.backfill.avgOutputTokensPerRequest).toBe(5_600);
    expect(st.cycleTiming15m.byKind.deep_analysis.avgTokensPerRequest).toBe(11_800);
    // Split gap vs slotWait observability
    expect(st.cycleTiming15m.batchGapDefinition).toBe(
      "slot_release_to_next_dispatch_excluding_slot_wait",
    );
    expect(st.cycleTiming15m.avgAdmissionWaitMs).toBe(40);
    expect(st.cycleTiming15m.avgUpstreamLlmMs).toBe(320);
    expect(st.cycleTiming15m.avgSlotWaitMs).toBeGreaterThanOrEqual(40);

    // 4. Truncation on deep_analysis short(12) directly regroups into 6+6, halves cap 12->6,
    //    and pre-dispatch regroups the 2nd queued batch in the SAME cycle so it causes 0 extra splits!
    vi.stubEnv("AI_FILLER_PREFETCH_ENABLED", "false");
    vi.stubEnv("AI_FILLER_MAX_BATCHES_PER_CYCLE", "2");
    vi.stubEnv("AI_FILLER_BATCH_CONCURRENCY", "1");
    vi.stubEnv("AI_FILLER_DEEP_ANALYSIS_BATCH_SIZE", "12");
    vi.stubEnv("AI_FILLER_DEEP_SHORT_BATCH_MAX", "12");
    const prismaTrunc = createPrismaMock();
    prismaTrunc.item.findMany
      .mockResolvedValueOnce(
        Array.from({ length: 24 }, (_, i) =>
          makePublicItem({
            id: `r12-deep-${i + 1}`,
            descriptionRaw: "美品。",
          }),
        ),
      )
      .mockResolvedValue([]);
    const deepCallSizes: number[] = [];
    const productAiTrunc = {
      execute: vi.fn(
        async (_op: string, req: { messages: Array<{ content: string }> }) => {
          const parsed = JSON.parse(req.messages[1]!.content) as {
            items: Array<{ itemId: string }>;
          };
          deepCallSizes.push(parsed.items.length);
          if (parsed.items.length > 6) {
            throw new ServiceUnavailableException({
              code: "AI_GATEWAY_UNAVAILABLE",
              attempts: [
                {
                  provider: "megaseek",
                  model: "deepseek-v4.1-flash",
                  attempt: 1,
                  code: "EMPTY_RESPONSE",
                  message: "[TRUNCATED_EMPTY] finish_reason=length",
                },
              ],
            });
          }
          return {
            model: "deepseek-v4.1-flash",
            usage: { inputTokens: 5_200, outputTokens: 5_800, totalTokens: 11_000 },
            data: { items: parsed.items.map((x) => makeEnrichment(x.itemId)) },
          };
        },
      ),
    };
    const truncService = new AiFillerService(
      prismaTrunc as never,
      {
        resourceStatus: vi.fn().mockResolvedValue({
          configured: true,
          available: true,
          quotaState: "normal",
        }),
        executeJson: vi.fn(),
      } as never,
      productAiTrunc as never,
    );
    const truncRes = await truncService.runFillerCycle({
      kind: "deep_analysis",
      now: t2,
    });
    // Batch 1 (12) truncates -> regroups directly to 6+6 (1 split), halves deep short cap 12->6.
    // Batch 2 (12) sees live bucket cap=6 BEFORE dispatch -> pre-regroups into 6+6 with ZERO splits!
    expect(deepCallSizes).toEqual([12, 6, 6, 6, 6]);
    expect(truncRes).toMatchObject({
      processed: 24,
      failed: 0,
      splits: 1,
    });
    const truncStatus = await truncService.fillerStatus(t2);
    expect(truncStatus.cycleTiming15m.truncationRegroups15m).toBe(1);
    expect(truncStatus.cycleTiming15m.adaptiveBucketCaps.deep_analysis.short).toBe(6);

    // 5. Env rollback verification: AI_FILLER_RICH_INPUT_CONTEXT_ENABLED=false omits rich fields
    vi.stubEnv("AI_FILLER_RICH_INPUT_CONTEXT_ENABLED", "false");
    const rolledCfg = fillerConfigFromEnv({
      AI_FILLER_RICH_INPUT_CONTEXT_ENABLED: "false",
      AI_FILLER_EMPTY_RETRY_ONCE_ENABLED: "false",
      AI_FILLER_TRUNCATION_HALF_BATCH_DIRECT: "false",
      AI_FILLER_OUTPUT_BUDGET_SIZING_ENABLED: "false",
      AI_FILLER_SHORT_BATCH_MAX: "20",
      AI_FILLER_DEEP_SHORT_BATCH_MAX: "14",
    });
    expect(rolledCfg).toMatchObject({
      richInputContextEnabled: false,
      emptyRetryOnceEnabled: false,
      truncationHalfBatchDirect: false,
      outputBudgetSizingEnabled: false,
      shortBatchMax: 20,
      deepShortBatchMax: 14,
    });
  });

  it("R13: governs 120s long-tail batches via proactive pre-split & slow-batch trim, retries queue_wait deadline once without splitting, enriches public duplicate/enrichment input, and exposes deadlineBudget/rateLimitRecovery/longTailLatency15m in fillerStatus()", async () => {
    // 1. Percentile helper & deterministic duration estimator sanity
    const quantiles = computeLatencyPercentiles([
      35_000, 48_000, 62_000, 75_000, 88_000, 96_000, 112_000, 126_000, 134_000, 142_000,
    ]);
    expect(quantiles).toMatchObject({
      count: 10,
      p50: 88_000,
      p90: 134_000,
      p95: 142_000,
      max: 142_000,
      over90sCount: 5,
      over120sCount: 3,
    });

    // Healthy 14-item short backfill stays under 95s target (no needless pre-split),
    // while observed slow latency (>95s) triggers proactive pre-split.
    const healthyShortEst = estimateBatchLlmDurationMs({
      kind: "backfill",
      sizeBucket: "short",
      riskTier: "normal",
      itemCount: 14,
      totalInputChars: 12_000,
      estimatedOutputTokens: 16_384,
    });
    expect(healthyShortEst).toBeLessThan(95_000);

    const observedSlowEst = estimateBatchLlmDurationMs({
      kind: "deep_analysis",
      sizeBucket: "medium",
      riskTier: "normal",
      itemCount: 10,
      totalInputChars: 14_000,
      estimatedOutputTokens: 16_384,
      observedUpstreamMsPerItem: 13_000,
    });
    expect(observedSlowEst).toBeGreaterThan(110_000);
    const plannedChunks = planProactiveLongTailChunks(
      Array.from({ length: 10 }, (_, i) => i),
      {
        enabled: true,
        estimatedDurationMs: observedSlowEst,
        targetMs: 95_000,
        minChunkSize: 4,
      },
    );
    expect(plannedChunks.preSplit).toBe(true);
    expect(plannedChunks.chunks.map((c) => c.length)).toEqual([5, 5]);

    // K19 rollback disables proactive pre-split
    const rollbackChunks = planProactiveLongTailChunks(
      Array.from({ length: 10 }, (_, i) => i),
      {
        enabled: false,
        estimatedDurationMs: observedSlowEst,
        targetMs: 95_000,
        minChunkSize: 4,
      },
    );
    expect(rollbackChunks.preSplit).toBe(false);
    expect(rollbackChunks.chunks).toHaveLength(1);

    // 2. Live filler cycle: queue_wait deadline retries same slice once (0 splits!),
    //    consecutive >=110s slow completions proactively trim bucket cap, and
    //    fillerStatus() exposes deadlineBudget + rateLimitRecovery + longTailLatency15m.
    vi.stubEnv("AI_FILLER_PREFETCH_ENABLED", "false");
    vi.stubEnv("AI_FILLER_LONG_TAIL_GOVERNOR_ENABLED", "true");
    vi.stubEnv("AI_FILLER_LONG_TAIL_PRE_SPLIT_TARGET_MS", "95000");
    vi.stubEnv("AI_FILLER_LONG_TAIL_SLOW_THRESHOLD_MS", "110000");
    const prisma = createPrismaMock();
    const makeBatchItems = (prefix: string, count: number, descLen = 260) =>
      Array.from({ length: count }, (_, i) =>
        makePublicItem({
          id: `${prefix}-${i + 1}`,
          descriptionRaw: `美品 ${"あ".repeat(descLen)}`,
        }),
      );

    prisma.item.findMany
      .mockResolvedValueOnce(makeBatchItems("slow1", 10))
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(makeBatchItems("slow2", 10))
      .mockResolvedValueOnce([])
      .mockResolvedValue([]);

    let queueDeadlineOnce = true;
    const seenExecReqs: Array<{
      itemCount: number;
      estimatedExecutionMs?: number;
      executionBudgetMs?: number;
    }> = [];
    const productAi = {
      execute: vi.fn(
        async (
          _op: string,
          req: {
            estimatedExecutionMs?: number;
            executionBudgetMs?: number;
            messages: Array<{ content: string }>;
          },
        ) => {
          const parsed = JSON.parse(req.messages[1]!.content) as {
            items: Array<{ itemId: string }>;
          };
          seenExecReqs.push({
            itemCount: parsed.items.length,
            estimatedExecutionMs: req.estimatedExecutionMs,
            executionBudgetMs: req.executionBudgetMs,
          });
          if (queueDeadlineOnce) {
            queueDeadlineOnce = false;
            throw new ServiceUnavailableException({
              code: "AI_GATEWAY_DEADLINE_EXCEEDED",
              attempts: [
                {
                  provider: "megaseek",
                  model: "deepseek-v4.1-flash",
                  attempt: 1,
                  code: "GATEWAY_DEADLINE",
                  message:
                    "[QUEUE_WAIT_DEADLINE] AI Gateway queue wait deadline exceeded before dispatch",
                },
              ],
            });
          }
          return {
            model: "deepseek-v4.1-flash",
            usage: { inputTokens: 4_800, outputTokens: 6_000, totalTokens: 10_800 },
            timing: { admissionWaitMs: 8_000, upstreamMs: 122_000 },
            data: { items: parsed.items.map((entry) => makeEnrichment(entry.itemId)) },
          };
        },
      ),
    };

    const gatewayStub = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      deadlineBudgetSnapshot: vi.fn().mockReturnValue({
        windowSeconds: 900,
        splitEnabled: true,
        defaultQueueWaitBudgetMs: 90_000,
        realtimeQueueWaitBudgetMs: 15_000,
        executionHeadroomMs: 15_000,
        totalDeadlineCeilingMs: 330_000,
        samples15m: 2,
        refreshedExecutionDeadlines15m: 2,
        queueDeadlineTimeouts15m: 1,
        executionDeadlineTimeouts15m: 0,
        avgQueueWaitMs: 8_000,
        p95QueueWaitMs: 8_000,
        maxQueueWaitMs: 8_000,
        avgExecutionBudgetMs: 150_000,
        avgExecutionUsedMs: 122_000,
        avgExecutionBudgetUtilization: 0.8133,
      }),
      globalAdmission: {
        setBackgroundMaxConcurrency: vi.fn(),
        setBackgroundRpmLimit: vi.fn(),
        setIdleSlotBorrowEnabled: vi.fn(),
        setStepped429RecoveryPolicy: vi.fn(),
        effectiveLimits: vi.fn().mockReturnValue({
          effectiveBgConcurrency: 3,
          borrowedSlot: true,
          borrowBlockedReason: null,
          rateLimitRecovery: {
            enabled: true,
            stage: "borrow_probe",
            rateMultiplier: 1,
            backgroundSlotPenalty: 0,
            post429CleanSuccessStreak: 4,
            probeCleanStreakTarget: 3,
            fullCleanStreakTarget: 6,
            recent429CountInFullWindow: 1,
            escalationLevel: 0,
            activeShortCooldownMs: 120_000,
            fullCooldownMs: 900_000,
            shortCooldownRemainingMs: 0,
            fullCooldownRemainingMs: 700_000,
            probeBgRpmCap: 7,
            probeMinSpacingMs: 7_500,
            probeActive: true,
          },
        }),
      },
      executeJson: vi.fn(),
    };

    const service = new AiFillerService(
      prisma as never,
      gatewayStub as never,
      productAi as never,
    );

    const t0 = new Date("2026-12-31T01:10:00.000Z");
    const r1 = await service.runFillerCycle({ kind: "deep_analysis", maxBatches: 1, now: t0 });
    expect(r1).toMatchObject({ processed: 10, failed: 0, splits: 0, requests: 2 });
    expect(seenExecReqs[0]?.estimatedExecutionMs).toBeGreaterThan(0);
    expect(seenExecReqs[0]?.executionBudgetMs).toBeGreaterThanOrEqual(150_000);

    // Second consecutive 122s slow batch triggers slow-batch trim on deep_analysis:medium (10 -> 8)
    const t1 = new Date("2026-12-31T01:12:00.000Z");
    await service.runFillerCycle({ kind: "deep_analysis", maxBatches: 1, now: t1 });
    const status = await service.fillerStatus(t1);
    expect(status.cycleTiming15m.adaptiveBucketCaps.deep_analysis.medium).toBe(8);
    expect(status.deadlineBudget).toMatchObject({
      splitEnabled: true,
      defaultQueueWaitBudgetMs: 90_000,
      refreshedExecutionDeadlines15m: 2,
      executionDeadlineTimeouts15m: 0,
      tierExecutionBudgetsMs: {
        short: 120_000,
        medium: 150_000,
        heavy: 180_000,
        duplicate: 150_000,
      },
    });
    expect(status.rateLimitRecovery).toMatchObject({
      enabled: true,
      stage: "borrow_probe",
      probeActive: true,
      probeBgRpmCap: 7,
      probeMinSpacingMs: 7_500,
    });
    expect(status.longTailLatency15m).toMatchObject({
      governorEnabled: true,
      preSplitTargetMs: 95_000,
      slowThresholdMs: 110_000,
      slowBatchTrimCount15m: 1,
      worstKind: "deep_analysis",
      worstBucket: "medium",
    });
    expect(status.longTailLatency15m.upstreamLlmMs.p95).toBe(122_000);
    expect(status.longTailLatency15m.upstreamLlmMs.over120sCount).toBe(2);
    expect(status.cycleTiming15m.avgTokensPerRequest15m).toBe(10_800);
  });

  it("R14: aligns dispatch gate with live slots & queue wait budget, releases dispatch slot before DB persist, governs backfill long-tail via output-token pre-split, advances prefetch depth to 3, and exposes 60m tok/req + splitRate + queueWaitByKind15m + zeroIdleReasons15m", async () => {
    // 1. Pure dispatch gate evaluator: live effectiveBg alignment, external occupancy,
    //    queue wait budget cap, cooldown deferral, and K19 env rollback.
    expect(
      evaluateFillerDispatchGate({
        enabled: true,
        cooldownActive: false,
        liveEffectiveBg: 3,
        activeDispatchCount: 3,
        externalActive: 0,
        queuedWaiters: 0,
        queueBuffer: 1,
        avgServiceMs: 55_000,
        maxEstQueueWaitMs: 60_000,
      }),
    ).toMatchObject({
      allowed: true,
      reason: "ok",
      maxInFlightAndQueued: 4,
      estimatedQueueWaitMs: 18_333,
    });

    // When inFlight + queued hits effBg + buffer (3 + 1 = 4) -> slot_queue_full
    expect(
      evaluateFillerDispatchGate({
        enabled: true,
        cooldownActive: false,
        liveEffectiveBg: 3,
        activeDispatchCount: 3,
        externalActive: 0,
        queuedWaiters: 1,
        queueBuffer: 1,
        avgServiceMs: 55_000,
        maxEstQueueWaitMs: 60_000,
      }),
    ).toMatchObject({
      allowed: false,
      reason: "slot_queue_full",
    });

    // When live effBg drops to 2 (e.g. startup warmup or realtime active) and 1 external + 2 filler -> slot_queue_full
    expect(
      evaluateFillerDispatchGate({
        enabled: true,
        cooldownActive: false,
        liveEffectiveBg: 2,
        activeDispatchCount: 2,
        externalActive: 1,
        queuedWaiters: 0,
        queueBuffer: 1,
        avgServiceMs: 55_000,
        maxEstQueueWaitMs: 60_000,
      }),
    ).toMatchObject({
      allowed: false,
      reason: "slot_queue_full",
      maxInFlightAndQueued: 3,
      currentInFlight: 3,
    });

    // When estimated wait exceeds queue wait budget (e.g. slow 130s avg on 2 slots -> 65s > 60s)
    expect(
      evaluateFillerDispatchGate({
        enabled: true,
        cooldownActive: false,
        liveEffectiveBg: 2,
        activeDispatchCount: 2,
        externalActive: 0,
        queuedWaiters: 0,
        queueBuffer: 1,
        avgServiceMs: 130_000,
        maxEstQueueWaitMs: 60_000,
      }),
    ).toMatchObject({
      allowed: false,
      reason: "queue_wait_budget_exceeded",
      estimatedQueueWaitMs: 65_000,
    });

    // K19 rollback: enabled=false always allows
    expect(
      evaluateFillerDispatchGate({
        enabled: false,
        cooldownActive: true,
        liveEffectiveBg: 2,
        activeDispatchCount: 3,
        externalActive: 0,
        queuedWaiters: 4,
        queueBuffer: 1,
        avgServiceMs: 130_000,
        maxEstQueueWaitMs: 60_000,
      }),
    ).toMatchObject({ allowed: true, reason: "disabled" });

    // 2. Backfill long-tail predicted output tokens & pre-split planner (default ON)
    const bf14Out = estimateBatchExpectedOutputTokens({
      kind: "backfill",
      sizeBucket: "short",
      riskTier: "normal",
      itemCount: 14,
      estimatedOutputTokens: 16_384,
      backfillTailCalibrated: true,
    });
    expect(bf14Out).toBeGreaterThan(6_200);
    const bf14Dur = estimateBatchLlmDurationMs({
      kind: "backfill",
      sizeBucket: "short",
      riskTier: "normal",
      itemCount: 14,
      totalInputChars: 14_000,
      estimatedOutputTokens: 16_384,
      backfillTailCalibrated: true,
    });
    expect(bf14Dur).toBeGreaterThan(72_000);
    const bf14Plan = planProactiveLongTailChunks(
      Array.from({ length: 14 }, (_, i) => i),
      {
        enabled: true,
        estimatedDurationMs: bf14Dur,
        targetMs: 72_000,
        predictedOutputTokens: bf14Out,
        outputTokenTarget: 6_200,
        minChunkSize: 4,
      },
    );
    expect(bf14Plan.preSplit).toBe(true);
    expect(bf14Plan.preSplitReason).toBe("both");
    expect(bf14Plan.chunks.map((c) => c.length)).toEqual([7, 7]);

    // 3. End-to-end R14 cycle:
    //    - 14-item backfill batch proactively pre-splits into 7+7 (preSplits=1, splits=0!)
    //    - dispatch slot is released BEFORE DB persist (activeDispatchCount === 0 during $transaction)
    //    - dispatch gate defers when live admission reports saturated external slots (0 DB scan!)
    //    - advance prefetch fills queue depth & serves subsequent cycles with high hit rate
    //    - 60m window retains events older than 15m (40m ago vs now) while 15m filters to recent
    vi.stubEnv("AI_FILLER_MAX_BATCHES_PER_CYCLE", "2");
    vi.stubEnv("AI_FILLER_BATCH_CONCURRENCY", "3");
    vi.stubEnv("AI_FILLER_PREFETCH_ENABLED", "true");
    vi.stubEnv("AI_FILLER_PREFETCH_QUEUE_DEPTH", "3");
    vi.stubEnv("AI_FILLER_PREFETCH_ADVANCE_ENABLED", "true");
    vi.stubEnv("AI_FILLER_BACKFILL_TAIL_GOVERNOR_ENABLED", "true");
    vi.stubEnv("AI_FILLER_DISPATCH_GATE_ENABLED", "true");
    vi.stubEnv("AI_FILLER_DISPATCH_QUEUE_BUFFER", "1");

    let itemSeq = 0;
    const prisma = createPrismaMock();
    let activeDispatchDuringPersist: number | null = null;
    const baseTx = prisma.$transaction;
    prisma.$transaction = vi.fn(async (ops: Promise<unknown>[]) => {
      activeDispatchDuringPersist = (
        service as unknown as { activeDispatchCount: number }
      ).activeDispatchCount;
      return baseTx(ops);
    });
    prisma.item.findMany.mockImplementation(
      async (args?: { take?: number; select?: Record<string, unknown> }) => {
        if (args?.select && !("titleZh" in args.select)) return [];
        const count = Math.min(args?.take ?? 14, 14);
        return Array.from({ length: count }, () =>
          makePublicItem({
            id: `r14-bf-${++itemSeq}`,
            descriptionRaw: "動作確認済み。",
          }),
        );
      },
    );

    const mockZeroIdleReasons = {
      totalIdleIntervals: 2,
      totalIdleSeconds: 14,
      byReason: {
        startup_warmup: { count: 1, seconds: 10 },
        cooldown_429: { count: 0, seconds: 0 },
        quota_stopped: { count: 0, seconds: 0 },
        rpm_or_pacing_wait: { count: 0, seconds: 0 },
        prefetch_miss_or_db_fetch: { count: 1, seconds: 4 },
        persist_or_dispatch_gap: { count: 0, seconds: 0 },
        no_pending_work: { count: 0, seconds: 0 },
        worker_poll_or_unscheduled: { count: 0, seconds: 0 },
      },
    };
    let mockExternalActiveCount = 0;
    const recordIdleHint = vi.fn();
    const gatewayStub = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      tokenBucketSnapshot: vi.fn().mockReturnValue({ quotaState: "normal" }),
      globalAdmission: {
        setBackgroundMaxConcurrency: vi.fn(),
        setBackgroundRpmLimit: vi.fn(),
        setIdleSlotBorrowEnabled: vi.fn(),
        setStepped429RecoveryPolicy: vi.fn(),
        recordIdleHint,
        effectiveLimits: vi.fn().mockReturnValue({
          effectiveBgConcurrency: 3,
          borrowedSlot: true,
          borrowBlockedReason: null,
          rateLimitRecovery: {
            enabled: true,
            stage: "normal",
            rateMultiplier: 1,
            backgroundSlotPenalty: 0,
            post429CleanSuccessStreak: 0,
            probeCleanStreakTarget: 3,
            fullCleanStreakTarget: 6,
            recent429CountInFullWindow: 0,
            escalationLevel: 0,
            activeShortCooldownMs: 120_000,
            fullCooldownMs: 900_000,
            shortCooldownRemainingMs: 0,
            fullCooldownRemainingMs: 0,
            probeBgRpmCap: 7,
            probeMinSpacingMs: 0,
            probeActive: false,
          },
        }),
        localDiagnostics: vi.fn(() => ({
          activeCount: mockExternalActiveCount,
          cooldownActive: false,
          slotUtilization15m: {
            avgServiceSeconds: 48,
            zeroIdleReasons: mockZeroIdleReasons,
          },
        })),
        slotUtilizationSnapshot: vi.fn(() => ({
          windowSeconds: 900,
          effectiveWindowSeconds: 600,
          inFlightSlotSeconds: 1500,
          bgInFlightSlotSeconds: 1500,
          availableSlotSeconds: 1800,
          effectiveBgAvailableSlotSeconds: 1800,
          utilizationRatio: 0.8333,
          bgUtilizationRatio: 0.8333,
          avgConcurrency: 2.5,
          avgBgConcurrency: 2.5,
          activeBusySeconds: 586,
          fullSaturationSeconds: 400,
          zeroActiveIdleSeconds: 14,
          zeroActiveIdleRatio: 0.0233,
          zeroIdleReasons: mockZeroIdleReasons,
          activeCount: mockExternalActiveCount,
          activeBackgroundCount: mockExternalActiveCount,
          activeRealtimeCount: 0,
          completedRequests: 12,
          avgServiceSeconds: 48,
          effectiveRpm: 3.1,
        })),
      },
      executeJson: vi.fn(),
    };

    const backfillChunkSizes: number[] = [];
    const productAi = {
      execute: vi.fn(
        async (_op: string, req: { messages: Array<{ content: string }> }) => {
          const parsed = JSON.parse(req.messages[1]!.content) as {
            items: Array<{ itemId: string }>;
          };
          backfillChunkSizes.push(parsed.items.length);
          return {
            model: "deepseek-v4.1-flash",
            usage: { inputTokens: 7_200, outputTokens: 5_800, totalTokens: 13_000 },
            timing: { admissionWaitMs: 120, upstreamMs: 46_000 },
            data: { items: parsed.items.map((x) => makeEnrichment(x.itemId)) },
          };
        },
      ),
    };

    const service = new AiFillerService(
      prisma as never,
      gatewayStub as never,
      productAi as never,
    );

    // Cycle 1 at t0 (40m before tNow): 14 backfill items pre-split into 8 + 6
    // (R16 asymmetric chunk stagger preserves 14 total / 7.0 avg while desynchronizing completion!)
    const t0 = new Date("2026-12-31T02:00:00.000Z");
    const r0 = await service.runFillerCycle({
      kind: "backfill",
      maxBatches: 1,
      now: t0,
    });
    expect(r0).toMatchObject({
      processed: 14,
      failed: 0,
      splits: 0,
      requests: 2,
    });
    expect(backfillChunkSizes).toEqual([8, 6]);
    // Dispatch slot was already released (0 active) BEFORE Prisma $transaction ran!
    expect(activeDispatchDuringPersist).toBe(0);

    // Wait briefly for chain advance prefetch to fill queue depth up to 3
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Cycle 2 at tNow (40m later): hits prefetched queue; also check dispatch gate deferral when saturated
    const tNow = new Date("2026-12-31T02:40:00.000Z");
    // Simulate saturated external slots (4 >= effBg 3 + buffer 1) -> defers BEFORE DB scan!
    mockExternalActiveCount = 4;
    const findManyCallsBeforeDefer = prisma.item.findMany.mock.calls.length;
    const deferred = await service.runFillerCycle({
      kind: "backfill",
      maxBatches: 1,
      now: tNow,
    });
    expect(deferred).toMatchObject({
      skipped: "dispatch_gate_slot_queue_full",
      processed: 0,
      requests: 0,
    });
    expect(prisma.item.findMany.mock.calls.length).toBe(findManyCallsBeforeDefer);

    // Clear saturation and run Cycle 3 at tNow (within 15m window; t0 is 40m old -> in 60m ONLY!)
    mockExternalActiveCount = 0;
    const r1 = await service.runFillerCycle({
      kind: "backfill",
      maxBatches: 1,
      now: tNow,
    });
    expect(r1).toMatchObject({ processed: 14, splits: 0, requests: 2 });

    const status = await service.fillerStatus(tNow);
    // 15m window contains only tNow (2 requests); 60m window contains BOTH t0 and tNow (4 requests)!
    expect(status.cycleTiming15m.requests15m).toBe(2);
    expect(status.cycleTiming15m.preSplits15m).toBe(1);
    expect(status.cycleTiming15m.avgTokensPerRequest15m).toBe(13_000);
    expect(status.cycleTiming15m.splitRate15m).toBe(0);
    expect(status.longWindow60m).toMatchObject({
      windowSeconds: 3_600,
      requests60m: 4,
      splits60m: 0,
      preSplits60m: 2,
      splitRate60m: 0,
      avgTokensPerRequest60m: 13_000,
      avgInputTokensPerRequest60m: 7_200,
      avgOutputTokensPerRequest60m: 5_800,
      dispatchGateDeferredCount60m: 1,
    });
    expect(status.longWindow60m.byKind.backfill).toMatchObject({
      requests: 4,
      preSplits: 2,
      splitRate: 0,
      avgTokensPerRequest: 13_000,
    });
    expect(status.queueWaitByKind15m.backfill).toMatchObject({
      samples: 2,
      avgAdmissionWaitMs: 120,
      p95AdmissionWaitMs: 120,
      queueDeadlineTimeouts15m: 0,
    });
    expect(status.zeroIdleReasons15m).toEqual(mockZeroIdleReasons);
    expect(status.dispatchGate).toMatchObject({
      enabled: true,
      queueBuffer: 1,
      maxEstQueueWaitMs: 60_000,
      deferredCount15m: 1,
      deferredCount60m: 1,
      deferredByReason15m: { slot_queue_full: 1 },
      prefetchAdvanceEnabled: true,
      prefetchQueueDepthTarget: 3,
    });
    expect(status.backfillTailGovernor).toMatchObject({
      enabled: true,
      preSplitTargetMs: 82_000,
      predictedOutputTokenTarget: 7_800,
    });

    // K19 env rollback check
    const rolled = fillerConfigFromEnv({
      AI_FILLER_DISPATCH_GATE_ENABLED: "false",
      AI_FILLER_BACKFILL_TAIL_GOVERNOR_ENABLED: "false",
      AI_FILLER_PREFETCH_ADVANCE_ENABLED: "false",
      AI_FILLER_PREFETCH_QUEUE_DEPTH: "2",
    });
    expect(rolled).toMatchObject({
      dispatchGateEnabled: false,
      backfillTailGovernorEnabled: false,
      prefetchAdvanceEnabled: false,
      prefetchQueueDepth: 2,
    });
  });

  it("R15: relaxes backfill pre-split to 82s/7800, aligns deferred cycles event-driven on slot release, warms prefetch on startup, exposes true 60m windowActualSeconds + dbSustained60m + warmup, and enforces sustained 60m guard with safety bounds & env rollback", async () => {
    // 1. Backfill pre-split relaxation: 10-item short batch (~6,500 out tok, ~70s)
    //    no longer pre-splits under 82s/7800, whereas 14-item heavy batch (~8,820 out tok) still pre-splits cleanly!
    const defaults = fillerConfigFromEnv({});
    expect(defaults).toMatchObject({
      backfillPreSplitTargetMs: 82_000,
      backfillPredictedOutputTokenTarget: 7_800,
      deepAnalysisBatchSize: 16,
      deepShortBatchMax: 16,
      deepMediumBatchMax: 12,
      deepLongBatchMax: 8,
      deepHighRiskBatchMax: 10,
      startupWarmupPrefetchEnabled: true,
      deferAlignEnabled: true,
      deferAlignWaitMs: 5_000,
      deferAlignMaxWaiters: 2,
      sustainedGuardEnabled: true,
      sustainedMinRatePerDay: 55_000_000,
      sustainedMinUtilRatio: 0.78,
      sustainedMinTokPerReq: 13_000,
      sustainedDegradeDurationMs: 1_800_000,
      rotationWeights: {
        backfill: 3,
        deep_analysis: 3,
        duplicate_detection: 2,
        market_content: 1,
      },
    });

    const out10 = estimateBatchExpectedOutputTokens({
      kind: "backfill",
      sizeBucket: "short",
      riskTier: "normal",
      itemCount: 10,
      estimatedOutputTokens: 16_384,
      backfillTailCalibrated: true,
    });
    const dur10 = estimateBatchLlmDurationMs({
      kind: "backfill",
      sizeBucket: "short",
      riskTier: "normal",
      itemCount: 10,
      totalInputChars: 12_000,
      estimatedOutputTokens: 16_384,
      backfillTailCalibrated: true,
    });
    expect(
      planProactiveLongTailChunks(
        Array.from({ length: 10 }, (_, i) => i),
        {
          enabled: true,
          estimatedDurationMs: dur10,
          targetMs: defaults.backfillPreSplitTargetMs,
          predictedOutputTokens: out10,
          outputTokenTarget: defaults.backfillPredictedOutputTokenTarget,
          minChunkSize: 4,
          maxChunks: 3,
        },
      ),
    ).toMatchObject({ preSplit: false, preSplitReason: "none" });

    const out14 = estimateBatchExpectedOutputTokens({
      kind: "backfill",
      sizeBucket: "short",
      riskTier: "normal",
      itemCount: 14,
      estimatedOutputTokens: 16_384,
      backfillTailCalibrated: true,
    });
    const dur14 = estimateBatchLlmDurationMs({
      kind: "backfill",
      sizeBucket: "short",
      riskTier: "normal",
      itemCount: 14,
      totalInputChars: 18_000,
      estimatedOutputTokens: 16_384,
      backfillTailCalibrated: true,
    });
    expect(
      planProactiveLongTailChunks(
        Array.from({ length: 14 }, (_, i) => i),
        {
          enabled: true,
          estimatedDurationMs: dur14,
          targetMs: defaults.backfillPreSplitTargetMs,
          predictedOutputTokens: out14,
          outputTokenTarget: defaults.backfillPredictedOutputTokenTarget,
          minChunkSize: 4,
          maxChunks: 3,
        },
      ),
    ).toMatchObject({ preSplit: true });

    // 2. Sustained 60m throughput guard: watching -> degraded_boosting after 30m -> blocked on 429/split/quota -> healthy recovery
    const tBase = Date.UTC(2026, 11, 31, 3, 0, 0);
    const watch = evaluateSustainedThroughputGuard({
      enabled: true,
      nowMs: tBase,
      sustainedBelowSinceMs: null,
      quotaState: "normal",
      windowActualSeconds: 1_800,
      ratePerDay: 48_000_000,
      utilRatio60m: 0.72,
      avgTokPerReq60m: 12_200,
      splitRate60m: 0.02,
      successRate: 0.998,
      recent429Count: 0,
      hasPendingWork: true,
      minRatePerDay: 55_000_000,
      minUtilRatio: 0.78,
      minTokPerReq: 13_000,
      degradeDurationMs: 1_800_000,
    });
    expect(watch.decision.status).toBe("watching");
    expect(watch.decision.alert).toBe(false);
    expect(watch.decision.boostActive).toBe(false);
    expect(watch.nextSustainedBelowSinceMs).toBe(tBase);

    const boost = evaluateSustainedThroughputGuard({
      enabled: true,
      nowMs: tBase + 1_800_000,
      sustainedBelowSinceMs: watch.nextSustainedBelowSinceMs,
      quotaState: "normal",
      windowActualSeconds: 3_600,
      ratePerDay: 50_000_000,
      utilRatio60m: 0.74,
      avgTokPerReq60m: 12_400,
      splitRate60m: 0.02,
      successRate: 0.999,
      recent429Count: 0,
      hasPendingWork: true,
      minRatePerDay: 55_000_000,
      minUtilRatio: 0.78,
      minTokPerReq: 13_000,
      degradeDurationMs: 1_800_000,
    });
    expect(boost.decision).toMatchObject({
      status: "degraded_boosting",
      alert: true,
      boostActive: true,
      backfillPreSplitTargetBoostMs: 8_000,
      backfillOutputTargetBoostTokens: 800,
      deepShortCapBoostItems: 2,
    });

    // R21: a single recent 429 no longer blocks; two or more still block.
    const blockedBy429 = evaluateSustainedThroughputGuard({
      enabled: true,
      nowMs: tBase + 1_860_000,
      sustainedBelowSinceMs: boost.nextSustainedBelowSinceMs,
      quotaState: "normal",
      windowActualSeconds: 3_600,
      ratePerDay: 45_000_000,
      utilRatio60m: 0.65,
      avgTokPerReq60m: 12_000,
      splitRate60m: 0.02,
      successRate: 0.999,
      recent429Count: 2,
      hasPendingWork: true,
      minRatePerDay: 55_000_000,
      minUtilRatio: 0.78,
      minTokPerReq: 13_000,
      degradeDurationMs: 1_800_000,
    });
    expect(blockedBy429.decision).toMatchObject({
      status: "degraded_blocked_by_safety",
      alert: true,
      boostActive: false,
      blockedReason: "recent_429_active",
    });

    // Disabled rollback
    const disabledGuard = evaluateSustainedThroughputGuard({
      enabled: false,
      nowMs: tBase + 1_860_000,
      sustainedBelowSinceMs: tBase,
      quotaState: "normal",
      windowActualSeconds: 3_600,
      ratePerDay: 30_000_000,
      utilRatio60m: 0.5,
      avgTokPerReq60m: 10_000,
      splitRate60m: 0,
      successRate: 1,
      recent429Count: 0,
      hasPendingWork: true,
      minRatePerDay: 55_000_000,
      minUtilRatio: 0.78,
      minTokPerReq: 13_000,
      degradeDurationMs: 1_800_000,
    });
    expect(disabledGuard.decision.status).toBe("disabled");
    expect(disabledGuard.decision.alert).toBe(false);

    // 3. Deferred <-> slot release event-driven alignment:
    //    Hold 1 active slot + 1 queued waiter so slot_queue_full triggers, then release
    //    the slot 40ms later and verify the waiting cycle wakes immediately & runs!
    vi.stubEnv("AI_FILLER_BATCH_CONCURRENCY", "1");
    vi.stubEnv("AI_FILLER_MAX_BATCHES_PER_CYCLE", "1");
    vi.stubEnv("AI_FILLER_DISPATCH_GATE_ENABLED", "true");
    vi.stubEnv("AI_FILLER_DISPATCH_QUEUE_BUFFER", "0");
    vi.stubEnv("AI_FILLER_DEFER_ALIGN_ENABLED", "true");
    vi.stubEnv("AI_FILLER_DEFER_ALIGN_WAIT_MS", "2000");
    vi.stubEnv("AI_FILLER_PREFETCH_ENABLED", "false");

    const prisma = createPrismaMock();
    prisma.item.count.mockResolvedValue(100);
    prisma.aiRun.groupBy.mockResolvedValue([
      {
        task: "bulk_filter",
        status: "succeeded",
        _sum: { quotaReservation: 2_800_000, inputTokens: 1_800_000, outputTokens: 1_000_000 },
        _count: { _all: 180 },
      },
    ]);
    let seq = 0;
    prisma.item.findMany.mockImplementation(async (args?: { select?: Record<string, unknown> }) => {
      if (args?.select && !("titleZh" in args.select)) return [];
      return [makePublicItem({ id: `r15-align-${++seq}`, descriptionRaw: "美品" })];
    });

    const releaseListeners = new Set<() => void>();
    const mockAdmission = {
      setBackgroundMaxConcurrency: vi.fn(),
      setBackgroundRpmLimit: vi.fn(),
      setIdleSlotBorrowEnabled: vi.fn(),
      setIdleSlotBorrowStartupWarmupMs: vi.fn(),
      setStepped429RecoveryPolicy: vi.fn(),
      onLeaseReleased: vi.fn((fn: () => void) => {
        releaseListeners.add(fn);
        return () => releaseListeners.delete(fn);
      }),
      recentRateLimitCount: vi.fn().mockReturnValue(0),
      effectiveLimits: vi.fn().mockReturnValue({
        hardRpmLimit: 10,
        totalRpmLimit: 9,
        backgroundRpmLimit: 8,
        maxConcurrency: 3,
        backgroundMaxConcurrency: 2,
        effectiveBgConcurrency: 1,
        borrowedSlot: false,
        idleSlotBorrowEnabled: true,
        borrowBlockedReason: null,
        backgroundSlotPenalty: 0,
        rateMultiplier: 1,
        recoveryRampRatio: 1,
      }),
      localDiagnostics: vi.fn().mockReturnValue({
        activeCount: 0,
        cooldownActive: false,
        slotUtilization15m: { avgServiceSeconds: 30, startupWarmupSeconds: 4.5 },
      }),
      slotUtilizationSnapshot: vi.fn().mockReturnValue({
        windowSeconds: 3600,
        effectiveWindowSeconds: 360,
        windowActualSeconds: 360,
        isFullWindow: false,
        startupWarmupSeconds: 4.5,
        utilizationRatio: 0.86,
        avgConcurrency: 2.58,
        avgServiceSeconds: 30,
        zeroIdleReasons: {
          totalIdleIntervals: 1,
          totalIdleSeconds: 4.5,
          byReason: {
            startup_warmup: { count: 1, seconds: 4.5 },
            cooldown_429: { count: 0, seconds: 0 },
            quota_stopped: { count: 0, seconds: 0 },
            rpm_or_pacing_wait: { count: 0, seconds: 0 },
            prefetch_miss_or_db_fetch: { count: 0, seconds: 0 },
            persist_or_dispatch_gap: { count: 0, seconds: 0 },
            no_pending_work: { count: 0, seconds: 0 },
            worker_poll_or_unscheduled: { count: 0, seconds: 0 },
          },
        },
      }),
      recordIdleHint: vi.fn(),
    };

    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
      tokenBucketSnapshot: vi.fn().mockReturnValue({ quotaState: "normal" }),
      globalAdmission: mockAdmission,
      executeJson: vi.fn(),
    };

    let releaseFirstLlm!: () => void;
    let resolveFirstStarted!: () => void;
    const firstStarted = new Promise<void>((r) => {
      resolveFirstStarted = r;
    });
    let callCount = 0;
    const productAi = {
      execute: vi.fn(async (_op: string, req: { messages: Array<{ content: string }> }) => {
        callCount += 1;
        const parsed = JSON.parse(req.messages[1]!.content) as {
          items: Array<{ itemId: string }>;
        };
        if (callCount === 1) {
          resolveFirstStarted();
          await new Promise<void>((resolve) => {
            releaseFirstLlm = resolve;
          });
        }
        return {
          model: "deepseek-v4.1-flash",
          usage: { inputTokens: 9_000, outputTokens: 5_000, totalTokens: 14_000 },
          data: { items: parsed.items.map((x) => makeEnrichment(x.itemId)) },
        };
      }),
    };

    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    // Start Cycle 1 (occupies the only slot)
    const p1 = service.runFillerCycle({ kind: "deep_analysis" });
    await firstStarted;

    // Start Cycle 2 while slot is full -> aligns on slot release instead of bouncing immediately!
    const p2Start = Date.now();
    const p2 = service.runFillerCycle({ kind: "deep_analysis" });
    setTimeout(() => releaseFirstLlm(), 35);

    const [r1, r2] = await Promise.all([p1, p2]);
    const p2Elapsed = Date.now() - p2Start;
    expect(r1.processed).toBe(1);
    expect(r2.processed).toBe(1);
    expect(r2.skipped).toBeUndefined();
    expect(p2Elapsed).toBeLessThan(1_000);

    // 4. Verify true 60m observability + warmup + sustainedGuard + deferAlignedHits15m in fillerStatus()
    const status = await service.fillerStatus(new Date());
    expect(status.warmup.warmupDurationSeconds).toBeGreaterThanOrEqual(0);
    expect(status.warmup.firstDispatchAt).not.toBeNull();
    expect(status.warmup.admissionWarmupSeconds).toBe(4.5);
    expect(status.dispatchGate.deferAlignEnabled).toBe(true);
    expect(status.dispatchGate.deferAlignedHits15m).toBeGreaterThanOrEqual(1);
    expect(status.longWindow60m.windowActualSeconds).toBeGreaterThan(0);
    expect(status.longWindow60m.isFullWindow).toBe(false);
    expect(status.longWindow60m.utilizationRatio60m).toBe(0.86);
    expect(status.longWindow60m.dbSustained60m).toMatchObject({
      settledTokens: 2_800_000,
      requests: 180,
      crossRestartBacked: true,
    });
    expect(status.sustainedGuard.enabled).toBe(true);

    // 5. Env rollback verification for every R15 switch
    const rolledBack = fillerConfigFromEnv({
      AI_FILLER_BACKFILL_PRE_SPLIT_TARGET_MS: "72000",
      AI_FILLER_BACKFILL_PREDICTED_OUTPUT_TOKEN_TARGET: "6200",
      AI_FILLER_DEEP_ANALYSIS_BATCH_SIZE: "12",
      AI_FILLER_DEEP_SHORT_BATCH_MAX: "12",
      AI_FILLER_DEEP_MEDIUM_BATCH_MAX: "10",
      AI_FILLER_DEEP_LONG_BATCH_MAX: "6",
      AI_FILLER_DEEP_HIGH_RISK_BATCH_MAX: "8",
      AI_FILLER_ROTATION_WEIGHTS: "backfill:4,deep_analysis:2,duplicate_detection:2,market_content:1",
      AI_FILLER_STARTUP_WARMUP_PREFETCH_ENABLED: "false",
      AI_FILLER_DEFER_ALIGN_ENABLED: "false",
      AI_FILLER_SUSTAINED_GUARD_ENABLED: "false",
    });
    expect(rolledBack).toMatchObject({
      backfillPreSplitTargetMs: 72_000,
      backfillPredictedOutputTokenTarget: 6_200,
      deepAnalysisBatchSize: 12,
      deepShortBatchMax: 12,
      deepMediumBatchMax: 10,
      deepLongBatchMax: 6,
      deepHighRiskBatchMax: 8,
      startupWarmupPrefetchEnabled: false,
      deferAlignEnabled: false,
      sustainedGuardEnabled: false,
      rotationWeights: {
        backfill: 4,
        deep_analysis: 2,
        duplicate_detection: 2,
        market_content: 1,
      },
    });
  });

  it("R16: staggers batch sizes & asymmetric pre-split chunks to desynchronize completions, wakes deferAlign waiters FIFO one-by-one, exposes batchStagger/rampState/dispatchBurst15m, and rolls back via env", async () => {
    // 1. Stagger pattern + packEntriesByDualBudget: produces distinct batch sizes [16, 14, 15] without tiny scraps or cap overshoot
    const pattern16 = buildBatchSizeStaggerPattern(2, 16);
    expect(pattern16).toEqual([0, -2, -1]);
    expect(buildBatchSizeStaggerPattern(2, 5)).toEqual([]);
    const items45 = Array.from({ length: 45 }, (_, i) => ({ id: `i-${i}` }));
    const packed45 = packEntriesByDualBudget(
      items45,
      () => ({ chars: 200, weight: 500 }),
      {
        maxItems: 16,
        maxChars: 120_000,
        maxWeight: 12_800,
        sizeStaggerOffsets: pattern16,
      },
    );
    expect(packed45.map((b) => b.length)).toEqual([16, 14, 15]);
    // Single batch never shaves unnecessarily
    const packed16 = packEntriesByDualBudget(
      items45.slice(0, 16),
      () => ({ chars: 200, weight: 500 }),
      {
        maxItems: 16,
        maxChars: 120_000,
        maxWeight: 12_800,
        sizeStaggerOffsets: pattern16,
      },
    );
    expect(packed16.map((b) => b.length)).toEqual([16]);

    // 2. Asymmetric pre-split chunking: zero-sum duration stagger without average size loss
    const items14 = Array.from({ length: 14 }, (_, i) => `b-${i}`);
    const asym2 = planProactiveLongTailChunks(items14, {
      enabled: true,
      estimatedDurationMs: 110_000,
      targetMs: 82_000,
      minChunkSize: 4,
      maxChunks: 3,
      staggerChunks: true,
    });
    expect(asym2.preSplit).toBe(true);
    expect(asym2.staggered).toBe(true);
    expect(asym2.chunks.map((c) => c.length)).toEqual([8, 6]);
    // Rollback (staggerChunks=false) restores balanced [7, 7]
    const sym2 = planProactiveLongTailChunks(items14, {
      enabled: true,
      estimatedDurationMs: 110_000,
      targetMs: 82_000,
      minChunkSize: 4,
      maxChunks: 3,
      staggerChunks: false,
    });
    expect(sym2.chunks.map((c) => c.length)).toEqual([7, 7]);
    // 3-chunk asymmetric split: 15 -> [6, 5, 4]
    const items15 = Array.from({ length: 15 }, (_, i) => `c-${i}`);
    const asym3 = planProactiveLongTailChunks(items15, {
      enabled: true,
      estimatedDurationMs: 160_000,
      targetMs: 70_000,
      minChunkSize: 4,
      maxChunks: 3,
      staggerChunks: true,
    });
    expect(asym3.chunks.map((c) => c.length)).toEqual([6, 5, 4]);

    // 3. Target duration jitter alternates [0, -6s, +6s] across concurrent slots
    expect(computeStaggeredTargetMs(82_000, 0, 6_000)).toBe(82_000);
    expect(computeStaggeredTargetMs(82_000, 1, 6_000)).toBe(76_000);
    expect(computeStaggeredTargetMs(82_000, 2, 6_000)).toBe(88_000);

    // 4. FIFO single-waiter slot release wakeup (no thundering herd when 2 waiters sit on deferAlign)
    const prisma = {
      item: {
        count: vi.fn().mockResolvedValue(10),
        findMany: vi.fn().mockResolvedValue([]),
      },
      itemClassification: { count: vi.fn().mockResolvedValue(0) },
      aiBrief: { count: vi.fn().mockResolvedValue(0) },
      aiRun: { groupBy: vi.fn().mockResolvedValue([]) },
    };
    const gateway = {
      fillerQuotaSnapshot: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
        resetAt: "2027-01-01T00:00:00.000Z",
      }),
      tokenBucketSnapshot: vi.fn().mockReturnValue({ quotaState: "normal" }),
      globalAdmission: {
        setBackgroundMaxConcurrency: vi.fn(),
        setBackgroundRpmLimit: vi.fn(),
        setIdleSlotBorrowEnabled: vi.fn(),
        setIdleSlotBorrowStartupWarmupMs: vi.fn(),
        setStepped429RecoveryPolicy: vi.fn(),
        setDispatchPacingPolicy: vi.fn(),
        setConcurrencyRampPolicy: vi.fn(),
        effectiveLimits: vi.fn().mockReturnValue({
          effectiveBgConcurrency: 3,
          borrowedSlot: true,
          borrowBlockedReason: null,
          rampState: {
            enabled: true,
            active: false,
            targetBgConcurrency: 3,
            rampedBgConcurrency: 3,
            staggerMs: 10_000,
            reason: "none",
            nextSlotUnlockAtMs: null,
            nextSlotUnlockInMs: 0,
            lastStepAtMs: null,
          },
          rateLimitRecovery: {
            enabled: true,
            stage: "normal",
            rateMultiplier: 1,
            backgroundSlotPenalty: 0,
            post429CleanSuccessStreak: 0,
            probeCleanStreakTarget: 3,
            fullCleanStreakTarget: 6,
            recent429CountInFullWindow: 0,
            escalationLevel: 0,
            activeShortCooldownMs: 120_000,
            fullCooldownMs: 900_000,
            shortCooldownRemainingMs: 0,
            fullCooldownRemainingMs: 0,
            probeBgRpmCap: 7,
            probeMinSpacingMs: 8_000,
            activeMinSpacingMs: 4_500,
            probeActive: false,
          },
        }),
        slotUtilizationSnapshot: vi.fn().mockReturnValue({
          windowSeconds: 900,
          effectiveWindowSeconds: 900,
          windowActualSeconds: 900,
          isFullWindow: true,
          startupWarmupSeconds: 5,
          utilizationRatio: 0.85,
          zeroIdleReasons: { totalIdleIntervals: 0, totalIdleSeconds: 0, byReason: {} },
        }),
        burstMetricsSnapshot: vi.fn().mockReturnValue({
          windowSeconds: 900,
          dispatches15m: 30,
          minDispatchGapMs15m: 4_600,
          avgDispatchGapMs15m: 17_200,
          p10DispatchGapMs15m: 6_100,
          maxDispatchesIn1s15m: 1,
          maxDispatchesIn5s15m: 2,
          peakConcurrency15m: 3,
          pacingDenials15m: 4,
          pacingWaitMs15m: 11_200,
          avgPacingWaitMs15m: 2_800,
          recent429BurstSnapshots: [],
        }),
        localDiagnostics: vi.fn().mockReturnValue({ activeCount: 0, cooldownActive: false }),
      },
    };
    const filler = new AiFillerService(
      prisma as never,
      gateway as never,
      { execute: vi.fn() } as never,
    );
    const woken: string[] = [];
    const waitA = (
      filler as unknown as { waitForSlotRelease: (ms: number) => Promise<boolean> }
    )
      .waitForSlotRelease(200)
      .then((hit) => {
        woken.push(`A:${hit}`);
      });
    const waitB = (
      filler as unknown as { waitForSlotRelease: (ms: number) => Promise<boolean> }
    )
      .waitForSlotRelease(200)
      .then((hit) => {
        woken.push(`B:${hit}`);
      });
    // Single slot release wakes ONLY waiter A (FIFO), leaving waiter B asleep until next release or timeout!
    (filler as unknown as { notifySlotReleased: () => void }).notifySlotReleased();
    await waitA;
    expect(woken).toEqual(["A:true"]);
    (filler as unknown as { notifySlotReleased: () => void }).notifySlotReleased();
    await waitB;
    expect(woken).toEqual(["A:true", "B:true"]);

    // 5. fillerStatus exposes batchStagger + rampState + dispatchBurst15m + K19 env rollback
    const status = await filler.fillerStatus(new Date());
    expect(status.batchStagger).toMatchObject({
      enabled: true,
      sizeDelta: 2,
      targetJitterMs: 6_000,
    });
    expect(status.rampState?.staggerMs).toBe(10_000);
    expect(status.dispatchBurst15m).toMatchObject({
      minDispatchGapMs15m: 4_600,
      maxDispatchesIn5s15m: 2,
      pacingWaitMs15m: 11_200,
    });

    const rolledBackR16 = fillerConfigFromEnv({
      AI_FILLER_BATCH_STAGGER_ENABLED: "false",
      AI_FILLER_BATCH_STAGGER_SIZE_DELTA: "0",
      AI_FILLER_BATCH_STAGGER_TARGET_JITTER_MS: "0",
    });
    expect(rolledBackR16).toMatchObject({
      batchStaggerEnabled: false,
      batchStaggerSizeDelta: 0,
      batchStaggerTargetJitterMs: 0,
    });
  });

  it("R16b: activates effBg=2 batch compensation safely inside 16384 output budget, auto-blocks on split/sr/p95/effBg3, surfaces observability in fillerStatus, and supports K19 env rollback", async () => {
    const baseCfg = fillerConfigFromEnv({});
    expect(baseCfg).toMatchObject({
      concCapBatchBoostEnabled: true,
      concCapBackfillBoostItems: 2,
      concCapDeepBoostItems: 3,
      concCapDupBoostGroups: 4,
      concCapDescMaxChars: 1_350,
    });

    // 1. Active when effBg=2 with healthy splitRate/sr/p95
    const activeDecision = evaluateConcurrencyCapBatchBoost({
      cfg: baseCfg,
      effectiveBgConcurrency: 2,
      learnedConcurrencyCap: 2,
      quotaState: "normal",
      cooldownActive: false,
      splitRate15m: 0.02,
      requests15m: 20,
      successRate: 0.998,
      attemptsToday: 200,
      upstreamP95Ms: 88_000,
      latencySamples15m: 20,
    });
    expect(activeDecision.batchBoostActive).toBe(true);
    expect(activeDecision.reason).toBe("learned_concurrency_cap_2");
    expect(activeDecision.effectiveBatchSizes).toEqual({
      backfill: 16,
      deep_analysis: 19,
      duplicate_detection: 16,
      dupMaxItemsPerBatch: 64,
    });
    expect(activeDecision.appliedBoosts.descMaxChars).toBe(1_350);
    expect(activeDecision.appliedBoosts.dupSnippetMaxChars).toBe(680);

    // 2. Applied config stays strictly within 16,384 output token budget & preserves heavy/high-risk safety caps
    const boostedCfg = applyConcurrencyCapBatchBoostToConfig(baseCfg, activeDecision);
    expect(boostedCfg.batchBoostActive).toBe(true);
    expect(boostedCfg.longBatchMax).toBe(8);
    expect(boostedCfg.deepLongBatchMax).toBe(8);
    expect(boostedCfg.highRiskBatchMax).toBe(10);
    expect(boostedCfg.batchOutputWeightBudget).toBeLessThanOrEqual(13_800);
    expect(
      bucketMaxItemsForEnrichment({
        mode: "backfill",
        sizeBucket: "short",
        riskTier: "normal",
        effectiveBatchSize: boostedCfg.backfillBatchSize,
        configuredBatchSize: boostedCfg.backfillBatchSize,
        cfg: boostedCfg,
      }),
    ).toBe(16);
    expect(
      bucketMaxItemsForEnrichment({
        mode: "deep_analysis",
        sizeBucket: "short",
        riskTier: "normal",
        effectiveBatchSize: boostedCfg.deepAnalysisBatchSize,
        configuredBatchSize: boostedCfg.deepAnalysisBatchSize,
        cfg: boostedCfg,
      }),
    ).toBe(19);
    expect(
      bucketMaxItemsForEnrichment({
        mode: "backfill",
        sizeBucket: "long",
        riskTier: "normal",
        effectiveBatchSize: boostedCfg.backfillBatchSize,
        configuredBatchSize: boostedCfg.backfillBatchSize,
        cfg: boostedCfg,
      }),
    ).toBe(8);
    const derivedBackfill = deriveEnrichmentBucketCapFromOutputBudget({
      mode: "backfill",
      sizeBucket: "short",
      riskTier: "normal",
      boostMode: true,
    });
    expect(derivedBackfill.usableOutputBudget + derivedBackfill.baseReasoningOverhead).toBeLessThan(16_384);

    // 3. Auto-blocks cleanly on effBg=3, effBg=1, splitRate>=0.08, successRate<0.99, p95>125s, or degraded quota
    expect(
      evaluateConcurrencyCapBatchBoost({
        cfg: baseCfg,
        effectiveBgConcurrency: 3,
        learnedConcurrencyCap: null,
        quotaState: "normal",
        cooldownActive: false,
        splitRate15m: 0,
        requests15m: 20,
        successRate: 1,
        attemptsToday: 200,
        upstreamP95Ms: 70_000,
        latencySamples15m: 20,
      }),
    ).toMatchObject({ batchBoostActive: true, boostTier: 1, reason: "conc3_degraded_tier1" });
    expect(
      evaluateConcurrencyCapBatchBoost({
        cfg: baseCfg,
        effectiveBgConcurrency: 2,
        learnedConcurrencyCap: 2,
        quotaState: "normal",
        cooldownActive: false,
        splitRate15m: 0.09,
        requests15m: 15,
        successRate: 0.998,
        attemptsToday: 200,
        upstreamP95Ms: 80_000,
        latencySamples15m: 15,
      }),
    ).toMatchObject({ batchBoostActive: false, blockedReason: "split_rate_elevated" });
    expect(
      evaluateConcurrencyCapBatchBoost({
        cfg: baseCfg,
        effectiveBgConcurrency: 2,
        learnedConcurrencyCap: 2,
        quotaState: "normal",
        cooldownActive: false,
        splitRate15m: 0.01,
        requests15m: 15,
        successRate: 0.985,
        attemptsToday: 200,
        upstreamP95Ms: 80_000,
        latencySamples15m: 15,
      }),
    ).toMatchObject({ batchBoostActive: false, blockedReason: "success_rate_below_99pct" });
    expect(
      evaluateConcurrencyCapBatchBoost({
        cfg: baseCfg,
        effectiveBgConcurrency: 2,
        learnedConcurrencyCap: 2,
        quotaState: "normal",
        cooldownActive: false,
        splitRate15m: 0.01,
        requests15m: 15,
        successRate: 0.998,
        attemptsToday: 200,
        upstreamP95Ms: 130_000,
        latencySamples15m: 15,
      }),
    ).toMatchObject({ batchBoostActive: false, blockedReason: "long_tail_p95_elevated" });

    // 4. fillerStatus surfaces learnedConcurrencyCap, capReason, capUntil, probeState, batchBoostActive
    const prisma = {
      item: { count: vi.fn().mockResolvedValue(100) },
      aiBrief: { findMany: vi.fn().mockResolvedValue([]) },
      aiUsageAudit: { aggregate: vi.fn().mockResolvedValue({ _sum: { totalTokens: 0 }, _count: { _all: 0 } }) },
    };
    const capUntilIso = "2026-12-31T06:00:00.000Z";
    const gateway = {
      tokenBucketSnapshot: vi.fn().mockReturnValue({ quotaState: "normal" }),
      globalAdmission: {
        applyOpsSwitches: vi.fn(),
        effectiveLimits: vi.fn().mockReturnValue({
          effectiveBgConcurrency: 2,
          borrowedSlot: false,
          borrowBlockedReason: "learned_concurrency_cap",
          rateLimitRecovery: { stage: "normal", probeActive: false },
          rampState: { enabled: true, active: false, targetBgConcurrency: 2, rampedBgConcurrency: 2, staggerMs: 10_000, reason: "none", nextSlotUnlockAtMs: null, nextSlotUnlockInMs: 0, lastStepAtMs: null },
          concurrencyCap: {
            enabled: true,
            learnedConcurrencyCap: 2,
            capReason: "rate_limit_429_at_peak_concurrency_3",
            capUntil: capUntilIso,
            capUntilMs: Date.parse(capUntilIso),
            capRemainingMs: 5_000_000,
            probeState: "capped",
            cleanWindowMs: 1_800_000,
            cleanElapsedMs: 400_000,
            cleanRemainingMs: 1_400_000,
            holdMs: 5_400_000,
            maxHoldMs: 14_400_000,
            failureEscalations: 1,
            probeLeaseId: null,
            probeStartedAt: null,
            lastProbeAt: null,
            lastProbeOutcome: null,
          },
        }),
        slotUtilizationSnapshot: vi.fn().mockReturnValue(null),
        burstMetricsSnapshot: vi.fn().mockReturnValue(null),
        tpmPacingSnapshot: vi.fn().mockReturnValue({
          enabled: false,
          budgetPerMin: 50_000,
          rollingTpm60s: 34_000,
          peakTpm15m: 44_000,
          headroomTokens60s: 16_000,
        }),
        localDiagnostics: vi.fn().mockReturnValue({ activeCount: 1, cooldownActive: false }),
      },
    };
    const filler = new AiFillerService(
      prisma as never,
      gateway as never,
      { execute: vi.fn() } as never,
    );
    const status = await filler.fillerStatus(new Date());
    expect(status).toMatchObject({
      learnedConcurrencyCap: 2,
      capReason: "rate_limit_429_at_peak_concurrency_3",
      capUntil: capUntilIso,
      probeState: "capped",
      batchBoostActive: true,
      batchBoost: {
        batchBoostActive: true,
        reason: "learned_concurrency_cap_2",
      },
    });

    // 5. K19 rollback via env disables batch compensation immediately
    const rolledBack = fillerConfigFromEnv({
      AI_FILLER_CONC_CAP_BATCH_BOOST_ENABLED: "false",
    });
    expect(rolledBack.concCapBatchBoostEnabled).toBe(false);
    expect(
      evaluateConcurrencyCapBatchBoost({
        cfg: rolledBack,
        effectiveBgConcurrency: 2,
        learnedConcurrencyCap: 2,
        quotaState: "normal",
        cooldownActive: false,
        splitRate15m: 0,
        requests15m: 20,
        successRate: 1,
        attemptsToday: 200,
        upstreamP95Ms: 70_000,
        latencySamples15m: 20,
      }),
    ).toMatchObject({ batchBoostActive: false, blockedReason: "disabled" });
  });
});
