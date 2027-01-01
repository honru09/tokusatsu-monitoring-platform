import { ServiceUnavailableException } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AiFillerService,
  DEFAULT_FILLER_FAILURE_COOLDOWN_MS,
  DEFAULT_FILLER_POISON_RETRY_BATCH_MAX,
  DEFAULT_FILLER_POISON_RETRY_DESC_MAX_CHARS,
  DEFAULT_FILLER_POISON_TAIL_TIER1_COOLDOWN_MS,
  DEFAULT_FILLER_POISON_TAIL_TIER2_COOLDOWN_MS,
  FILLER_CLASSIFIER_TYPES,
  FILLER_FAILURE_CLASSIFIER_TYPES,
  POISON_TAIL_STATUS_SAMPLE_LIMIT,
  classifyPoisonTailItemState,
  computePoisonTailCooldown,
  deepRecheckClassificationWhere,
  fillerConfigFromEnv,
  fillerFailureCooldownExclusionWhere,
} from "./ai-filler.service.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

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
    detailsZh: null,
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
    sellingPointsZh: "含原盒与说明书，主体成色干净。",
    riskFlags: [],
    confidence: 0.9,
  };
}

type StoredClassification = {
  itemId: string;
  classifierType: string;
  createdAt: Date;
  result?: Record<string, unknown>;
};

/**
 * Evaluates Prisma's `fillerFailureCooldownExclusionWhere` shape against
 * an in-memory classification list, matching PostgreSQL JSONB semantics for
 * `result: { path: ["cooldownTier"], equals: 1 | 2 }`.
 */
function matchesClassificationFilter(
  cls: StoredClassification,
  filter: {
    classifierType?: string;
    createdAt?: { gte?: Date };
    result?: { path?: string[]; equals?: unknown };
  },
): boolean {
  if (filter.classifierType && cls.classifierType !== filter.classifierType) {
    return false;
  }
  if (
    filter.createdAt?.gte &&
    cls.createdAt.getTime() < filter.createdAt.gte.getTime()
  ) {
    return false;
  }
  if (filter.result?.path && filter.result.path.length > 0) {
    let cur: unknown = cls.result;
    for (const seg of filter.result.path) {
      if (!cur || typeof cur !== "object" || Array.isArray(cur)) {
        cur = undefined;
        break;
      }
      cur = (cur as Record<string, unknown>)[seg];
    }
    if (cur !== filter.result.equals) return false;
  }
  return true;
}

function isExcludedByWhere(
  itemId: string,
  classifications: readonly StoredClassification[],
  where: {
    NOT?: {
      classifications?: {
        some?: {
          classifierType?: string;
          createdAt?: { gte?: Date };
          result?: { path?: string[]; equals?: unknown };
        };
      };
    };
    AND?: Array<{
      NOT?: {
        classifications?: {
          some?: {
            classifierType?: string;
            createdAt?: { gte?: Date };
            result?: { path?: string[]; equals?: unknown };
          };
        };
      };
    }>;
  },
): boolean {
  const itemRows = classifications.filter((c) => c.itemId === itemId);
  const baseNot = where.NOT?.classifications?.some;
  if (baseNot && itemRows.some((c) => matchesClassificationFilter(c, baseNot))) {
    return true;
  }
  if (Array.isArray(where.AND)) {
    for (const clause of where.AND) {
      const some = clause.NOT?.classifications?.some;
      if (some && itemRows.some((c) => matchesClassificationFilter(c, some))) {
        return true;
      }
    }
  }
  return false;
}

describe("R57 poison-tail governance, retry load shedding & observability", () => {
  it("defaults ON with 6h->24h->7d ladder and leaf-first retry shedding; env rolls back and clamps safely", () => {
    const def = fillerConfigFromEnv({});
    expect(def.poisonTailEnabled).toBe(true);
    expect(def.failureCooldownMs).toBe(DEFAULT_FILLER_FAILURE_COOLDOWN_MS);
    expect(def.poisonTailTier1CooldownMs).toBe(
      DEFAULT_FILLER_POISON_TAIL_TIER1_COOLDOWN_MS,
    );
    expect(def.poisonTailTier2CooldownMs).toBe(
      DEFAULT_FILLER_POISON_TAIL_TIER2_COOLDOWN_MS,
    );
    expect(def.poisonRetryLoadShedEnabled).toBe(true);
    expect(def.poisonRetryBatchMax).toBe(DEFAULT_FILLER_POISON_RETRY_BATCH_MAX);
    expect(def.poisonRetryDescMaxChars).toBe(
      DEFAULT_FILLER_POISON_RETRY_DESC_MAX_CHARS,
    );

    const rolledBack = fillerConfigFromEnv({
      AI_FILLER_POISON_TAIL_ENABLED: "false",
      AI_FILLER_POISON_RETRY_LOAD_SHED_ENABLED: "false",
      AI_FILLER_POISON_TAIL_TIER1_COOLDOWN_MS: "1000", // clamped up to base 6h
      AI_FILLER_POISON_TAIL_TIER2_COOLDOWN_MS: "2000", // clamped up to tier1
      AI_FILLER_POISON_RETRY_BATCH_MAX: "99", // clamped to 4
      AI_FILLER_POISON_RETRY_DESC_MAX_CHARS: "50", // clamped to 150
    });
    expect(rolledBack.poisonTailEnabled).toBe(false);
    expect(rolledBack.poisonRetryLoadShedEnabled).toBe(false);
    expect(rolledBack.poisonTailTier1CooldownMs).toBe(
      DEFAULT_FILLER_FAILURE_COOLDOWN_MS,
    );
    expect(rolledBack.poisonTailTier2CooldownMs).toBe(
      DEFAULT_FILLER_FAILURE_COOLDOWN_MS,
    );
    expect(rolledBack.poisonRetryBatchMax).toBe(4);
    expect(rolledBack.poisonRetryDescMaxChars).toBe(150);
  });

  it("escalates cooldown 6h -> 24h (>=3) -> 7d (>=4) and falls back to flat 6h when disabled", () => {
    const now = new Date("2027-01-02T00:00:00.000Z");
    const cfgOn = fillerConfigFromEnv({});
    expect(computePoisonTailCooldown(1, now, cfgOn)).toEqual({
      failureCount: 1,
      cooldownTier: 0,
      cooldownMs: 6 * HOUR_MS,
      nextRetryAt: new Date(now.getTime() + 6 * HOUR_MS).toISOString(),
    });
    expect(computePoisonTailCooldown(2, now, cfgOn)).toMatchObject({
      cooldownTier: 0,
      cooldownMs: 6 * HOUR_MS,
    });
    expect(computePoisonTailCooldown(3, now, cfgOn)).toEqual({
      failureCount: 3,
      cooldownTier: 1,
      cooldownMs: 24 * HOUR_MS,
      nextRetryAt: new Date(now.getTime() + 24 * HOUR_MS).toISOString(),
    });
    expect(computePoisonTailCooldown(4, now, cfgOn)).toEqual({
      failureCount: 4,
      cooldownTier: 2,
      cooldownMs: 7 * DAY_MS,
      nextRetryAt: new Date(now.getTime() + 7 * DAY_MS).toISOString(),
    });
    expect(computePoisonTailCooldown(12, now, cfgOn)).toMatchObject({
      failureCount: 12,
      cooldownTier: 2,
      cooldownMs: 7 * DAY_MS,
    });

    const cfgOff = fillerConfigFromEnv({
      AI_FILLER_POISON_TAIL_ENABLED: "false",
    });
    expect(computePoisonTailCooldown(5, now, cfgOff)).toEqual({
      failureCount: 5,
      cooldownTier: 0,
      cooldownMs: 6 * HOUR_MS,
      nextRetryAt: new Date(now.getTime() + 6 * HOUR_MS).toISOString(),
    });
  });

  it("builds candidate query exclusion with tiered cutoffs when enabled and single 6h cutoff when disabled", () => {
    const now = new Date("2027-01-02T12:00:00.000Z");
    const cfgOn = fillerConfigFromEnv({});
    const whereOn = fillerFailureCooldownExclusionWhere(
      FILLER_FAILURE_CLASSIFIER_TYPES.backfill,
      now,
      cfgOn,
    );
    expect(whereOn.NOT).toEqual({
      classifications: {
        some: {
          classifierType: FILLER_FAILURE_CLASSIFIER_TYPES.backfill,
          createdAt: { gte: new Date(now.getTime() - 6 * HOUR_MS) },
        },
      },
    });
    expect(whereOn.AND).toHaveLength(2);
    expect(whereOn.AND?.[0]).toEqual({
      NOT: {
        classifications: {
          some: {
            classifierType: FILLER_FAILURE_CLASSIFIER_TYPES.backfill,
            createdAt: { gte: new Date(now.getTime() - 24 * HOUR_MS) },
            result: { path: ["cooldownTier"], equals: 1 },
          },
        },
      },
    });
    expect(whereOn.AND?.[1]).toEqual({
      NOT: {
        classifications: {
          some: {
            classifierType: FILLER_FAILURE_CLASSIFIER_TYPES.backfill,
            createdAt: { gte: new Date(now.getTime() - 7 * DAY_MS) },
            result: { path: ["cooldownTier"], equals: 2 },
          },
        },
      },
    });

    // Deep recheck preserves both stale-deep AND clauses and appends tiered cooldown exclusions
    const recheckWhere = deepRecheckClassificationWhere(
      new Date(now.getTime() - 7 * DAY_MS),
      FILLER_FAILURE_CLASSIFIER_TYPES.deep_analysis,
      new Date(now.getTime() - 6 * HOUR_MS),
      { now, cfg: cfgOn },
    ) as { AND: unknown[] };
    expect(recheckWhere.AND).toHaveLength(4);

    // Env rollback omits tiered AND clauses completely
    const cfgOff = fillerConfigFromEnv({
      AI_FILLER_POISON_TAIL_ENABLED: "false",
    });
    const whereOff = fillerFailureCooldownExclusionWhere(
      FILLER_FAILURE_CLASSIFIER_TYPES.backfill,
      now,
      cfgOff,
    );
    expect(whereOff.AND).toBeUndefined();
    expect(whereOff.NOT).toBeDefined();
  });

  it("enforces stepped cooldown 6h -> 24h -> 7d at candidate query layer and rolls back immediately via env", async () => {
    const store = [makePublicItem({ id: "poison-1" })];
    const classifications: StoredClassification[] = [];
    const prisma = {
      item: {
        count: vi.fn().mockResolvedValue(0),
        findMany: vi.fn(
          async (args?: {
            select?: Record<string, unknown>;
            where?: {
              classifications?: { none?: { classifierType?: string } };
              NOT?: Record<string, unknown>;
              AND?: Array<Record<string, unknown>>;
            };
          }) => {
            if (
              args?.select?.priceCurrent &&
              !("source" in (args.select ?? {}))
            ) {
              return [{ priceCurrent: 3500 }];
            }
            const doneType = args?.where?.classifications?.none?.classifierType;
            if (!doneType) return [];
            return store.filter((item) => {
              if (
                classifications.some(
                  (c) => c.itemId === item.id && c.classifierType === doneType,
                )
              ) {
                return false;
              }
              return !isExcludedByWhere(
                item.id,
                classifications,
                (args?.where ?? {}) as never,
              );
            });
          },
        ),
        update: vi.fn().mockResolvedValue({}),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      itemClassification: {
        count: vi.fn(
          async ({
            where,
          }: {
            where: { itemId: string; classifierType: string };
          }) =>
            classifications.filter(
              (c) =>
                c.itemId === where.itemId &&
                c.classifierType === where.classifierType,
            ).length,
        ),
        groupBy: vi.fn(
          async ({
            where,
          }: {
            where: { itemId: { in: string[] }; classifierType: string };
          }) => {
            const counts = new Map<string, number>();
            for (const c of classifications) {
              if (
                c.classifierType === where.classifierType &&
                where.itemId.in.includes(c.itemId)
              ) {
                counts.set(c.itemId, (counts.get(c.itemId) ?? 0) + 1);
              }
            }
            return [...counts.entries()].map(([itemId, n]) => ({
              itemId,
              _count: { _all: n },
            }));
          },
        ),
        create: vi.fn(
          async ({
            data,
          }: {
            data: {
              itemId: string;
              classifierType: string;
              createdAt?: Date;
              result?: Record<string, unknown>;
            };
          }) => {
            classifications.push({
              itemId: data.itemId,
              classifierType: data.classifierType,
              createdAt: data.createdAt ?? new Date(),
              result: data.result,
            });
            return { id: `cls-${classifications.length}` };
          },
        ),
      },
      aiBrief: { count: vi.fn().mockResolvedValue(0) },
      aiRun: { groupBy: vi.fn().mockResolvedValue([]) },
      $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
    };
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
    };
    const invalidJsonErr = () =>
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
      });
    const productAi = {
      execute: vi.fn().mockRejectedValue(invalidJsonErr()),
    };
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    const t0 = new Date("2027-01-02T00:00:00.000Z");

    // Failure #1 -> tier 0 (6h)
    const r1 = await service.runFillerCycle({ kind: "backfill", now: t0 });
    expect(r1).toMatchObject({ failed: 1, requests: 1 });
    expect(classifications[0]?.result).toMatchObject({
      failureCount: 1,
      cooldownTier: 0,
      cooldownMs: 6 * HOUR_MS,
    });

    // T0 + 2h -> still in 6h cooldown
    expect(
      await service.runFillerCycle({
        kind: "backfill",
        now: new Date(t0.getTime() + 2 * HOUR_MS),
      }),
    ).toMatchObject({ requests: 0 });

    // Failure #2 at T0 + 7h -> still tier 0 (6h)
    const t2 = new Date(t0.getTime() + 7 * HOUR_MS);
    expect(
      await service.runFillerCycle({ kind: "backfill", now: t2 }),
    ).toMatchObject({ failed: 1, requests: 1 });
    expect(classifications[1]?.result).toMatchObject({
      failureCount: 2,
      cooldownTier: 0,
      cooldownMs: 6 * HOUR_MS,
    });

    // Failure #3 at T2 + 7h -> escalates to tier 1 (24h)!
    const t3 = new Date(t2.getTime() + 7 * HOUR_MS);
    expect(
      await service.runFillerCycle({ kind: "backfill", now: t3 }),
    ).toMatchObject({ failed: 1, requests: 1 });
    expect(classifications[2]?.result).toMatchObject({
      failureCount: 3,
      cooldownTier: 1,
      cooldownMs: 24 * HOUR_MS,
    });

    // T3 + 7h (PAST legacy 6h, INSIDE tier1 24h) -> MUST be excluded at query layer!
    expect(
      await service.runFillerCycle({
        kind: "backfill",
        now: new Date(t3.getTime() + 7 * HOUR_MS),
      }),
    ).toMatchObject({ requests: 0 });

    // Failure #4 at T3 + 25h -> escalates to tier 2 (7d park)!
    const t4 = new Date(t3.getTime() + 25 * HOUR_MS);
    expect(
      await service.runFillerCycle({ kind: "backfill", now: t4 }),
    ).toMatchObject({ failed: 1, requests: 1 });
    expect(classifications[3]?.result).toMatchObject({
      failureCount: 4,
      cooldownTier: 2,
      cooldownMs: 7 * DAY_MS,
    });

    // T4 + 3d (PAST 6h and 24h, INSIDE 7d park) -> MUST be excluded!
    expect(
      await service.runFillerCycle({
        kind: "backfill",
        now: new Date(t4.getTime() + 3 * DAY_MS),
      }),
    ).toMatchObject({ requests: 0 });

    // Env rollback at T4 + 8h (past 6h, inside 7d) -> IMMEDIATELY eligible again!
    vi.stubEnv("AI_FILLER_POISON_TAIL_ENABLED", "false");
    const rRollback = await service.runFillerCycle({
      kind: "backfill",
      now: new Date(t4.getTime() + 8 * HOUR_MS),
    });
    expect(rRollback).toMatchObject({ failed: 1, requests: 1 });
    expect(classifications[4]?.result).toMatchObject({
      cooldownTier: 0,
      cooldownMs: 6 * HOUR_MS,
    });
  });

  it("sheds retry load (leaf-first batchMax=1 + shorter desc cap) for previously-failed items without contaminating clean batches, and supports env rollback", async () => {
    const longDesc = "仮面ライダー変身ベルト詳細説明。".repeat(80); // ~1280 chars
    const items = [
      makePublicItem({ id: "clean-1", descriptionRaw: longDesc }),
      makePublicItem({ id: "clean-2", descriptionRaw: longDesc }),
      makePublicItem({ id: "flaky-1", descriptionRaw: longDesc }),
      makePublicItem({ id: "flaky-2", descriptionRaw: longDesc }),
    ];

    const sentBatches: Array<{
      ids: string[];
      descLens: Record<string, number>;
    }> = [];

    const makeService = () => {
      const prisma = {
        item: {
          count: vi.fn().mockResolvedValue(0),
          findMany: vi.fn(async (args?: { select?: Record<string, unknown> }) => {
            if (
              args?.select?.priceCurrent &&
              !("source" in (args.select ?? {}))
            ) {
              return [{ priceCurrent: 3500 }];
            }
            return items;
          }),
          update: vi.fn().mockResolvedValue({}),
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
        itemClassification: {
          count: vi.fn().mockResolvedValue(2),
          groupBy: vi.fn().mockResolvedValue([
            { itemId: "flaky-1", _count: { _all: 2 } },
            { itemId: "flaky-2", _count: { _all: 1 } },
          ]),
          create: vi.fn().mockResolvedValue({ id: "cls-1" }),
        },
        aiBrief: { count: vi.fn().mockResolvedValue(0) },
        aiRun: { groupBy: vi.fn().mockResolvedValue([]) },
        $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
      };
      const gateway = {
        resourceStatus: vi.fn().mockResolvedValue({
          configured: true,
          available: true,
          quotaState: "normal",
        }),
      };
      const productAi = {
        execute: vi.fn(
          async (
            _op: string,
            input: {
              messages: Array<{ content: string }>;
              responseSchema: {
                validate: (v: unknown) => { success: boolean; value?: unknown };
              };
            },
          ) => {
            const parsed = JSON.parse(input.messages[1]!.content) as {
              items: Array<{ itemId: string; descriptionRaw?: string }>;
            };
            const ids = parsed.items.map((x) => x.itemId);
            const descLens: Record<string, number> = {};
            for (const entry of parsed.items) {
              descLens[entry.itemId] = entry.descriptionRaw?.length ?? 0;
            }
            sentBatches.push({ ids, descLens });
            if (ids.includes("flaky-1")) {
              throw new ServiceUnavailableException({
                code: "AI_GATEWAY_UNAVAILABLE",
                attempts: [
                  {
                    provider: "megaseek",
                    model: "deepseek-v4.1-flash",
                    attempt: 1,
                    code: "INVALID_JSON",
                  },
                ],
              });
            }
            const validated = input.responseSchema.validate({
              items: ids.map((id) => makeEnrichment(id)),
            });
            return { model: "deepseek-v4.1-flash", data: validated.value };
          },
        ),
      };
      return new AiFillerService(
        prisma as never,
        gateway as never,
        productAi as never,
      );
    };

    // Default ON: clean items pack together with normal desc; flaky items run leaf-first (size 1) with desc <= 400 and 0 splits!
    vi.stubEnv("AI_FILLER_BATCH_CONCURRENCY", "1");
    vi.stubEnv("AI_FILLER_MAX_BATCHES_PER_CYCLE", "6");
    const serviceOn = makeService();
    const resOn = await serviceOn.runFillerCycle({
      kind: "backfill",
      now: new Date("2027-01-02T00:00:00.000Z"),
    });
    expect(resOn).toMatchObject({
      processed: 3, // clean-1, clean-2, flaky-2 succeeded
      failed: 1, // flaky-1 failed as 1-item leaf
      splits: 0, // ZERO split-batch tree!
      requests: 3, // 1 clean batch (2 items) + 2 leaf-first batches (1 item each)
    });
    const cleanBatch = sentBatches.find((b) => b.ids.includes("clean-1"));
    expect(cleanBatch?.ids).toEqual(["clean-1", "clean-2"]);
    expect(cleanBatch!.descLens["clean-1"]!).toBeGreaterThan(400);

    const flaky1Batch = sentBatches.find((b) => b.ids.includes("flaky-1"));
    const flaky2Batch = sentBatches.find((b) => b.ids.includes("flaky-2"));
    expect(flaky1Batch?.ids).toEqual(["flaky-1"]);
    expect(flaky2Batch?.ids).toEqual(["flaky-2"]);
    expect(flaky1Batch!.descLens["flaky-1"]!).toBeLessThanOrEqual(400);
    expect(flaky2Batch!.descLens["flaky-2"]!).toBeLessThanOrEqual(400);

    // Env rollback OFF: flaky items are packed normally with full desc and trigger splits on INVALID_JSON
    sentBatches.length = 0;
    vi.stubEnv("AI_FILLER_POISON_RETRY_LOAD_SHED_ENABLED", "false");
    const serviceOff = makeService();
    const resOff = await serviceOff.runFillerCycle({
      kind: "backfill",
      now: new Date("2027-01-02T00:00:00.000Z"),
    });
    expect(sentBatches[0]?.ids).toHaveLength(4);
    expect(sentBatches[0]!.descLens["flaky-1"]!).toBeGreaterThan(400);
    expect(resOff.splits).toBeGreaterThan(0);
  });

  it("reports poisonTail observability in fillerStatus() with bounded tail sampling and zero extra scans on empty or large backlogs", async () => {
    const now = new Date("2027-01-02T12:00:00.000Z");

    // 1. Tail mode (3 backfill remaining, 2 deep remaining -> both <= sampleCap 200)
    const prismaTail = {
      item: {
        count: vi
          .fn()
          .mockResolvedValueOnce(100) // publicTotal
          .mockResolvedValueOnce(3) // backfillRemaining
          .mockResolvedValueOnce(98) // deepAnalysisDone -> deepRemaining=2
          .mockResolvedValueOnce(100), // duplicateDone
        findMany: vi
          .fn()
          .mockResolvedValueOnce([
            { id: "bf-actionable" },
            { id: "bf-cooling-t1" },
            { id: "bf-parked-t2" },
          ])
          .mockResolvedValueOnce([
            { id: "dp-cooling-t0" },
            { id: "dp-parked-t2" },
          ]),
      },
      itemClassification: {
        findMany: vi.fn().mockResolvedValue([
          // bf-cooling-t1: failed 10h ago at tier 1 (24h) -> cooling (not parked)
          {
            itemId: "bf-cooling-t1",
            classifierType: FILLER_FAILURE_CLASSIFIER_TYPES.backfill,
            createdAt: new Date(now.getTime() - 10 * HOUR_MS),
            result: { cooldownTier: 1 },
          },
          // bf-parked-t2: failed 2d ago at tier 2 (7d) -> parked (subset of cooling)
          {
            itemId: "bf-parked-t2",
            classifierType: FILLER_FAILURE_CLASSIFIER_TYPES.backfill,
            createdAt: new Date(now.getTime() - 2 * DAY_MS),
            result: { cooldownTier: 2 },
          },
          // dp-cooling-t0: failed 2h ago at tier 0 (6h) -> cooling (not parked)
          {
            itemId: "dp-cooling-t0",
            classifierType: FILLER_FAILURE_CLASSIFIER_TYPES.deep_analysis,
            createdAt: new Date(now.getTime() - 2 * HOUR_MS),
            result: { cooldownTier: 0 },
          },
          // dp-parked-t2: failed 4d ago at tier 2 (7d) -> parked
          {
            itemId: "dp-parked-t2",
            classifierType: FILLER_FAILURE_CLASSIFIER_TYPES.deep_analysis,
            createdAt: new Date(now.getTime() - 4 * DAY_MS),
            result: { cooldownTier: 2 },
          },
        ]),
      },
      aiBrief: { count: vi.fn().mockResolvedValue(0) },
      aiRun: { groupBy: vi.fn().mockResolvedValue([]) },
    };
    const serviceTail = new AiFillerService(
      prismaTail as never,
      {} as never,
      {} as never,
    );
    const statusTail = await serviceTail.fillerStatus(now);
    expect(statusTail.poisonTail).toMatchObject({
      enabled: true,
      retryLoadShedEnabled: true,
      backfillRemaining: 3,
      deepRemaining: 2,
      coolingCount: 4, // 2 bf + 2 deep
      parkedCount: 2, // 1 bf + 1 deep
      backfillCoolingCount: 2,
      backfillParkedCount: 1,
      backfillActionableCount: 1,
      deepCoolingCount: 2,
      deepParkedCount: 1,
      deepActionableCount: 0,
      sampleCap: POISON_TAIL_STATUS_SAMPLE_LIMIT,
      sampled: true,
    });

    // Verify classifyPoisonTailItemState flips parked -> actionable immediately when disabled
    const cfgOff = fillerConfigFromEnv({
      AI_FILLER_POISON_TAIL_ENABLED: "false",
    });
    expect(
      classifyPoisonTailItemState(
        [
          {
            createdAt: new Date(now.getTime() - 2 * DAY_MS),
            result: { cooldownTier: 2 },
          },
        ],
        now,
        cfgOff,
      ),
    ).toBe("actionable");

    // 2. Large backlog mode (> sampleCap 200): ZERO extra findMany scans!
    const prismaBacklog = {
      item: {
        count: vi
          .fn()
          .mockResolvedValueOnce(1000)
          .mockResolvedValueOnce(500) // backfillRemaining > 200
          .mockResolvedValueOnce(500) // deepRemaining = 500 > 200
          .mockResolvedValueOnce(1000),
        findMany: vi.fn(),
      },
      itemClassification: {
        findMany: vi.fn(),
      },
      aiBrief: { count: vi.fn().mockResolvedValue(0) },
      aiRun: { groupBy: vi.fn().mockResolvedValue([]) },
    };
    const serviceBacklog = new AiFillerService(
      prismaBacklog as never,
      {} as never,
      {} as never,
    );
    const statusBacklog = await serviceBacklog.fillerStatus(now);
    expect(statusBacklog.poisonTail).toMatchObject({
      backfillRemaining: 500,
      deepRemaining: 500,
      coolingCount: null,
      parkedCount: null,
      backfillActionableCount: null,
      deepActionableCount: null,
      sampled: false,
    });
    expect(prismaBacklog.item.findMany).not.toHaveBeenCalled();
    expect(prismaBacklog.itemClassification.findMany).not.toHaveBeenCalled();

    // 3. Empty mode (0 remaining): ZERO extra findMany scans, exact 0s!
    const prismaEmpty = {
      item: {
        count: vi
          .fn()
          .mockResolvedValueOnce(1000)
          .mockResolvedValueOnce(0) // backfillRemaining = 0
          .mockResolvedValueOnce(1000) // deepRemaining = 0
          .mockResolvedValueOnce(1000),
        findMany: vi.fn(),
      },
      itemClassification: {
        findMany: vi.fn(),
      },
      aiBrief: { count: vi.fn().mockResolvedValue(0) },
      aiRun: { groupBy: vi.fn().mockResolvedValue([]) },
    };
    const serviceEmpty = new AiFillerService(
      prismaEmpty as never,
      {} as never,
      {} as never,
    );
    const statusEmpty = await serviceEmpty.fillerStatus(now);
    expect(statusEmpty.poisonTail).toMatchObject({
      backfillRemaining: 0,
      deepRemaining: 0,
      coolingCount: 0,
      parkedCount: 0,
      backfillActionableCount: 0,
      deepActionableCount: 0,
      sampled: true,
    });
    expect(prismaEmpty.item.findMany).not.toHaveBeenCalled();
    expect(prismaEmpty.itemClassification.findMany).not.toHaveBeenCalled();
  });

  it("handles legacy pre-R57 poison items (>=4 old markers without cooldownTier) in deep_analysis with leaf-first load shed and immediate 7d park", async () => {
    const now = new Date("2027-01-02T12:00:00.000Z");
    const longDesc = "真骨彫製法 仮面ライダー 詳細説明。".repeat(80);
    const store = [makePublicItem({ id: "legacy-deep-1", descriptionRaw: longDesc })];
    // 5 pre-R57 failure rows with NO cooldownTier metadata, latest 8h ago (>6h)
    const classifications: StoredClassification[] = Array.from(
      { length: 5 },
      (_, i) => ({
        itemId: "legacy-deep-1",
        classifierType: FILLER_FAILURE_CLASSIFIER_TYPES.deep_analysis,
        createdAt: new Date(now.getTime() - (8 + i * 6) * HOUR_MS),
        result: {
          failedAt: new Date(now.getTime() - (8 + i * 6) * HOUR_MS).toISOString(),
          reason: "INVALID_JSON",
        },
      }),
    );

    const sentDescLens: number[] = [];
    const prisma = {
      item: {
        count: vi.fn().mockResolvedValue(0),
        findMany: vi.fn(
          async (args?: {
            select?: Record<string, unknown>;
            where?: Record<string, unknown>;
          }) => {
            if (
              args?.select?.priceCurrent &&
              !("source" in (args.select ?? {}))
            ) {
              return [{ priceCurrent: 5000 }];
            }
            const doneType = (
              args?.where?.classifications as
                | { none?: { classifierType?: string } }
                | undefined
            )?.none?.classifierType;
            if (!doneType) return [];
            return store.filter(
              (item) =>
                !isExcludedByWhere(
                  item.id,
                  classifications,
                  (args?.where ?? {}) as never,
                ),
            );
          },
        ),
        update: vi.fn().mockResolvedValue({}),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      itemClassification: {
        count: vi.fn(
          async ({
            where,
          }: {
            where: { itemId: string; classifierType: string };
          }) =>
            classifications.filter(
              (c) =>
                c.itemId === where.itemId &&
                c.classifierType === where.classifierType,
            ).length,
        ),
        groupBy: vi.fn(async () => [
          { itemId: "legacy-deep-1", _count: { _all: 5 } },
        ]),
        create: vi.fn(
          async ({
            data,
          }: {
            data: {
              itemId: string;
              classifierType: string;
              createdAt?: Date;
              result?: Record<string, unknown>;
            };
          }) => {
            classifications.push({
              itemId: data.itemId,
              classifierType: data.classifierType,
              createdAt: data.createdAt ?? now,
              result: data.result,
            });
            return { id: `cls-${classifications.length}` };
          },
        ),
      },
      aiBrief: { count: vi.fn().mockResolvedValue(0) },
      aiRun: { groupBy: vi.fn().mockResolvedValue([]) },
      $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
    };
    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState: "normal",
      }),
    };
    const productAi = {
      execute: vi.fn(
        async (_op: string, input: { messages: Array<{ content: string }> }) => {
          const parsed = JSON.parse(input.messages[1]!.content) as {
            items: Array<{ itemId: string; descriptionRaw?: string }>;
          };
          expect(parsed.items).toHaveLength(1);
          sentDescLens.push(parsed.items[0]!.descriptionRaw?.length ?? 0);
          throw new ServiceUnavailableException({
            code: "AI_GATEWAY_UNAVAILABLE",
            attempts: [
              {
                provider: "megaseek",
                model: "deepseek-v4.1-flash",
                attempt: 1,
                code: "INVALID_JSON",
              },
            ],
          });
        },
      ),
    };
    const service = new AiFillerService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    // First post-deploy retry: leaf-first short desc (<=400), 0 splits, jumps directly to tier 2 (7d park)!
    const r1 = await service.runFillerCycle({ kind: "deep_analysis", now });
    expect(r1).toMatchObject({ failed: 1, splits: 0, requests: 1 });
    expect(sentDescLens[0]).toBeLessThanOrEqual(400);
    expect(classifications[5]?.result).toMatchObject({
      failureCount: 6,
      cooldownTier: 2,
      cooldownMs: 7 * DAY_MS,
    });

    // Next cycle 2 days later -> excluded by 7d park!
    const r2 = await service.runFillerCycle({
      kind: "deep_analysis",
      now: new Date(now.getTime() + 2 * DAY_MS),
    });
    expect(r2).toMatchObject({ requests: 0 });
  });
});
