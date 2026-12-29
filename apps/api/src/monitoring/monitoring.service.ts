import { Injectable, NotFoundException } from "@nestjs/common";
import { ConditionGrade, ListingType, Prisma, ToyType } from "@tokusatsu/db";
import {
  applyLiveAndShadowRules,
  approveRuleForCanary,
  diagnoseCrawlerSourcesLocally,
  evaluateCandidateRuleOffline,
  evaluateCanaryAndAutoRollback,
  generateCandidateRuleProposalsLocally,
  revokeRuleManually,
  ruleExperimentSwitchesFromEnv,
  type DeclarativeCandidateRule,
  type LocalErrorCaseInput,
  type OfflineChallengeSample,
  type SourceCrawlTelemetryInput,
} from "@tokusatsu/shared";
import { PrismaService } from "../prisma.service.js";
import {
  JIANLOU_ULTRA_LOW_PRICE_MAX_JPY,
  valueKingPeerRelation,
} from '../items/value-king.js';
import {
  activeMarketItemWhere,
  excludedProcurementDescriptionFragments,
  excludedProcurementTitleFragments,
} from "../items/active-market-scope.js";
import {
  publicReadyChinaComparisonWhere,
  publicValueKingOpportunityRelation,
  readyValueKingOpportunityRelation,
  type XianyuPriceBand,
  valueKingOpportunityResponse,
} from "../items/item-response.js";

type CrawlMetrics = {
  candidates?: number;
  inserted?: number;
  skippedKnown?: number;
  detailFailed?: number;
  scanMode?: string;
  pageStart?: number;
  pages?: number;
};

type DailyDiscoveryRow = {
  date: string;
  count: number | bigint;
};

const DAY_MS = 24 * 60 * 60 * 1000;
function tokyoDateKey(value: Date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(value);
}

function sevenDayTrend(rows: DailyDiscoveryRow[], now: Date) {
  const counts = new Map(rows.map((row) => [row.date, Number(row.count)]));
  return Array.from({ length: 7 }, (_, index) => {
    const date = tokyoDateKey(new Date(now.getTime() - (6 - index) * DAY_MS));
    return { date, count: counts.get(date) ?? 0 };
  });
}

const sourceLabels: Record<string, string> = {
  mandarake: "Mandarake",
  mercari: "Mercari",
  yahoo_auctions: "Yahoo!オークション",
  yahoo_fleamarket: "Yahoo!フリマ",
  yahoo_shopping: "Yahoo!ショッピング",
  rakuma: "ラクマ",
  jimoty: "ジモティー",
  surugaya: "駿河屋",
  firecrawl_market: "Firecrawl",
  apify_ecommerce: "Apify",
  public_page: "网页来源",
  playwright_page: "Playwright",
  mock: "本地测试来源",
};

function metricsOf(value: Prisma.JsonValue | null): CrawlMetrics {
  if (!value || Array.isArray(value) || typeof value !== "object") return {};
  return value as CrawlMetrics;
}

function groupedCount(entry: {
  _count?: true | { _all?: number | null } | null;
}) {
  return typeof entry._count === "object" && entry._count
    ? (entry._count._all ?? 0)
    : 0;
}

@Injectable()
export class MonitoringService {
  private readonly ruleRegistry = new Map<string, DeclarativeCandidateRule>();

  constructor(private readonly prisma: PrismaService) {}

  async overview() {
    const now = new Date();
    const since = new Date(now.getTime() - DAY_MS);
    const trendSince = new Date(now.getTime() - 7 * DAY_MS);
    const activeMarketWhere = activeMarketItemWhere({ now });
    const valueKingRelation = publicValueKingOpportunityRelation(now);
    const xianyuItemWhere = (
      priceBand?: XianyuPriceBand,
    ): Prisma.ItemWhereInput => {
      const comparison = publicReadyChinaComparisonWhere(priceBand, now);
      return comparison
        ? {
            ...activeMarketWhere,
            product: { is: { marketComparisons: { some: comparison } } },
          }
        : { id: "__comparison_exposure_disabled__" };
    };
    const [
      jobs,
      allSources,
      itemTotal,
      activeTotal,
      discovered24h,
      productTotal,
      pendingReviewTotal,
      inventoryTotal,
      categoryGroups,
      collectionGroups,
      listingTypeGroups,
      sourceGroups,
      discoveryRows,
      xianyuComparisonTotal,
      xianyuUnder300,
      xianyu300To999,
      xianyuAtLeast1000,
      valueKingCandidates,
      gashaponGroups,
    ] = await this.prisma.$transaction([
      this.prisma.crawlJob.findMany({
        where: { jobType: "search", createdAt: { gte: since } },
        include: {
          source: { select: { key: true, displayName: true } },
        },
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
      this.prisma.source.findMany({
        select: {
          id: true,
          key: true,
          displayName: true,
          enabled: true,
          circuitOpenAt: true,
          failureCount: true,
          _count: { select: { items: true } },
        },
        orderBy: { displayName: "asc" },
      }),
      this.prisma.item.count(),
      this.prisma.item.count({ where: activeMarketWhere }),
      this.prisma.item.count({ where: { detectedAt: { gte: since } } }),
      this.prisma.product.count(),
      this.prisma.reviewQueue.count({ where: { status: "pending" } }),
      // Stock on hand is the inventory orders' remaining quantity; the
      // legacy per-product Inventory table is gone.
      this.prisma.inventoryOrder.aggregate({
        _sum: { remainingQuantity: true },
      }),
      this.prisma.item.groupBy({
        by: ["categoryIp"],
        where: activeMarketWhere,
        orderBy: { categoryIp: "asc" },
        _count: { _all: true },
      }),
      this.prisma.item.groupBy({
        by: ["collectibleSeries", "categoryIp"],
        where: {
          ...activeMarketWhere,
          collectibleSeries: { not: null },
        },
        orderBy: [{ collectibleSeries: "asc" }, { categoryIp: "asc" }],
        _count: { _all: true },
      }),
      this.prisma.item.groupBy({
        by: ["listingType"],
        where: activeMarketWhere,
        orderBy: { listingType: "asc" },
        _count: { _all: true },
      }),
      this.prisma.item.groupBy({
        by: ["sourceId"],
        where: activeMarketWhere,
        orderBy: { sourceId: "asc" },
        _count: { _all: true },
      }),
      this.prisma.$queryRaw<DailyDiscoveryRow[]>(Prisma.sql`
        SELECT
          to_char(
            (item."detectedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Tokyo',
            'YYYY-MM-DD'
          ) AS date,
          COUNT(*)::integer AS count
        FROM "Item" AS item
        WHERE item."detectedAt" >= ${trendSince}
          AND item."status"::text IN ('active', 'unknown')
          AND item."archivedAt" IS NULL
          AND item."deleted_at" IS NULL
          AND item."ignored" = FALSE
          AND item."channel"::text = 'online'
          AND item."categoryToyType"::text <> 'card'
          AND (
            item."listingType"::text <> 'auction'
            OR item."auctionEndAt" IS NULL
            OR item."auctionEndAt" > ${now}
          )
          AND NOT EXISTS (
            SELECT 1
            FROM "PurchaseRecord" AS purchase
            WHERE purchase."itemId" = item."id"
          )
          AND ${Prisma.join(
            excludedProcurementDescriptionFragments.map(
              (fragment) =>
                Prisma.sql`(
                  item."descriptionRaw" IS NULL
                  OR LOWER(item."descriptionRaw") NOT LIKE ${`%${fragment.toLowerCase()}%`}
                )`,
            ),
            " AND ",
          )}
          AND ${Prisma.join(
            excludedProcurementTitleFragments.map(
              (fragment) =>
                Prisma.sql`LOWER(item."titleRaw") NOT LIKE ${`%${fragment.toLowerCase()}%`}`,
            ),
            " AND ",
          )}
        GROUP BY to_char(
          (item."detectedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Tokyo',
          'YYYY-MM-DD'
        )
        ORDER BY date ASC
      `),
      this.prisma.item.count({ where: xianyuItemWhere() }),
      this.prisma.item.count({ where: xianyuItemWhere("lt_300") }),
      this.prisma.item.count({ where: xianyuItemWhere("300_999") }),
      this.prisma.item.count({ where: xianyuItemWhere("gte_1000") }),
      this.prisma.item.findMany({
        where: {
          ...activeMarketWhere,
          listingType: ListingType.direct,
          status: "active",
          AND: [
            ...(Array.isArray(activeMarketWhere.AND)
              ? activeMarketWhere.AND
              : activeMarketWhere.AND
                ? [activeMarketWhere.AND]
                : []),
            {
              OR: [
                { priceCurrent: { lte: JIANLOU_ULTRA_LOW_PRICE_MAX_JPY } },
                {
                  shippingFee: { not: null },
                  quantityEst: { not: null },
                  conditionGrade: {
                    in: [
                      ConditionGrade.new_sealed,
                      ConditionGrade.like_new,
                      ConditionGrade.used,
                    ],
                  },
                },
              ],
            },
          ],
        },
        select: {
          id: true,
          sellerId: true,
          titleRaw: true,
          descriptionRaw: true,
          conditionRaw: true,
          locationText: true,
          categoryIp: true,
          categoryToyType: true,
          collectibleSeries: true,
          lastSeenAt: true,
          channel: true,
          shfLine: true,
          shfEdition: true,
          shfRegion: true,
          shfReleaseChannel: true,
          source: { select: { key: true, displayName: true } },
          sourceData: true,
          images: { select: { id: true }, take: 1 },
          product: { select: { listings: valueKingPeerRelation } },
          listingType: true,
          status: true,
          archivedAt: true,
          ignored: true,
          priceCurrent: true,
          shippingFee: true,
          quantityEst: true,
          conditionGrade: true,
          purchaseRecord: { select: { id: true } },
          crossMarketOpportunities:
            valueKingRelation ?? readyValueKingOpportunityRelation,
        },
      }),
      this.prisma.item.groupBy({
        by: ["categoryIp"],
        where: {
          ...activeMarketWhere,
          categoryToyType: ToyType.gashapon,
        },
        orderBy: { categoryIp: "asc" },
        _count: { _all: true },
      }),
    ]);
    const sources = allSources.filter((source) => source.enabled);
    const sourceById = new Map(allSources.map((source) => [source.id, source]));
    const totals = jobs.reduce(
      (sum, job) => {
        const metrics = metricsOf(job.metrics);
        sum.candidates += metrics.candidates ?? 0;
        sum.inserted += metrics.inserted ?? 0;
        sum.skippedKnown += metrics.skippedKnown ?? 0;
        sum.detailFailed += metrics.detailFailed ?? 0;
        if (job.status === "succeeded") sum.succeeded += 1;
        if (job.status === "failed") sum.failed += 1;
        return sum;
      },
      {
        candidates: 0,
        inserted: 0,
        skippedKnown: 0,
        detailFailed: 0,
        succeeded: 0,
        failed: 0,
      },
    );
    const lastScan = jobs.find((job) => job.finishedAt)?.finishedAt ?? null;
    const lastDiscovery =
      jobs.find((job) => (metricsOf(job.metrics).inserted ?? 0) > 0)
        ?.finishedAt ?? null;
    const recent = jobs.slice(0, 12).map((job) => ({
      id: job.id,
      source: job.source?.key ?? "unknown",
      sourceName:
        sourceLabels[job.source?.key ?? ""] ??
        job.source?.displayName ??
        job.source?.key ??
        "未知来源",
      status: job.status,
      query: job.query,
      metrics: metricsOf(job.metrics),
      error: job.errorText,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    }));
    const jianlouEvaluated = valueKingCandidates
      .map((item) => valueKingOpportunityResponse(item, now))
      .filter((entry): entry is NonNullable<typeof entry> => entry != null);
    const jianlouTotal = jianlouEvaluated.length;
    const jianlouFreeTotal = jianlouEvaluated.filter(
      (entry) => entry.kind === "free",
    ).length;
    const gashaponByIp = gashaponGroups
      .map((entry) => ({
        key: String(entry.categoryIp),
        count: groupedCount(entry),
      }))
      .filter((entry) => entry.count > 0)
      .sort((left, right) => right.count - left.count);
    const gashaponTotal = gashaponByIp.reduce(
      (sum, entry) => sum + entry.count,
      0,
    );
    return {
      status:
        totals.succeeded > 0 &&
        !sources.some(
          (source) =>
            source.circuitOpenAt &&
            Date.now() - source.circuitOpenAt.getTime() < 15 * 60 * 1000,
        )
          ? "active"
          : "attention",
      serverTime: now.toISOString(),
      lastScan,
      lastDiscovery,
      itemTotal,
      activeTotal,
      discovered24h,
      productTotal,
      pendingReviewTotal,
      inventoryTotal: inventoryTotal._sum.remainingQuantity ?? 0,
      totals24h: totals,
      sources: sources.map((source) => ({
        key: source.key,
        displayName: sourceLabels[source.key] ?? source.displayName,
        itemCount: source._count.items,
        failureCount: source.failureCount,
        circuitOpenAt: source.circuitOpenAt,
      })),
      market: {
        activeTotal: categoryGroups.reduce(
          (sum, entry) => sum + groupedCount(entry),
          0,
        ),
        categories: categoryGroups
          .map((entry) => ({
            key: String(entry.categoryIp),
            count: groupedCount(entry),
          }))
          .filter((entry) => entry.count > 0)
          .sort((left, right) => right.count - left.count),
        collections: collectionGroups
          .filter((entry) => entry.collectibleSeries != null)
          .map((entry) => ({
            key: String(entry.collectibleSeries),
            categoryIp: String(entry.categoryIp),
            count: groupedCount(entry),
          }))
          .filter((entry) => entry.count > 0)
          .sort((left, right) => right.count - left.count),
        listingTypes: listingTypeGroups
          .map((entry) => ({
            key: String(entry.listingType),
            count: groupedCount(entry),
          }))
          .filter((entry) => entry.count > 0)
          .sort((left, right) => right.count - left.count),
        sources: sourceGroups
          .map((entry) => {
            const source = sourceById.get(entry.sourceId);
            return {
              key: source?.key ?? entry.sourceId,
              displayName:
                sourceLabels[source?.key ?? ""] ??
                source?.displayName ??
                "未知来源",
              count: groupedCount(entry),
            };
          })
          .filter((entry) => entry.count > 0)
          .sort((left, right) => right.count - left.count),
        discoveryTrend: sevenDayTrend(discoveryRows, now),
        valueKingTotal: jianlouTotal,
        jianlouTotal,
        jianlouFreeTotal,
        gashapon: {
          total: gashaponTotal,
          byIp: gashaponByIp,
        },
        xianyuComparison: {
          total: xianyuComparisonTotal,
          priceBands: [
            { key: "lt_300", label: "¥300 以下", count: xianyuUnder300 },
            {
              key: "300_999",
              label: "¥300–999",
              count: xianyu300To999,
            },
            {
              key: "gte_1000",
              label: "¥1,000 以上",
              count: xianyuAtLeast1000,
            },
          ],
        },
      },
      recent,
    };
  }

  /**
   * K15: Strictly local crawler failure attribution & diagnostics (0 MegaSeek calls).
   */
  async localCrawlerDiagnostics() {
    const now = new Date();
    const since = new Date(now.getTime() - DAY_MS);
    const [sources, jobs] = await Promise.all([
      this.prisma.source.findMany({
        select: {
          id: true,
          key: true,
          displayName: true,
          enabled: true,
          circuitOpenAt: true,
          failureCount: true,
        },
        orderBy: { displayName: "asc" },
      }),
      this.prisma.crawlJob.findMany({
        where: { createdAt: { gte: since } },
        orderBy: { createdAt: "desc" },
        take: 500,
      }),
    ]);

    const jobsBySourceId = new Map<string, typeof jobs>();
    for (const job of jobs) {
      if (!job.sourceId) continue;
      const list = jobsBySourceId.get(job.sourceId) ?? [];
      list.push(job);
      jobsBySourceId.set(job.sourceId, list);
    }

    const telemetry: SourceCrawlTelemetryInput[] = sources.map((source) => {
      const sJobs = jobsBySourceId.get(source.id) ?? [];
      let failedJobs = 0;
      let http200Count = 0;
      let http403Or429Count = 0;
      let http5xxOrTimeoutCount = 0;
      let parseFailureCount = 0;
      let candidatesFetched = 0;
      let fieldMissingSum = 0;
      let fieldMissingCount = 0;
      let baselineFieldMissingSum = 0;

      for (const job of sJobs) {
        const m = (job.metrics ?? {}) as Record<string, unknown>;
        const err = (job.errorText ?? "").toLowerCase();
        if (job.status === "failed") {
          failedJobs += 1;
          if (
            err.includes("403") ||
            err.includes("429") ||
            err.includes("captcha") ||
            err.includes("rate limit")
          ) {
            http403Or429Count += 1;
          } else {
            http5xxOrTimeoutCount += 1;
          }
        } else {
          http200Count += 1;
        }
        if (typeof m.candidates === "number") candidatesFetched += m.candidates;
        if (typeof m.detailFailed === "number") parseFailureCount += m.detailFailed;
        if (typeof m.fieldMissingRate === "number") {
          fieldMissingSum += m.fieldMissingRate;
          fieldMissingCount += 1;
        }
        if (typeof m.baselineFieldMissingRate === "number") {
          baselineFieldMissingSum += m.baselineFieldMissingRate;
        }
      }

      return {
        sourceKey: source.key,
        displayName: sourceLabels[source.key] ?? source.displayName,
        enabled: source.enabled,
        totalJobs: sJobs.length,
        failedJobs,
        http200Count,
        http403Or429Count,
        http5xxOrTimeoutCount,
        parseFailureCount,
        fieldMissingRate:
          fieldMissingCount > 0 ? fieldMissingSum / fieldMissingCount : 0,
        baselineFieldMissingRate:
          fieldMissingCount > 0
            ? baselineFieldMissingSum / fieldMissingCount
            : 0,
        candidatesFetched,
        baselineCandidatesFetched: Math.max(candidatesFetched, 1),
      };
    });

    return diagnoseCrawlerSourcesLocally(telemetry, now);
  }

  /** K15: Pause or resume an individual crawler source without touching peers. */
  async setSourcePaused(
    sourceKey: string,
    paused: boolean,
    actor: string,
    reason: string,
  ) {
    const now = new Date();
    const source = await this.prisma.source.findUnique({
      where: { key: sourceKey },
    });
    if (!source) {
      throw new NotFoundException(`Unknown crawler source: ${sourceKey}`);
    }
    await this.prisma.source.update({
      where: { key: sourceKey },
      data: {
        enabled: !paused,
        circuitOpenAt: paused ? now : null,
      },
    });
    return {
      sourceKey,
      enabled: !paused,
      pausedAt: paused ? now.toISOString() : null,
      actor,
      reason,
    };
  }

  /** K15: List all local rule experiments, counter-examples, diffs, and revocations. */
  listRuleExperiments() {
    const switches = ruleExperimentSwitchesFromEnv();
    return {
      switches,
      megaseekCalls: 0,
      autoMergeMainAllowed: false,
      rules: [...this.ruleRegistry.values()],
    };
  }

  /** K15: Propose & offline-evaluate rules 100% locally (0 MegaSeek calls). */
  proposeAndEvaluateRules(body: {
    errorCases: LocalErrorCaseInput[];
    evalSamples?: OfflineChallengeSample[];
  }) {
    const proposals = generateCandidateRuleProposalsLocally({
      errorCases: body.errorCases,
    });
    const evaluated = proposals.map((rule) =>
      body.evalSamples && body.evalSamples.length > 0
        ? evaluateCandidateRuleOffline({
            rule,
            samples: body.evalSamples,
            splitToUse: "val",
          })
        : rule,
    );
    for (const rule of evaluated) {
      this.ruleRegistry.set(rule.ruleId, rule);
    }
    return {
      megaseekCalls: 0,
      autoMergeMainAllowed: false,
      rules: evaluated,
    };
  }

  /** K15: Human approval gate — starts at 5% canary. */
  approveRuleExperiment(ruleId: string, approvedBy: string) {
    const existing = this.ruleRegistry.get(ruleId);
    if (!existing) throw new NotFoundException(`Rule ${ruleId} not found`);
    const approved = approveRuleForCanary(existing, { approvedBy });
    this.ruleRegistry.set(ruleId, approved);
    return approved;
  }

  /** K15: Live canary check with automatic regression rollback. */
  checkRuleCanary(
    ruleId: string,
    liveMetrics: {
      sampleCount: number;
      falsePositiveRate: number;
      counterExampleHits: number;
      unknownRateSpike: number;
    },
  ) {
    const existing = this.ruleRegistry.get(ruleId);
    if (!existing) throw new NotFoundException(`Rule ${ruleId} not found`);
    const result = evaluateCanaryAndAutoRollback(existing, liveMetrics);
    this.ruleRegistry.set(ruleId, result.rule);
    return result;
  }

  /** K15: Manual instant revocation with audit trail. */
  revokeRuleExperiment(ruleId: string, revokedBy: string, reason: string) {
    const existing = this.ruleRegistry.get(ruleId);
    if (!existing) throw new NotFoundException(`Rule ${ruleId} not found`);
    const revoked = revokeRuleManually(existing, { revokedBy, reason });
    this.ruleRegistry.set(ruleId, revoked);
    return revoked;
  }

  /** K15: Evaluate live vs shadow rules (unapproved rules NEVER affect live). */
  evaluateRulesForItem(
    item: { itemId: string; sourceKey: string; text: string },
    shadowOverride?: boolean,
  ) {
    const switches = ruleExperimentSwitchesFromEnv();
    return applyLiveAndShadowRules(
      item,
      [...this.ruleRegistry.values()],
      shadowOverride !== undefined
        ? { ...switches, shadowMode: shadowOverride }
        : switches,
    );
  }
}
