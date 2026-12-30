import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CategoryIp,
  ConditionGrade,
  ItemStatus,
  ListingType,
  Manufacturer,
  PrismaClient,
  SourceChannel,
  ToyType,
} from "@tokusatsu/db";
import { AiGatewayService } from "./ai-gateway.service.js";
import { ProductAiService } from "./product-ai.service.js";
import { AiFillerService } from "./ai-filler.service.js";
import type { AdmissionRedisClient } from "./ai-global-admission.js";
import { DecisionCardService } from "../collaboration/decision-card.service.js";
import { ContentPublishingService } from "../market-intel/content-publishing.service.js";

const dbUrl = process.env.R6_INTEGRATION_DATABASE_URL?.trim();
const describeDb = dbUrl ? describe : describe.skip;

/**
 * Deterministic Redis Lua simulator matching K05 GlobalAiAdmissionController
 * semantics (used when host has no redis-server binary; real PostgreSQL 16
 * backs all Prisma / CHECK / UNIQUE / advisory-lock assertions below).
 */
class InMemoryRedisLuaAdapter implements AdmissionRedisClient {
  serverNowMs = Date.now();
  failing = false;
  private dispatches: Array<{ member: string; score: number }> = [];
  private bgDispatches: Array<{ member: string; score: number }> = [];
  private active = new Map<string, number>();
  private activeBg = new Map<string, number>();
  private cooldownUntilMs = 0;
  private generation = 0;
  private lastDispatchMs = 0;

  async eval(
    script: string,
    _numKeys: number,
    ...args: Array<string | number>
  ): Promise<unknown> {
    if (this.failing) throw new Error("ECONNREFUSED redis unavailable");
    const nowMs = this.serverNowMs;
    if (script.includes("ZREMRANGEBYSCORE")) {
      const priority = String(args[7]);
      const leaseId = String(args[8]);
      const windowMs = Number(args[9]);
      const hardRpm = Number(args[10]);
      const totalRpm = Number(args[11]);
      const bgRpm = Number(args[12]);
      const maxConc = Number(args[13]);
      const bgMaxConc = Number(args[14]);
      const leaseMs = Number(args[15]);
      const minSpacingMs = Number(args[16]);
      const quotaState = String(args[17]);

      const cutoff = nowMs - windowMs;
      this.dispatches = this.dispatches.filter((e) => e.score > cutoff);
      this.bgDispatches = this.bgDispatches.filter((e) => e.score > cutoff);
      for (const [k, exp] of this.active.entries()) {
        if (exp <= nowMs) this.active.delete(k);
      }
      for (const [k, exp] of this.activeBg.entries()) {
        if (exp <= nowMs) this.activeBg.delete(k);
      }
      if (priority === "background" && quotaState === "stopped") {
        return [0, "quota_stopped", windowMs, nowMs];
      }
      if (this.cooldownUntilMs > nowMs) {
        return [0, "cooldown", Math.max(1, this.cooldownUntilMs - nowMs), nowMs];
      }
      if (this.active.size >= maxConc) {
        return [0, "concurrency_full", 50, nowMs];
      }
      if (priority === "background" && this.activeBg.size >= bgMaxConc) {
        return [0, "background_concurrency_full", 50, nowMs];
      }
      if (this.dispatches.length >= hardRpm) {
        return [0, "rpm_hard_cap", 1000, nowMs];
      }
      if (priority !== "realtime" && this.dispatches.length >= totalRpm) {
        return [0, "rpm_total_cap", 1000, nowMs];
      }
      if (priority === "background" && this.bgDispatches.length >= bgRpm) {
        return [0, "rpm_background_cap", 1000, nowMs];
      }
      if (
        minSpacingMs > 0 &&
        priority !== "realtime" &&
        this.lastDispatchMs > 0 &&
        nowMs - this.lastDispatchMs < minSpacingMs
      ) {
        return [0, "pacing_spacing", minSpacingMs - (nowMs - this.lastDispatchMs), nowMs];
      }

      this.generation += 1;
      const expiresAt = nowMs + leaseMs;
      this.dispatches.push({ member: leaseId, score: nowMs });
      this.active.set(leaseId, expiresAt);
      if (priority === "background") {
        this.bgDispatches.push({ member: leaseId, score: nowMs });
        this.activeBg.set(leaseId, expiresAt);
      }
      this.lastDispatchMs = nowMs;
      return [1, this.generation, expiresAt, nowMs];
    }
    if (script.includes("ZREM")) {
      const leaseId = String(args[2]);
      const existed = this.active.delete(leaseId) ? 1 : 0;
      this.activeBg.delete(leaseId);
      return existed;
    }
    if (script.includes("ZSCORE")) {
      const leaseId = String(args[2]);
      const leaseMs = Number(args[3]);
      if (!this.active.has(leaseId)) return 0;
      this.active.set(leaseId, nowMs + leaseMs);
      if (this.activeBg.has(leaseId)) this.activeBg.set(leaseId, nowMs + leaseMs);
      return 1;
    }
    const untilMs = Number(args[1]);
    if (untilMs > this.cooldownUntilMs) {
      this.cooldownUntilMs = untilMs;
      return 1;
    }
    return 0;
  }
}

describeDb("R6 Real PostgreSQL 16 + Redis-Lua Integration", () => {
  let prisma: PrismaClient;
  let sourceId: string;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: dbUrl! } } });
    await prisma.$connect();
    const src = await prisma.source.upsert({
      where: { key: "r6_integration_mercari" },
      update: { enabled: true },
      create: {
        key: "r6_integration_mercari",
        displayName: "Mercari (R6 Test)",
        channel: SourceChannel.online,
        enabled: true,
        comparisonOnly: false,
      },
    });
    sourceId = src.id;
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.stubEnv("MEGASEEK_API_KEY", "ms-test-key-1234567890abcdef");
    vi.stubEnv("MEGASEEK_API_URL", "https://api.megaseek.dev/v1");
    vi.stubEnv("ZHIPU_API_KEY", "0123456789abcdef0123456789abcdef.ExpiredZhipuKey");
    vi.stubEnv("ZHIPU_API_URL", "https://open.bigmodel.cn/api/paas/v4");
    vi.stubEnv("ZHIPU_FREE_RESOURCE_EXPIRES_AT", "2026-11-09T00:00:00Z");
    vi.stubEnv("AI_PROVIDER_ORDER", "megaseek,zhipu");
    vi.stubEnv("AI_EXTENDED_SCOPES_ENABLED", "true");
    vi.stubEnv("AI_GLOBAL_ADMISSION_REDIS_REQUIRED", "false");
    vi.stubEnv("AI_FILLER_MARKET_SEGMENTS_PER_CYCLE", "16");

    await prisma.recommendationTelemetryEvent.deleteMany({});
    await prisma.aiBrief.deleteMany({});
    await prisma.aiRun.deleteMany({});
    await prisma.aiCache.deleteMany({});
    await prisma.aiModelState.deleteMany({});
    await prisma.aiProviderState.deleteMany({});
    await prisma.itemClassification.deleteMany({});
    await prisma.item.deleteMany({ where: { sourceId } });
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.recommendationTelemetryEvent.deleteMany({});
      await prisma.aiBrief.deleteMany({});
      await prisma.aiRun.deleteMany({});
      await prisma.aiCache.deleteMany({});
      await prisma.itemClassification.deleteMany({});
      await prisma.item.deleteMany({ where: { sourceId } });
      await prisma.source.deleteMany({ where: { id: sourceId } });
      await prisma.$disconnect();
    }
    vi.unstubAllEnvs();
  });

  async function seedMarketSegmentItems() {
    const defs: Array<{
      slug: string;
      ip: CategoryIp;
      toy: ToyType;
      price: number;
      title: string;
      titleZh?: string | null;
    }> = [
      // Each of the 8 MARKET_CONTENT_SEGMENTS needs >= 3 public active items
      { slug: "kr-belt-1", ip: CategoryIp.kamen_rider, toy: ToyType.dx_belt, price: 38_000, title: "CSM ファイズドライバー ver.2 完品" },
      { slug: "kr-belt-2", ip: CategoryIp.kamen_rider, toy: ToyType.dx_belt, price: 40_000, title: "CSM ファイズドライバー ver.2 美中古" },
      { slug: "kr-belt-3", ip: CategoryIp.kamen_rider, toy: ToyType.dx_belt, price: 42_000, title: "CSM ファイズドライバー ver.2 未開封" },
      { slug: "ultra-sofubi-1", ip: CategoryIp.ultraman, toy: ToyType.sofubi, price: 2_200, title: "ウルトラ怪獣シリーズ バルタン星人 ソフビ" },
      { slug: "ultra-sofubi-2", ip: CategoryIp.ultraman, toy: ToyType.sofubi, price: 2_500, title: "ウルトラ怪獣シリーズ ゼットン ソフビ" },
      { slug: "ultra-sofubi-3", ip: CategoryIp.ultraman, toy: ToyType.sofubi, price: 2_800, title: "ウルトラヒーローシリーズ ティガ ソフビ" },
      { slug: "sentai-gasha-1", ip: CategoryIp.super_sentai, toy: ToyType.gashapon, price: 1_500, title: "スーパー戦隊 ガシャポン レンジャーキー" },
      { slug: "sentai-gasha-2", ip: CategoryIp.super_sentai, toy: ToyType.shokugan, price: 1_800, title: "装動 スーパー戦隊 キングオージャー" },
      { slug: "sentai-gasha-3", ip: CategoryIp.super_sentai, toy: ToyType.shokugan, price: 2_100, title: "勇動 スーパー戦隊 ブンブンジャー" },
      { slug: "godzilla-hv-1", ip: CategoryIp.godzilla, toy: ToyType.figure, price: 22_000, title: "S.H.MonsterArts ゴジラ 2023" },
      { slug: "godzilla-hv-2", ip: CategoryIp.godzilla, toy: ToyType.figure, price: 25_000, title: "S.H.MonsterArts キングギドラ" },
      { slug: "godzilla-hv-3", ip: CategoryIp.godzilla, toy: ToyType.figure, price: 28_000, title: "S.H.MonsterArts デストロイア" },
      { slug: "shf-1", ip: CategoryIp.kamen_rider, toy: ToyType.figure, price: 9_800, title: "S.H.Figuarts 真骨彫 クウガ" },
      { slug: "shf-2", ip: CategoryIp.kamen_rider, toy: ToyType.figure, price: 11_200, title: "S.H.Figuarts 真骨彫 ダブル" },
      { slug: "shf-3", ip: CategoryIp.kamen_rider, toy: ToyType.figure, price: 10_500, title: "S.H.Figuarts 真骨彫 オーズ" },
    ];
    for (const d of defs) {
      await prisma.item.create({
        data: {
          sourceId,
          sourceItemId: `r6-${d.slug}`,
          sourceUrl: `https://jp.mercari.com/item/r6-${d.slug}`,
          titleRaw: d.title,
          titleZh: d.titleZh ?? d.title,
          priceCurrent: d.price,
          priceTotalEst: d.price,
          listingType: ListingType.direct,
          categoryIp: d.ip,
          categoryToyType: d.toy,
          ...(d.slug.startsWith("shf-") ? { collectibleSeries: "shf" } : {}),
          manufacturer: Manufacturer.bandai,
          conditionGrade: ConditionGrade.used,
          status: ItemStatus.active,
          confidence: 0.9,
          needsReview: false,
          translationStatus: "completed",
        },
      });
    }
  }

  it("persists all 16/16 market_content briefs into real PostgreSQL ai_briefs (including Monday dayStart===weekStart) with 0 CHECK errors and promotes brief to K18 draft", async () => {
    await seedMarketSegmentItems();

    const gateway = new AiGatewayService(prisma as never);
    const productAi = new ProductAiService(gateway);
    const filler = new AiFillerService(prisma as never, gateway, productAi);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const reqBody = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: Array<{ content?: string }>;
        };
        const userPayload = JSON.parse(reqBody.messages?.[1]?.content ?? "{}") as {
          kind?: string;
          segmentKey?: string;
          sampleCount?: number;
        };
        return Response.json({
          model: "deepseek-v4.1-flash",
          choices: [
            {
              message: {
                content: JSON.stringify({
                  kind: userPayload.kind ?? "price_guide",
                  segmentKey: userPayload.segmentKey ?? "kamen_rider",
                  titleZh: `${userPayload.segmentKey} 行情简报`,
                  summaryZh: `基于 ${userPayload.sampleCount ?? 3} 条公开样本整理`,
                  priceGuide: [
                    {
                      subCategoryZh: "主力系列",
                      priceBandJpy: "2000-42000",
                      jianlouThresholdJpy: "2500",
                      notesZh: "以实测公开标价为准",
                    },
                  ],
                  weeklyHighlightsZh: ["供给稳定"],
                  risksZh: ["注意空箱与散件"],
                  suggestedKeywords: ["CSM", "真骨彫"],
                  confidence: 0.88,
                }),
              },
            },
          ],
          usage: { prompt_tokens: 900, completion_tokens: 300, total_tokens: 1200 },
        });
      }),
    );

    // Monday UTC where dayStart === weekStart (the exact collision edge case!)
    // Run in 3 cycles of <=6 targets (using fresh gateway buckets per cycle to
    // avoid 2-minute wall-clock RPM sleeps while exercising real PG16 upserts).
    const monday = new Date("2026-12-28T06:00:00.000Z");
    vi.stubEnv("AI_FILLER_MARKET_SEGMENTS_PER_CYCLE", "6");
    let totalProcessed = 0;
    for (let cycle = 0; cycle < 3; cycle += 1) {
      const cycleGateway = new AiGatewayService(prisma as never);
      const cycleProductAi = new ProductAiService(cycleGateway);
      const cycleFiller = new AiFillerService(
        prisma as never,
        cycleGateway,
        cycleProductAi,
      );
      const run = await cycleFiller.runFillerCycle({
        kind: "market_content",
        now: monday,
      });
      expect(run.failed).toBe(0);
      totalProcessed += run.processed;
    }
    expect(totalProcessed).toBe(16);

    const status = await filler.fillerStatus(monday);
    expect(status.queues.market_content).toEqual({
      enabled: true,
      total: 16,
      processed: 16,
      remaining: 0,
    });
    expect(status.lastErrors.market_content).toEqual([]);

    const storedBriefs = await prisma.aiBrief.findMany({
      where: { period: "system" },
    });
    expect(storedBriefs).toHaveLength(16);

    // Verify K18 brief-to-draft pipeline reads real persisted AiBrief row
    const contentService = new ContentPublishingService(prisma as never);
    const candidates = await contentService.listMarketBriefCandidates("wang");
    expect(candidates.items).toHaveLength(16);
    const draftRes = await contentService.createDraftFromMarketBrief(
      storedBriefs[0]!.id,
      "wang",
      monday,
    );
    expect(draftRes.draft.status).toBe("draft");
    expect(draftRes.visibility.robotsHeader).toBe(
      "noindex, nofollow, noarchive",
    );
  });

  it("enforces R6 token accounting on real PostgreSQL ai_runs (0 reservation on HTTP 400, accurate settled vs uncertain, expired Zhipu excluded) and Redis-Lua admission bounds", async () => {
    const gateway = new AiGatewayService(prisma as never);
    const redisSim = new InMemoryRedisLuaAdapter();
    gateway.setAdmissionRedisClient(redisSim, true);

    let callNum = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        expect(String(url)).toContain("megaseek.dev"); // Never hits expired Zhipu
        callNum += 1;
        if (callNum === 1) {
          return Response.json({
            model: "deepseek-v4.1-flash",
            choices: [{ message: { content: JSON.stringify({ ok: true }) } }],
            usage: { prompt_tokens: 1200, completion_tokens: 800, total_tokens: 2000 },
          });
        }
        if (callNum === 2) {
          return new Response('{"error":{"message":"bad request"}}', {
            status: 400,
          });
        }
        const abortErr = new Error("timeout");
        abortErr.name = "AbortError";
        throw abortErr;
      }),
    );

    const schema = {
      id: "r6.integration",
      version: 1,
      validate: (v: unknown) => ({
        success: true as const,
        value: v as Record<string, unknown>,
      }),
    };

    // 1. Succeeded call -> 2000 settled tokens
    await gateway.executeJson({
      task: "classification",
      priority: "background",
      dataClass: "public_market",
      costPolicy: "free_only",
      maxTokens: 4096,
      messages: [{ role: "user", content: "仮面ライダー クウガ テスト1" }],
      responseSchema: schema,
    });

    // 2. HTTP 400 non-billed rejection -> quotaReservation MUST be 0 in PostgreSQL
    await expect(
      gateway.executeJson({
        task: "classification",
        priority: "background",
        dataClass: "public_market",
        costPolicy: "free_only",
        maxTokens: 4096,
        messages: [{ role: "user", content: "仮面ライダー クウガ テスト2" }],
        responseSchema: schema,
      }),
    ).rejects.toThrow();

    // 3. Background TIMEOUT -> 1 attempt only (no 3x retry), bounded uncertain hold
    await expect(
      gateway.executeJson({
        task: "classification",
        priority: "background",
        dataClass: "public_market",
        costPolicy: "free_only",
        maxTokens: 16_384,
        messages: [{ role: "user", content: "仮面ライダー変身ベルト".repeat(400) }],
        responseSchema: schema,
      }),
    ).rejects.toThrow();

    const runs = await prisma.aiRun.findMany({ orderBy: { startedAt: "asc" } });
    expect(runs).toHaveLength(3);
    expect(runs.every((r) => r.provider === "megaseek")).toBe(true);
    expect(runs[0]).toMatchObject({
      status: "succeeded",
      quotaReservation: 2000,
      inputTokens: 1200,
      outputTokens: 800,
    });
    expect(runs[1]).toMatchObject({
      status: "failed",
      errorCode: "HTTP_400",
      quotaReservation: 0,
    });
    expect(runs[2]?.status).toBe("failed");
    expect(runs[2]?.errorCode).toBe("TIMEOUT");
    expect(runs[2]?.quotaReservation).toBeGreaterThan(0);
    expect(runs[2]?.quotaReservation).toBeLessThan(20_000);

    const resStatus = (await gateway.resourceStatus()) as Record<string, unknown>;
    const timeoutHold = runs[2]!.quotaReservation ?? 0;
    expect(resStatus.todaySettledTokens).toBe(2000);
    expect(resStatus.todayUncertainTokens).toBe(timeoutHold);
    expect(resStatus.todayTokens).toBe(2000 + timeoutHold);

    // 4. Redis fail-closed verification
    redisSim.failing = true;
    await expect(
      gateway.executeJson({
        task: "classification",
        priority: "background",
        dataClass: "public_market",
        costPolicy: "free_only",
        maxTokens: 4096,
        messages: [{ role: "user", content: "Redis 断连测试" }],
        responseSchema: schema,
      }),
    ).rejects.toThrow(/Redis/);
  });

  it("backfills missing titleZh + upgrades S.H.Figuarts categoryToyType + records and aggregates recommendation_telemetry_events in real PostgreSQL", async () => {
    const shfItem = await prisma.item.create({
      data: {
        sourceId,
        sourceItemId: "r6-shf-kuuga",
        sourceUrl: "https://jp.mercari.com/item/r6-shf-kuuga",
        titleRaw: "S.H.Figuarts 真骨彫製法 仮面ライダークウガ マイティフォーム",
        titleZh: "",
        priceCurrent: 9_800,
        priceTotalEst: 9_800,
        listingType: ListingType.direct,
        categoryIp: CategoryIp.kamen_rider,
        categoryToyType: ToyType.unknown,
        manufacturer: Manufacturer.unknown,
        conditionGrade: ConditionGrade.like_new,
        status: ItemStatus.active,
        confidence: 0.65,
        needsReview: true,
        translationStatus: "pending",
      },
    });

    const gateway = new AiGatewayService(prisma as never);
    const productAi = new ProductAiService(gateway);
    const filler = new AiFillerService(prisma as never, gateway, productAi);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          model: "deepseek-v4.1-flash",
          choices: [
            {
              message: {
                content: JSON.stringify({
                  items: [
                    {
                      itemId: shfItem.id,
                      titleZh: "S.H.Figuarts 真骨雕 假面骑士空我 全能形态",
                      descriptionZh: "近全新",
                      conditionZh: "近全新",
                      shippingZh: "包邮",
                      normalizedTitle: "S.H.Figuarts 真骨彫 仮面ライダークウガ",
                      categoryIp: "kamen_rider",
                      categoryToyType: "unknown", // deterministic upgrade -> figure
                      manufacturer: "unknown", // deterministic upgrade -> bandai_spirits
                      conditionGrade: "like_new",
                      quantityEst: 1,
                      sellingPointsZh: "热门真骨雕",
                      jianlouRationaleZh: "同类样本不足",
                      priceComparisonZh: "同类样本不足",
                      conditionSummaryZh: "近全新",
                      confidence: 0.88,
                    },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 500, completion_tokens: 250, total_tokens: 750 },
        }),
      ),
    );

    const bf = await filler.runFillerCycle({ kind: "backfill" });
    expect(bf.processed).toBe(1);

    const updated = await prisma.item.findUniqueOrThrow({
      where: { id: shfItem.id },
    });
    expect(updated.titleZh).toBe("S.H.Figuarts 真骨雕 假面骑士空我 全能形态");
    expect(updated.translationStatus).toBe("completed");
    expect(updated.categoryToyType).toBe(ToyType.figure);
    expect(updated.manufacturer).toBe(Manufacturer.bandai_spirits);

    // Telemetry real PostgreSQL write + baseline aggregation + CHECK constraint enforcement
    const decisionService = new DecisionCardService(prisma as never);
    const rec = await decisionService.recordTelemetryEvents({
      accountId: "wang",
      events: [
        {
          eventType: "impression",
          surface: "decision_card",
          board: "japan_value",
          itemId: shfItem.id,
          physicalUnitGroupId: `unit:${shfItem.id}`,
          searchExperimentId: "k17-shf-alias",
          rankPosition: 1,
        },
        {
          eventType: "click",
          surface: "decision_card",
          board: "japan_value",
          itemId: shfItem.id,
          physicalUnitGroupId: `unit:${shfItem.id}`,
          searchExperimentId: "k17-shf-alias",
          rankPosition: 1,
        },
        {
          eventType: "review_complete",
          surface: "decision_card",
          board: "japan_value",
          itemId: shfItem.id,
          physicalUnitGroupId: `unit:${shfItem.id}`,
          reviewDurationMs: 6_200,
          searchExperimentId: "k17-shf-alias",
        },
      ],
    });
    expect(rec.recorded).toBe(3);

    const baseline = await decisionService.telemetryBaseline({ windowDays: 7 });
    expect(baseline.impressions).toBe(1);
    expect(baseline.clicks).toBe(1);
    expect(baseline.ctr).toBe(1);
    expect(baseline.reviewDurationMs.avgMs).toBe(6_200);
    expect(baseline.searchGainByExperiment[0]).toMatchObject({
      experimentId: "k17-shf-alias",
      impressions: 1,
      clicks: 1,
      ctr: 1,
    });

    // Verify PostgreSQL CHECK constraint rejects invalid event_type
    await expect(
      prisma.$executeRawUnsafe(
        `INSERT INTO recommendation_telemetry_events (id, event_type, surface) VALUES ('bad-1', 'invalid_type', 'decision_card')`,
      ),
    ).rejects.toThrow();
  });
});
