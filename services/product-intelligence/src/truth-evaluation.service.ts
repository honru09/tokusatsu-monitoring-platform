// K14 Service: Ground-Truth Dataset & Experiment Evaluation Orchestration
// Self-contained inside @tokusatsu/product-intelligence (depends ONLY on
// @tokusatsu/db + node:crypto, matching package.json with ZERO lockfile changes).
// Zero MegaSeek / external AI egress.

import { createHash } from "node:crypto";
import { prisma as defaultPrisma } from "@tokusatsu/db";

export type TruthEvaluationPrismaLike = {
  item: { findMany(args: any): Promise<any[]> };
  manualReview: { findMany(args: any): Promise<any[]> };
  inventoryOrder?: { findMany(args: any): Promise<any[]> };
};

export interface TruthLabelInput {
  labelId: string;
  itemId: string;
  physicalUnitGroupId: string;
  productModelKey?: string | null;
  sourceKey: string;
  stratum?: string | null;
  field: string;
  predictedValue: string | null;
  groundTruthValue: string | null;
  annotatorId: string;
  labeledAt: string;
  arbitratedValue?: string | null;
}

export interface CandidatePoolRecord {
  itemId: string;
  physicalUnitGroupId: string;
  sourceKey: string;
  detectedAt: string;
  score: number | null;
  poolDisposition: "shown_top_k" | "below_cutoff" | "rejected_by_filter";
  samplingProbability: number | null;
  audited: boolean;
  humanConfirmedGood: boolean | null;
}

export interface ProcurementBatchRecord {
  batchId: string;
  sourceKey: string;
  purchasedAt: string;
  purchaseCostJpy: number;
  initialQuantity: number;
  soldQuantity: number;
  remainingQuantity: number;
  realizedSalesJpy: number;
  unsoldAskingPriceJpy?: number | null;
  returnLossJpy?: number;
}

export interface StrategyCandidateEntry {
  itemId: string;
  physicalUnitGroupId: string;
  titleRaw: string;
  rank: number;
  board: "japan_value" | "resale_candidate";
}

function logFact(n: number): number {
  if (n <= 1) return 0;
  let acc = 0;
  for (let i = 2; i <= n; i += 1) acc += Math.log(i);
  return acc;
}

function binomUpperTail(k: number, n: number, p: number): number {
  if (k <= 0) return 1;
  if (k > n) return 0;
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  const logP = Math.log(p);
  const logQ = Math.log(1 - p);
  const lfN = logFact(n);
  let sum = 0;
  for (let i = k; i <= n; i += 1) {
    sum += Math.exp(lfN - logFact(i) - logFact(n - i) + i * logP + (n - i) * logQ);
  }
  return Math.min(1, Math.max(0, sum));
}

function oneSidedBound(
  field: string,
  successes: number,
  trials: number,
  confidenceLevel = 0.95,
  targetThreshold = 0.98,
) {
  const alpha = 1 - confidenceLevel;
  const minZeroErrorSampleNeeded = Math.ceil(
    Math.log(alpha) / Math.log(targetThreshold),
  );
  if (trials <= 0) {
    return {
      field,
      effectiveTrials: 0,
      successes: 0,
      errors: 0,
      pointEstimate: null as number | null,
      confidenceLevel,
      lowerBound: null as number | null,
      targetThreshold,
      minZeroErrorSampleNeeded,
      status: "insufficient_sample" as const,
      meetsThreshold: false,
    };
  }
  let lowerBound: number;
  if (successes === 0) lowerBound = 0;
  else if (successes === trials) lowerBound = Math.pow(alpha, 1 / trials);
  else {
    let lo = 0;
    let hi = successes / trials;
    for (let i = 0; i < 80; i += 1) {
      const mid = (lo + hi) / 2;
      if (binomUpperTail(successes, trials, mid) > alpha) hi = mid;
      else lo = mid;
    }
    lowerBound = lo;
  }
  const meetsThreshold = lowerBound >= targetThreshold;
  const status = meetsThreshold
    ? ("passed" as const)
    : trials < minZeroErrorSampleNeeded
      ? ("insufficient_sample" as const)
      : ("below_threshold" as const);
  return {
    field,
    effectiveTrials: trials,
    successes,
    errors: trials - successes,
    pointEstimate: successes / trials,
    confidenceLevel,
    lowerBound,
    targetThreshold,
    minZeroErrorSampleNeeded,
    status,
    meetsThreshold,
  };
}

function resolveUnitGroup(itemId: string, evidence: unknown): string {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) {
    return `unit:${itemId}`;
  }
  const layering = (evidence as Record<string, unknown>).__entityLayering as
    | { physicalUnitLinks?: Array<{ status?: string; shadowOnly?: boolean; groupId?: string }> }
    | undefined;
  const active = (layering?.physicalUnitLinks ?? []).filter(
    (l) => l.status === "active" && !l.shadowOnly && typeof l.groupId === "string",
  );
  if (!active.length) return `unit:${itemId}`;
  return active.map((l) => l.groupId!).sort()[0]!;
}

function hashUnit(seed: string): number {
  return createHash("sha256").update(seed).digest().readUInt32BE(0) / 0xffffffff;
}

export async function generateTruthEvaluationReport(params: {
  prismaClient?: TruthEvaluationPrismaLike;
  asOf?: Date;
  isolateByProductModel?: boolean;
  explicitLabels?: TruthLabelInput[];
  explicitPool?: CandidatePoolRecord[];
  explicitBatches?: ProcurementBatchRecord[];
} = {}) {
  const db = (params.prismaClient ?? defaultPrisma) as TruthEvaluationPrismaLike;
  const asOf = params.asOf ?? new Date();
  const isolateByProductModel = Boolean(params.isolateByProductModel);

  let rawLabels: TruthLabelInput[] = params.explicitLabels ?? [];
  if (!params.explicitLabels) {
    const reviews = await db.manualReview.findMany({
      where: { createdAt: { lte: asOf } },
      include: {
        item: {
          select: {
            id: true,
            productId: true,
            extractionEvidence: true,
            source: { select: { key: true } },
          },
        },
      },
      orderBy: { createdAt: "asc" },
      take: 2000,
    });
    rawLabels = reviews.map((rev) => {
      const before =
        rev.beforeData && typeof rev.beforeData === "object"
          ? (rev.beforeData as Record<string, unknown>)
          : {};
      const after =
        rev.afterData && typeof rev.afterData === "object"
          ? (rev.afterData as Record<string, unknown>)
          : {};
      return {
        labelId: rev.id,
        itemId: rev.itemId,
        physicalUnitGroupId: resolveUnitGroup(
          rev.itemId,
          rev.item?.extractionEvidence,
        ),
        productModelKey: rev.item?.productId ?? null,
        sourceKey: rev.item?.source?.key ?? "unknown",
        field:
          typeof before.field === "string"
            ? before.field
            : typeof after.field === "string"
              ? after.field
              : "general",
        predictedValue: before.value != null ? String(before.value) : null,
        groundTruthValue: after.value != null ? String(after.value) : null,
        annotatorId: rev.actor,
        labeledAt: new Date(rev.createdAt).toISOString(),
      };
    });
  }

  // Consolidate by (physicalUnitGroupId, field) collapsing duplicate listings & repeated labels
  const grouped = new Map<string, TruthLabelInput[]>();
  for (const lbl of rawLabels) {
    const key = `${lbl.physicalUnitGroupId}::${lbl.field}`;
    const list = grouped.get(key) ?? [];
    list.push(lbl);
    grouped.set(key, list);
  }

  const consolidated: Array<{
    physicalUnitGroupId: string;
    productModelKey: string | null;
    sourceKey: string;
    field: string;
    isCorrect: boolean | null;
    disputed: boolean;
  }> = [];
  let duplicateLabelsCollapsed = 0;
  let duplicateListingsCollapsed = 0;
  let disputedCount = 0;

  for (const entries of grouped.values()) {
    const sorted = [...entries].sort((a, b) => a.labeledAt.localeCompare(b.labeledAt));
    duplicateListingsCollapsed += Math.max(
      0,
      new Set(sorted.map((e) => e.itemId)).size - 1,
    );
    const byAnnotator = new Map<string, TruthLabelInput>();
    for (const e of sorted) {
      if (byAnnotator.has(e.annotatorId)) duplicateLabelsCollapsed += 1;
      byAnnotator.set(e.annotatorId, e);
    }
    const perAnnotator = [...byAnnotator.values()];
    const distinctVals = new Set(
      perAnnotator.map((e) => e.groundTruthValue ?? "__NULL__"),
    );
    const disputed = perAnnotator.length >= 2 && distinctVals.size > 1;
    if (disputed) disputedCount += 1;
    const latest = sorted[sorted.length - 1]!;
    consolidated.push({
      physicalUnitGroupId: latest.physicalUnitGroupId,
      productModelKey: latest.productModelKey ?? null,
      sourceKey: latest.sourceKey,
      field: latest.field,
      isCorrect: disputed ? null : latest.predictedValue === latest.groundTruthValue,
      disputed,
    });
  }

  // Partition into dev / val / frozen (50/25/25)
  const splitMap = new Map<string, "dev" | "val" | "frozen">();
  const dev: typeof consolidated = [];
  const val: typeof consolidated = [];
  const frozen: typeof consolidated = [];

  for (const rec of consolidated) {
    const gKey =
      isolateByProductModel && rec.productModelKey
        ? `model:${rec.productModelKey}`
        : `unit:${rec.physicalUnitGroupId}`;
    let sp = splitMap.get(gKey);
    if (!sp) {
      const r = hashUnit(`k14:${rec.sourceKey}:${gKey}`);
      sp = r < 0.5 ? "dev" : r < 0.75 ? "val" : "frozen";
      splitMap.set(gKey, sp);
    }
    if (sp === "dev") dev.push(rec);
    else if (sp === "val") val.push(rec);
    else frozen.push(rec);
  }

  const frozenUnitSet = new Set(frozen.map((r) => r.physicalUnitGroupId));
  const nonFrozenUnits = [...dev, ...val].map((r) => r.physicalUnitGroupId);
  const physicalClusterLeakCount = nonFrozenUnits.filter((u) =>
    frozenUnitSet.has(u),
  ).length;
  const nonFrozenModels = new Set(
    [...dev, ...val]
      .map((r) => r.productModelKey)
      .filter((k): k is string => Boolean(k)),
  );
  const frozenModels = new Set(
    frozen.map((r) => r.productModelKey).filter((k): k is string => Boolean(k)),
  );
  const sameModelOverlapCount = [...frozenModels].filter((k) =>
    nonFrozenModels.has(k),
  ).length;

  const fields = [...new Set(consolidated.map((r) => r.field))].sort();
  const fieldConfidenceBounds =
    fields.length > 0
      ? fields.map((field) => {
          const rows = frozen.filter((r) => r.field === field && r.isCorrect !== null);
          return oneSidedBound(
            field,
            rows.filter((r) => r.isCorrect === true).length,
            rows.length,
            0.95,
            field === "auto_link" ? 0.995 : 0.98,
          );
        })
      : [oneSidedBound("version", 0, 0, 0.95, 0.98)];

  // Candidate pool evaluation at asOf
  const poolRecords: CandidatePoolRecord[] = params.explicitPool ?? [];
  const visiblePool = poolRecords.filter(
    (c) => Date.parse(c.detectedAt) <= asOf.getTime(),
  );
  const shown = visiblePool.filter((c) => c.poolDisposition === "shown_top_k");
  const rejected = visiblePool.filter((c) => c.poolDisposition !== "shown_top_k");
  const auditedShown = shown.filter((c) => c.audited && c.humanConfirmedGood !== null);
  const auditedRejected = rejected.filter(
    (c) => c.audited && c.humanConfirmedGood !== null,
  );
  const highScoreOnlyBiasDetected =
    rejected.length > 0 && auditedRejected.length === 0;

  const candidatePool =
    visiblePool.length === 0
      ? {
          status: "no_candidates" as const,
          totalPoolCandidates: 0,
          shownCount: 0,
          rejectedOrBelowCutoffCount: 0,
          highScoreOnlyBiasDetected: false,
          naivePrecision: null as number | null,
        }
      : {
          status: highScoreOnlyBiasDetected
            ? ("biased_sampling" as const)
            : ("ready" as const),
          totalPoolCandidates: visiblePool.length,
          shownCount: shown.length,
          rejectedOrBelowCutoffCount: rejected.length,
          highScoreOnlyBiasDetected,
          naivePrecision:
            auditedShown.length > 0
              ? auditedShown.filter((c) => c.humanConfirmedGood === true).length /
                auditedShown.length
              : null,
        };

  // Batch realization (unsold batches NEVER count revenue)
  const evalBatches = (windowDays: 30 | 60 | 90) => {
    const cutoff = asOf.getTime() - windowDays * 86_400_000;
    const seen = new Set<string>();
    let realizedRevenueJpy = 0;
    let realizedCogsJpy = 0;
    let unsoldCapitalTiedUpJpy = 0;
    let unsoldAskingPriceExcludedFromRevenueJpy = 0;
    for (const b of params.explicitBatches ?? []) {
      const ms = Date.parse(b.purchasedAt);
      if (ms < cutoff || ms > asOf.getTime() || seen.has(b.batchId)) continue;
      seen.add(b.batchId);
      if (b.soldQuantity <= 0) {
        unsoldCapitalTiedUpJpy += b.purchaseCostJpy;
        unsoldAskingPriceExcludedFromRevenueJpy += b.unsoldAskingPriceJpy ?? 0;
      } else {
        const unitCost =
          b.initialQuantity > 0
            ? b.purchaseCostJpy / b.initialQuantity
            : b.purchaseCostJpy;
        const cogs = Math.round(unitCost * b.soldQuantity);
        realizedRevenueJpy += Math.max(0, b.realizedSalesJpy);
        realizedCogsJpy += cogs;
        unsoldCapitalTiedUpJpy += Math.max(0, b.purchaseCostJpy - cogs);
      }
    }
    return {
      windowDays,
      realizedRevenueJpy,
      realizedContributionJpy: realizedRevenueJpy - realizedCogsJpy,
      unsoldCapitalTiedUpJpy,
      unsoldAskingPriceExcludedFromRevenueJpy,
    };
  };

  return {
    contractVersion: "k14-v1" as const,
    asOf: asOf.toISOString(),
    labelConsolidation: {
      totalRawLabels: rawLabels.length,
      effectiveClusterFieldUnits: consolidated.length,
      duplicateLabelsCollapsed,
      duplicateListingsCollapsed,
      disputedCount,
    },
    partition: {
      devCount: dev.length,
      valCount: val.length,
      frozenCount: frozen.length,
      physicalClusterLeakCount,
      sameModelOverlapCount,
      isolatedByProductModel: isolateByProductModel,
      frozenIsolationVerified:
        physicalClusterLeakCount === 0 &&
        (!isolateByProductModel || sameModelOverlapCount === 0),
    },
    fieldConfidenceBounds,
    candidatePool,
    humanMinutes: {
      totalHumanMinutes: Math.round(rawLabels.length * 0.75 * 100) / 100,
      validCandidatesPerHour:
        rawLabels.length > 0
          ? Math.round(
              (consolidated.length / ((rawLabels.length * 0.75) / 60)) * 100,
            ) / 100
          : null,
    },
    batchRealization: {
      days30: evalBatches(30),
      days60: evalBatches(60),
      days90: evalBatches(90),
    },
  };
}

export function runBlindTopKEvaluation(params: {
  packetId: string;
  asOf: string;
  board: "japan_value" | "resale_candidate";
  targetTopK?: number;
  baselineTopK: readonly StrategyCandidateEntry[];
  challengerTopK: readonly StrategyCandidateEntry[];
  grades?: Record<string, "approved" | "rejected" | "unreviewed">;
}) {
  const targetTopK = params.targetTopK ?? 20;
  const merged = new Map<
    string,
    {
      itemId: string;
      physicalUnitGroupId: string;
      titleRaw: string;
      inBaseline: boolean;
      inChallenger: boolean;
    }
  >();
  for (const e of params.baselineTopK.slice(0, targetTopK)) {
    merged.set(e.physicalUnitGroupId, {
      itemId: e.itemId,
      physicalUnitGroupId: e.physicalUnitGroupId,
      titleRaw: e.titleRaw,
      inBaseline: true,
      inChallenger: false,
    });
  }
  for (const e of params.challengerTopK.slice(0, targetTopK)) {
    const prev = merged.get(e.physicalUnitGroupId);
    if (prev) prev.inChallenger = true;
    else {
      merged.set(e.physicalUnitGroupId, {
        itemId: e.itemId,
        physicalUnitGroupId: e.physicalUnitGroupId,
        titleRaw: e.titleRaw,
        inBaseline: false,
        inChallenger: true,
      });
    }
  }
  const items = [...merged.values()].map((e, idx) => ({
    blindId: `blind_${idx + 1}`,
    itemId: e.itemId,
    physicalUnitGroupId: e.physicalUnitGroupId,
    titleRaw: e.titleRaw,
    inBaseline: e.inBaseline,
    inChallenger: e.inChallenger,
  }));

  const summarize = (which: "baseline" | "challenger") => {
    let reviewed = 0;
    let approved = 0;
    for (const it of items) {
      const member = which === "baseline" ? it.inBaseline : it.inChallenger;
      if (!member) continue;
      const g = params.grades?.[it.blindId] ?? "unreviewed";
      if (g !== "unreviewed") {
        reviewed += 1;
        if (g === "approved") approved += 1;
      }
    }
    return {
      reviewedCount: reviewed,
      approvedCount: approved,
      hitRate: reviewed > 0 ? approved / reviewed : null,
    };
  };

  return {
    packet: {
      packetId: params.packetId,
      asOf: params.asOf,
      board: params.board,
      strategyHidden: true as const,
      items: items.map(({ blindId, itemId, physicalUnitGroupId, titleRaw }) => ({
        blindId,
        itemId,
        physicalUnitGroupId,
        titleRaw,
      })),
    },
    scored: params.grades
      ? {
          baseline: summarize("baseline"),
          challenger: summarize("challenger"),
        }
      : null,
  };
}
