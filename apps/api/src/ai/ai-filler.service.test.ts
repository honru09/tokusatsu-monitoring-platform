import { ServiceUnavailableException } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AiFillerService,
  FILLER_CLASSIFIER_TYPES,
  buildSimilarTitleGroups,
  buildWeightedRotationRing,
  fillerConfigFromEnv,
  mergeDeepAnalysisDetailsZh,
  summarizePrices,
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
          period: "weekly_report:kamen_rider",
          result: expect.objectContaining({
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
    // Exact weighted fair share over 9 cycles: backfill=4, deep_analysis=2, duplicate_detection=2, market_content=1
    expect(counts).toEqual({
      backfill: 4,
      deep_analysis: 2,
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
      if (selectKeys.length === 1 && selectKeys[0] === "priceCurrent") {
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

  it("exposes scaled Sprint R2 batch/budget/maxBatches defaults and supports env rollback", () => {
    const defaults = fillerConfigFromEnv({});
    expect(defaults).toMatchObject({
      enabled: true,
      backfillBatchSize: 36,
      deepAnalysisBatchSize: 40,
      duplicateGroupBatchSize: 30,
      marketSegmentsPerCycle: 4,
      batchCharBudget: 130_000,
      maxBatchesPerCycle: 2,
      rotationWeights: {
        backfill: 4,
        deep_analysis: 2,
        duplicate_detection: 2,
        market_content: 1,
      },
    });

    const rolledBack = fillerConfigFromEnv({
      AI_FILLER_BACKFILL_BATCH_SIZE: "24",
      AI_FILLER_DEEP_ANALYSIS_BATCH_SIZE: "28",
      AI_FILLER_DUPLICATE_GROUP_BATCH_SIZE: "20",
      AI_FILLER_MARKET_SEGMENTS_PER_CYCLE: "2",
      AI_FILLER_BATCH_CHAR_BUDGET: "90000",
      AI_FILLER_MAX_BATCHES_PER_CYCLE: "1",
    });
    expect(rolledBack).toMatchObject({
      backfillBatchSize: 24,
      deepAnalysisBatchSize: 28,
      duplicateGroupBatchSize: 20,
      marketSegmentsPerCycle: 2,
      batchCharBudget: 90_000,
      maxBatchesPerCycle: 1,
    });
  });
});
