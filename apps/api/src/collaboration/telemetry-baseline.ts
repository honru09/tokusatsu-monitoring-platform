// Pure telemetry baseline computation, extracted from decision-card.service
// to break the import cycle ai-gateway -> decision-card -> negotiation-script
// -> ai-gateway (production crash 2026-12-30, aa1cd7b).

export type RecommendationTelemetryRow = {
  eventType: string;
  surface: string;
  board: string | null;
  itemId: string | null;
  physicalUnitGroupId: string | null;
  accountId: string | null;
  rejectReason: string | null;
  reviewDurationMs: number | null;
  searchExperimentId: string | null;
  rankPosition: number | null;
  createdAt: Date;
};

export type RecommendationTelemetryBaseline = {
  windowDays: number;
  since: string;
  until: string;
  surface: string | null;
  searchExperimentId: string | null;
  impressions: number;
  uniqueImpressedItems: number;
  clicks: number;
  uniqueClickedItems: number;
  ctr: number | null;
  rejects: number;
  rejectRate: number | null;
  rejectReasonBreakdown: Record<string, number>;
  reviewCompletions: number;
  reviewDurationMs: {
    count: number;
    avgMs: number | null;
    p50Ms: number | null;
    p95Ms: number | null;
  };
  recommendationHitRate: number | null;
  byBoard: Record<
    string,
    {
      impressions: number;
      clicks: number;
      rejects: number;
      reviewCompletions: number;
      ctr: number | null;
      rejectRate: number | null;
    }
  >;
  searchGainByExperiment: Array<{
    experimentId: string;
    impressions: number;
    uniqueImpressedItems: number;
    clicks: number;
    uniqueClickedItems: number;
    rejects: number;
    reviewCompletions: number;
    ctr: number | null;
    rejectRate: number | null;
    avgReviewDurationMs: number | null;
  }>;
};

function computePercentile(sorted: readonly number[], ratio: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * ratio) - 1),
  );
  return sorted[idx]!;
}

export function computeRecommendationTelemetryBaseline(
  rows: readonly RecommendationTelemetryRow[],
  options: {
    windowDays: number;
    since: Date;
    until: Date;
    surface?: string | null;
    searchExperimentId?: string | null;
  },
): RecommendationTelemetryBaseline {
  let impressions = 0;
  let clicks = 0;
  let rejects = 0;
  let reviewCompletions = 0;
  const uniqueImpressed = new Set<string>();
  const uniqueClicked = new Set<string>();
  const uniqueHit = new Set<string>();
  const rejectReasonBreakdown: Record<string, number> = {};
  const reviewDurations: number[] = [];

  const boardMap = new Map<
    string,
    { impressions: number; clicks: number; rejects: number; reviewCompletions: number }
  >();
  const expMap = new Map<
    string,
    {
      impressions: number;
      uniqueImpressed: Set<string>;
      clicks: number;
      uniqueClicked: Set<string>;
      rejects: number;
      reviewCompletions: number;
      durations: number[];
    }
  >();

  for (const row of rows) {
    const boardKey = row.board || "unspecified";
    const boardEntry = boardMap.get(boardKey) ?? {
      impressions: 0,
      clicks: 0,
      rejects: 0,
      reviewCompletions: 0,
    };
    const itemKey = row.physicalUnitGroupId || row.itemId;

    if (row.eventType === "impression") {
      impressions += 1;
      boardEntry.impressions += 1;
      if (itemKey) uniqueImpressed.add(itemKey);
    } else if (row.eventType === "click") {
      clicks += 1;
      boardEntry.clicks += 1;
      if (itemKey) {
        uniqueClicked.add(itemKey);
        uniqueHit.add(itemKey);
      }
    } else if (row.eventType === "reject") {
      rejects += 1;
      boardEntry.rejects += 1;
      const reason = (row.rejectReason || "unspecified").trim() || "unspecified";
      rejectReasonBreakdown[reason] = (rejectReasonBreakdown[reason] ?? 0) + 1;
    } else if (row.eventType === "review_complete") {
      reviewCompletions += 1;
      boardEntry.reviewCompletions += 1;
      if (
        typeof row.reviewDurationMs === "number" &&
        Number.isFinite(row.reviewDurationMs) &&
        row.reviewDurationMs >= 0
      ) {
        reviewDurations.push(Math.round(row.reviewDurationMs));
      }
      if (itemKey && !row.rejectReason) {
        uniqueHit.add(itemKey);
      }
    }
    boardMap.set(boardKey, boardEntry);

    if (row.searchExperimentId) {
      const exp = expMap.get(row.searchExperimentId) ?? {
        impressions: 0,
        uniqueImpressed: new Set<string>(),
        clicks: 0,
        uniqueClicked: new Set<string>(),
        rejects: 0,
        reviewCompletions: 0,
        durations: [],
      };
      if (row.eventType === "impression") {
        exp.impressions += 1;
        if (itemKey) exp.uniqueImpressed.add(itemKey);
      } else if (row.eventType === "click") {
        exp.clicks += 1;
        if (itemKey) exp.uniqueClicked.add(itemKey);
      } else if (row.eventType === "reject") {
        exp.rejects += 1;
      } else if (row.eventType === "review_complete") {
        exp.reviewCompletions += 1;
        if (
          typeof row.reviewDurationMs === "number" &&
          Number.isFinite(row.reviewDurationMs) &&
          row.reviewDurationMs >= 0
        ) {
          exp.durations.push(Math.round(row.reviewDurationMs));
        }
      }
      expMap.set(row.searchExperimentId, exp);
    }
  }

  reviewDurations.sort((a, b) => a - b);
  const avgDuration =
    reviewDurations.length > 0
      ? Math.round(
          reviewDurations.reduce((sum, v) => sum + v, 0) / reviewDurations.length,
        )
      : null;

  const byBoard = Object.fromEntries(
    [...boardMap.entries()].map(([board, entry]) => [
      board,
      {
        ...entry,
        ctr:
          entry.impressions > 0
            ? Number((entry.clicks / entry.impressions).toFixed(4))
            : null,
        rejectRate:
          entry.impressions > 0
            ? Number((entry.rejects / entry.impressions).toFixed(4))
            : null,
      },
    ]),
  );

  const searchGainByExperiment = [...expMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([experimentId, exp]) => ({
      experimentId,
      impressions: exp.impressions,
      uniqueImpressedItems: exp.uniqueImpressed.size,
      clicks: exp.clicks,
      uniqueClickedItems: exp.uniqueClicked.size,
      rejects: exp.rejects,
      reviewCompletions: exp.reviewCompletions,
      ctr:
        exp.impressions > 0
          ? Number((exp.clicks / exp.impressions).toFixed(4))
          : null,
      rejectRate:
        exp.impressions > 0
          ? Number((exp.rejects / exp.impressions).toFixed(4))
          : null,
      avgReviewDurationMs:
        exp.durations.length > 0
          ? Math.round(
              exp.durations.reduce((s, v) => s + v, 0) / exp.durations.length,
            )
          : null,
    }));

  const denomItems = uniqueImpressed.size > 0 ? uniqueImpressed.size : impressions;

  return {
    windowDays: options.windowDays,
    since: options.since.toISOString(),
    until: options.until.toISOString(),
    surface: options.surface ?? null,
    searchExperimentId: options.searchExperimentId ?? null,
    impressions,
    uniqueImpressedItems: uniqueImpressed.size,
    clicks,
    uniqueClickedItems: uniqueClicked.size,
    ctr: impressions > 0 ? Number((clicks / impressions).toFixed(4)) : null,
    rejects,
    rejectRate:
      impressions > 0 ? Number((rejects / impressions).toFixed(4)) : null,
    rejectReasonBreakdown,
    reviewCompletions,
    reviewDurationMs: {
      count: reviewDurations.length,
      avgMs: avgDuration,
      p50Ms: computePercentile(reviewDurations, 0.5),
      p95Ms: computePercentile(reviewDurations, 0.95),
    },
    recommendationHitRate:
      denomItems > 0 ? Number((uniqueHit.size / denomItems).toFixed(4)) : null,
    byBoard,
    searchGainByExperiment,
  };
}
