// K15 Shared Contracts & Local Engines for API (apps/api only depends on
// @tokusatsu/shared + @tokusatsu/db, keeping package.json & pnpm-lock.yaml untouched).
// Mirrors packages/product-dictionary/src/rule-experiments.ts and
// services/product-intelligence/src/local-diagnostics.service.ts with 0 MegaSeek calls.

import { createHash } from "node:crypto";

export type RuleExperimentSwitches = {
  enabled: boolean;
  shadowMode: boolean;
  autoRollbackEnabled: boolean;
  maxRegressionFpRate: number;
  maxUnknownSpikeRate: number;
};

function parseBoolEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: boolean,
): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === "true" || raw === "1" || raw === "on") return true;
  if (raw === "false" || raw === "0" || raw === "off") return false;
  return fallback;
}

function parseFloatEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function ruleExperimentSwitchesFromEnv(
  env: Record<string, string | undefined> = process.env,
): RuleExperimentSwitches {
  return {
    enabled: parseBoolEnv(env, "RULE_EXPERIMENTS_ENABLED", true),
    shadowMode: parseBoolEnv(env, "RULE_EXPERIMENTS_SHADOW", false),
    autoRollbackEnabled: parseBoolEnv(env, "RULE_AUTO_ROLLBACK_ENABLED", true),
    maxRegressionFpRate: parseFloatEnv(env, "RULE_MAX_REGRESSION_FP_RATE", 0.02),
    maxUnknownSpikeRate: parseFloatEnv(env, "RULE_MAX_UNKNOWN_SPIKE_RATE", 0.05),
  };
}

function normalizeRuleText(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("ja-JP")
    .replace(/[\s\u3000_・･/|【】「」『』()（）[\]［］]+/g, " ")
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export type SafeRuleOperator =
  | { op: "exact_term"; term: string }
  | { op: "exclude_term"; term: string }
  | { op: "co_occur"; termA: string; termB: string }
  | {
      op: "numeric_range";
      field: "priceCurrent" | "quantityEst" | "imageCount";
      min?: number | null;
      max?: number | null;
    };

export type RuleLifecycleStatus =
  | "candidate"
  | "shadow"
  | "awaiting_human_approval"
  | "rejected_by_eval"
  | "approved"
  | "rolled_back";

export type CanaryStagePercent = 0 | 5 | 25 | 100;

export interface RuleRevocationRecord {
  revokedAt: string;
  trigger: "auto_regression_rollback" | "manual_human_revoke";
  actor: string;
  reason: string;
  previousCanaryPercent: CanaryStagePercent;
  metricsSnapshot?: Record<string, number | null>;
}

export interface RuleExampleSample {
  sampleId: string;
  physicalUnitGroupId: string;
  sourceKey: string;
  text: string;
  priceCurrent?: number | null;
  quantityEst?: number | null;
  imageCount?: number | null;
  expectedMatch: boolean;
  category: "positive" | "counter_example" | "insufficient_evidence";
}

export interface RuleOfflineEvalDiff {
  evaluatedAt: string;
  splitUsed: "val" | "frozen";
  affectedHistoricalCount: number;
  baselinePrecision: number | null;
  candidatePrecision: number | null;
  baselineRecall: number | null;
  candidateRecall: number | null;
  counterExampleFalsePositives: number;
  unknownRateDelta: number;
  passed: boolean;
  eliminationReasons: string[];
}

export interface DeclarativeCandidateRule {
  ruleId: string;
  version: number;
  name: string;
  targetField: string;
  targetValue: string;
  applicableSources: string[];
  operators: SafeRuleOperator[];
  positiveExamples: RuleExampleSample[];
  counterExamples: RuleExampleSample[];
  insufficientEvidenceExamples: RuleExampleSample[];
  status: RuleLifecycleStatus;
  canaryPercent: CanaryStagePercent;
  createdAt: string;
  approvedBy?: string | null;
  approvedAt?: string | null;
  offlineDiff?: RuleOfflineEvalDiff | null;
  revocationHistory: RuleRevocationRecord[];
}

export interface LocalErrorCaseInput {
  sampleId: string;
  physicalUnitGroupId: string;
  sourceKey: string;
  text: string;
  errorCode: string;
  targetField: string;
  expectedValue: string;
  humanReviewNote?: string | null;
  isCounterExample?: boolean;
  isInsufficientEvidence?: boolean;
}

export interface OfflineChallengeSample {
  sampleId: string;
  physicalUnitGroupId: string;
  sourceKey: string;
  text: string;
  priceCurrent?: number | null;
  quantityEst?: number | null;
  imageCount?: number | null;
  groundTruthMatch: boolean;
  baselinePredictedMatch: boolean;
  isCounterExample?: boolean;
  split: "dev" | "val" | "frozen";
}

const ALLOWED_OPS = new Set([
  "exact_term",
  "exclude_term",
  "co_occur",
  "numeric_range",
]);
const ALLOWED_FIELDS = new Set([
  "mainBody",
  "accessories",
  "edition_line",
  "shipping",
  "saleStructure",
  "riskFlag",
  "catalog_alias",
]);

const KNOWN_COUNTERS: Record<string, Array<{ term: string; exampleText: string }>> = {
  箱のみ: [
    { term: "箱のみ傷あり", exampleText: "CSM ファイズギア 箱のみ傷あり 本体美品" },
    { term: "箱のみスレ", exampleText: "DX ベルト 箱のみスレあり 中身未使用" },
  ],
  空箱: [{ term: "空箱ではありません", exampleText: "空箱ではありません 本体入り" }],
};

export function validateCandidateRuleSafety(
  rule: Partial<DeclarativeCandidateRule> & { operators?: unknown[] },
): { safe: boolean; violations: string[] } {
  const violations: string[] = [];
  if (!rule.targetField || !ALLOWED_FIELDS.has(rule.targetField)) {
    violations.push(`Unsupported targetField "${String(rule.targetField)}"`);
  }
  const ops = Array.isArray(rule.operators) ? rule.operators : [];
  if (ops.length === 0) violations.push("At least one safe operator is required");
  for (const op of ops) {
    const rec = op as Record<string, unknown>;
    if (!rec || typeof rec !== "object" || !ALLOWED_OPS.has(String(rec.op))) {
      violations.push(`Disallowed operator "${String(rec?.op)}"`);
      continue;
    }
    if ("regex" in rec || "pattern" in rec || "code" in rec) {
      violations.push("Executable regex/code fields are forbidden");
    }
  }
  if (!Array.isArray(rule.counterExamples) || rule.counterExamples.length === 0) {
    violations.push("At least one counter-example is required");
  }
  return { safe: violations.length === 0, violations };
}

export function evaluateDeclarativeRule(
  rule: DeclarativeCandidateRule,
  item: {
    itemId: string;
    sourceKey: string;
    text: string;
    priceCurrent?: number | null;
    quantityEst?: number | null;
    imageCount?: number | null;
  },
): boolean {
  if (
    rule.applicableSources.length > 0 &&
    !rule.applicableSources.includes(item.sourceKey)
  ) {
    return false;
  }
  const norm = normalizeRuleText(item.text);
  if (!norm) return false;

  let hasPositive = false;
  for (const op of rule.operators) {
    if (op.op === "exact_term") {
      hasPositive = true;
      const needle = normalizeRuleText(op.term);
      if (!needle || !norm.includes(needle)) return false;
    } else if (op.op === "exclude_term") {
      const excluded = normalizeRuleText(op.term);
      if (excluded && norm.includes(excluded)) return false;
    } else if (op.op === "co_occur") {
      hasPositive = true;
      const a = normalizeRuleText(op.termA);
      const b = normalizeRuleText(op.termB);
      if (!a || !b || !norm.includes(a) || !norm.includes(b)) return false;
    } else if (op.op === "numeric_range") {
      hasPositive = true;
      const v = item[op.field];
      if (typeof v !== "number" || !Number.isFinite(v)) return false;
      if (op.min != null && v < op.min) return false;
      if (op.max != null && v > op.max) return false;
    }
  }
  return hasPositive;
}

export function generateCandidateRuleProposalsLocally(params: {
  errorCases: readonly LocalErrorCaseInput[];
  minClusterSize?: number;
  now?: Date;
}): DeclarativeCandidateRule[] {
  const now = params.now ?? new Date();
  const minClusterSize = params.minClusterSize ?? 2;
  const phrases = [
    "箱のみ",
    "空箱",
    "本体なし",
    "動作未確認",
    "バラ売り不可",
    "ジャンク",
    "パーツのみ",
    "説明書のみ",
  ];
  const clusters = new Map<
    string,
    {
      targetField: string;
      targetValue: string;
      phrase: string;
      sources: Set<string>;
      positives: LocalErrorCaseInput[];
      counters: LocalErrorCaseInput[];
      insufficient: LocalErrorCaseInput[];
    }
  >();

  for (const c of params.errorCases) {
    const phrase = phrases.find((p) => c.text.includes(p));
    if (!phrase) continue;
    const key = `${c.targetField}::${c.expectedValue}::${phrase}`;
    const cluster = clusters.get(key) ?? {
      targetField: c.targetField,
      targetValue: c.expectedValue,
      phrase,
      sources: new Set<string>(),
      positives: [],
      counters: [],
      insufficient: [],
    };
    cluster.sources.add(c.sourceKey);
    if (c.isInsufficientEvidence) cluster.insufficient.push(c);
    else if (c.isCounterExample) cluster.counters.push(c);
    else cluster.positives.push(c);
    clusters.set(key, cluster);
  }

  const proposals: DeclarativeCandidateRule[] = [];
  for (const cluster of clusters.values()) {
    if (cluster.positives.length < minClusterSize) continue;
    const operators: SafeRuleOperator[] = [
      { op: "exact_term", term: cluster.phrase },
    ];
    const counters: RuleExampleSample[] = cluster.counters.map((c) => ({
      sampleId: c.sampleId,
      physicalUnitGroupId: c.physicalUnitGroupId,
      sourceKey: c.sourceKey,
      text: c.text,
      expectedMatch: false,
      category: "counter_example",
    }));
    for (const ex of KNOWN_COUNTERS[cluster.phrase] ?? []) {
      operators.push({ op: "exclude_term", term: ex.term });
      if (!counters.some((c) => c.text.includes(ex.term))) {
        counters.push({
          sampleId: `auto_counter_${ex.term}`,
          physicalUnitGroupId: `auto_counter_${ex.term}`,
          sourceKey: [...cluster.sources][0] ?? "mercari",
          text: ex.exampleText,
          expectedMatch: false,
          category: "counter_example",
        });
      }
    }
    if (counters.length === 0) {
      operators.push({ op: "exclude_term", term: `${cluster.phrase}ではなく` });
      counters.push({
        sampleId: `auto_counter_${cluster.phrase}`,
        physicalUnitGroupId: `auto_counter_${cluster.phrase}`,
        sourceKey: [...cluster.sources][0] ?? "mercari",
        text: `${cluster.phrase}ではなく本体完品`,
        expectedMatch: false,
        category: "counter_example",
      });
    }
    const ruleId = `rule_${createHash("sha256")
      .update(`${cluster.targetField}:${cluster.targetValue}:${cluster.phrase}`)
      .digest("hex")
      .slice(0, 10)}`;
    proposals.push({
      ruleId,
      version: 1,
      name: `${cluster.phrase} -> ${cluster.targetField}:${cluster.targetValue}`,
      targetField: cluster.targetField,
      targetValue: cluster.targetValue,
      applicableSources: [...cluster.sources].sort(),
      operators,
      positiveExamples: cluster.positives.map((c) => ({
        sampleId: c.sampleId,
        physicalUnitGroupId: c.physicalUnitGroupId,
        sourceKey: c.sourceKey,
        text: c.text,
        expectedMatch: true,
        category: "positive",
      })),
      counterExamples: counters,
      insufficientEvidenceExamples:
        cluster.insufficient.length > 0
          ? cluster.insufficient.map((c) => ({
              sampleId: c.sampleId,
              physicalUnitGroupId: c.physicalUnitGroupId,
              sourceKey: c.sourceKey,
              text: c.text,
              expectedMatch: false,
              category: "insufficient_evidence",
            }))
          : [
              {
                sampleId: `auto_insuff_${cluster.phrase}`,
                physicalUnitGroupId: `auto_insuff_${cluster.phrase}`,
                sourceKey: [...cluster.sources][0] ?? "mercari",
                text: "画像のものが全てです。",
                expectedMatch: false,
                category: "insufficient_evidence",
              },
            ],
      status: "candidate",
      canaryPercent: 0,
      createdAt: now.toISOString(),
      revocationHistory: [],
    });
  }
  return proposals;
}

export function evaluateCandidateRuleOffline(params: {
  rule: DeclarativeCandidateRule;
  samples: readonly OfflineChallengeSample[];
  splitToUse?: "val" | "frozen";
  unknownRateDelta?: number;
  now?: Date;
}): DeclarativeCandidateRule {
  const now = params.now ?? new Date();
  const splitToUse = params.splitToUse ?? "val";
  const safety = validateCandidateRuleSafety(params.rule);
  const evalRows = params.samples.filter((s) => s.split === splitToUse);
  const eliminationReasons = [...safety.violations];

  let baseTp = 0;
  let baseFp = 0;
  let baseFn = 0;
  let candTp = 0;
  let candFp = 0;
  let candFn = 0;
  let affectedHistoricalCount = 0;
  let counterExampleFalsePositives = 0;

  for (const ce of [
    ...params.rule.counterExamples,
    ...params.rule.insufficientEvidenceExamples,
  ]) {
    if (
      evaluateDeclarativeRule(params.rule, {
        itemId: ce.sampleId,
        sourceKey: ce.sourceKey,
        text: ce.text,
      })
    ) {
      counterExampleFalsePositives += 1;
    }
  }

  for (const row of evalRows) {
    const hit = evaluateDeclarativeRule(params.rule, {
      itemId: row.sampleId,
      sourceKey: row.sourceKey,
      text: row.text,
    });
    const candPred = row.baselinePredictedMatch || hit;
    if (candPred !== row.baselinePredictedMatch) affectedHistoricalCount += 1;
    if (row.isCounterExample && hit) counterExampleFalsePositives += 1;
    if (row.baselinePredictedMatch && row.groundTruthMatch) baseTp += 1;
    else if (row.baselinePredictedMatch && !row.groundTruthMatch) baseFp += 1;
    else if (!row.baselinePredictedMatch && row.groundTruthMatch) baseFn += 1;
    if (candPred && row.groundTruthMatch) candTp += 1;
    else if (candPred && !row.groundTruthMatch) candFp += 1;
    else if (!candPred && row.groundTruthMatch) candFn += 1;
  }

  const baselinePrecision = baseTp + baseFp > 0 ? baseTp / (baseTp + baseFp) : null;
  const candidatePrecision = candTp + candFp > 0 ? candTp / (candTp + candFp) : null;
  const baselineRecall = baseTp + baseFn > 0 ? baseTp / (baseTp + baseFn) : null;
  const candidateRecall = candTp + candFn > 0 ? candTp / (candTp + candFn) : null;
  const unknownRateDelta = params.unknownRateDelta ?? 0;

  if (counterExampleFalsePositives > 0) {
    eliminationReasons.push(`反例误报 ${counterExampleFalsePositives} 次，自动淘汰`);
  }
  if (
    baselinePrecision !== null &&
    candidatePrecision !== null &&
    candidatePrecision < baselinePrecision
  ) {
    eliminationReasons.push("精确率倒退，自动淘汰");
  }
  if (evalRows.length === 0) {
    eliminationReasons.push("验证集为空");
  } else if (candTp <= baseTp && candFp >= baseFp) {
    eliminationReasons.push("无净增益，自动淘汰");
  }

  const passed = eliminationReasons.length === 0;
  return {
    ...params.rule,
    offlineDiff: {
      evaluatedAt: now.toISOString(),
      splitUsed: splitToUse,
      affectedHistoricalCount,
      baselinePrecision,
      candidatePrecision,
      baselineRecall,
      candidateRecall,
      counterExampleFalsePositives,
      unknownRateDelta,
      passed,
      eliminationReasons,
    },
    status: passed ? "awaiting_human_approval" : "rejected_by_eval",
    canaryPercent: 0,
  };
}

export function approveRuleForCanary(
  rule: DeclarativeCandidateRule,
  params: { approvedBy: string; now?: Date },
): DeclarativeCandidateRule {
  if (rule.status !== "awaiting_human_approval") {
    throw new Error(`Rule ${rule.ruleId} must be awaiting_human_approval`);
  }
  return {
    ...rule,
    status: "approved",
    canaryPercent: 5,
    approvedBy: params.approvedBy,
    approvedAt: (params.now ?? new Date()).toISOString(),
  };
}

export function evaluateCanaryAndAutoRollback(
  rule: DeclarativeCandidateRule,
  liveMetrics: {
    sampleCount: number;
    falsePositiveRate: number;
    counterExampleHits: number;
    unknownRateSpike: number;
  },
  options: { switches?: RuleExperimentSwitches; now?: Date } = {},
): {
  rule: DeclarativeCandidateRule;
  action: "rolled_back" | "promoted" | "hold";
  reason: string;
} {
  const switches = options.switches ?? ruleExperimentSwitchesFromEnv();
  const now = options.now ?? new Date();
  if (rule.status !== "approved") {
    return { rule, action: "hold", reason: `状态 ${rule.status}` };
  }
  const regressed =
    liveMetrics.counterExampleHits > 0 ||
    liveMetrics.falsePositiveRate > switches.maxRegressionFpRate ||
    liveMetrics.unknownRateSpike > switches.maxUnknownSpikeRate;
  if (regressed && switches.autoRollbackEnabled) {
    const reason = "灰度指标回归，触发自动回退";
    return {
      rule: {
        ...rule,
        status: "rolled_back",
        canaryPercent: 0,
        revocationHistory: [
          ...rule.revocationHistory,
          {
            revokedAt: now.toISOString(),
            trigger: "auto_regression_rollback",
            actor: "system_regression_guard",
            reason,
            previousCanaryPercent: rule.canaryPercent,
            metricsSnapshot: liveMetrics,
          },
        ],
      },
      action: "rolled_back",
      reason,
    };
  }
  if (liveMetrics.sampleCount < 20) {
    return { rule, action: "hold", reason: "灰度样本不足 20" };
  }
  const nextStage: CanaryStagePercent =
    rule.canaryPercent === 5 ? 25 : rule.canaryPercent === 25 ? 100 : 100;
  return {
    rule: { ...rule, canaryPercent: nextStage },
    action: nextStage !== rule.canaryPercent ? "promoted" : "hold",
    reason: `灰度推进至 ${nextStage}%`,
  };
}

export function revokeRuleManually(
  rule: DeclarativeCandidateRule,
  params: { revokedBy: string; reason: string; now?: Date },
): DeclarativeCandidateRule {
  return {
    ...rule,
    status: "rolled_back",
    canaryPercent: 0,
    revocationHistory: [
      ...rule.revocationHistory,
      {
        revokedAt: (params.now ?? new Date()).toISOString(),
        trigger: "manual_human_revoke",
        actor: params.revokedBy,
        reason: params.reason,
        previousCanaryPercent: rule.canaryPercent,
      },
    ],
  };
}

export function applyLiveAndShadowRules(
  item: { itemId: string; sourceKey: string; text: string },
  rules: readonly DeclarativeCandidateRule[],
  switches: RuleExperimentSwitches = ruleExperimentSwitchesFromEnv(),
): {
  liveMatches: Array<{ ruleId: string; targetField: string; targetValue: string }>;
  shadowMatches: Array<{
    ruleId: string;
    status: RuleLifecycleStatus;
    targetField: string;
    targetValue: string;
  }>;
} {
  if (!switches.enabled) return { liveMatches: [], shadowMatches: [] };
  const liveMatches: Array<{
    ruleId: string;
    targetField: string;
    targetValue: string;
  }> = [];
  const shadowMatches: Array<{
    ruleId: string;
    status: RuleLifecycleStatus;
    targetField: string;
    targetValue: string;
  }> = [];
  for (const rule of rules) {
    if (!evaluateDeclarativeRule(rule, item)) continue;
    const bucket =
      (createHash("sha256")
        .update(`${rule.ruleId}:${item.itemId}`)
        .digest()
        .readUInt32BE(0) %
        10000) /
      100;
    const live =
      !switches.shadowMode &&
      rule.status === "approved" &&
      rule.canaryPercent > 0 &&
      bucket < rule.canaryPercent;
    if (live) {
      liveMatches.push({
        ruleId: rule.ruleId,
        targetField: rule.targetField,
        targetValue: rule.targetValue,
      });
    } else {
      shadowMatches.push({
        ruleId: rule.ruleId,
        status: rule.status,
        targetField: rule.targetField,
        targetValue: rule.targetValue,
      });
    }
  }
  return { liveMatches, shadowMatches };
}

// --- Local Crawler Diagnostics (0 MegaSeek calls) ---

export type CrawlerDiagnosticCause =
  | "healthy"
  | "page_structure_change"
  | "single_channel_outage"
  | "access_restricted"
  | "demand_or_supply_shift";

export interface SourceCrawlTelemetryInput {
  sourceKey: string;
  displayName?: string;
  enabled: boolean;
  totalJobs: number;
  failedJobs: number;
  http200Count: number;
  http403Or429Count: number;
  http5xxOrTimeoutCount: number;
  parseFailureCount: number;
  fieldMissingRate: number;
  baselineFieldMissingRate: number;
  candidatesFetched: number;
  baselineCandidatesFetched: number;
}

export function diagnoseCrawlerSourcesLocally(
  telemetry: readonly SourceCrawlTelemetryInput[],
  now: Date = new Date(),
) {
  const prelim = telemetry.map((src) => {
    const total = Math.max(0, src.totalJobs);
    const failureRate = total > 0 ? src.failedJobs / total : 0;
    const accessRestrictedRate = total > 0 ? src.http403Or429Count / total : 0;
    const networkOutageRate = total > 0 ? src.http5xxOrTimeoutCount / total : 0;
    const parseDenom = Math.max(src.http200Count, src.candidatesFetched, 1);
    const parseFailureRate =
      src.http200Count > 0 || src.parseFailureCount > 0
        ? src.parseFailureCount / parseDenom
        : 0;
    const fieldMissingDelta =
      src.fieldMissingRate - src.baselineFieldMissingRate;
    const candidateVolumeRatio =
      src.baselineCandidatesFetched > 0
        ? src.candidatesFetched / src.baselineCandidatesFetched
        : null;
    return {
      src,
      failureRate,
      accessRestrictedRate,
      networkOutageRate,
      parseFailureRate,
      fieldMissingDelta,
      candidateVolumeRatio,
    };
  });

  const sources = prelim.map((p) => {
    const { src } = p;
    const displayName = src.displayName ?? src.sourceKey;
    let cause: CrawlerDiagnosticCause = "healthy";
    let shouldAutoPauseRecommendation = false;
    let summary = `${displayName} 抓取与解析正常`;

    if (p.accessRestrictedRate >= 0.25) {
      cause = "access_restricted";
      shouldAutoPauseRecommendation = true;
      summary = `${displayName} 访问受限 (403/429)，建议降频或暂停，禁止绕过`;
    } else if (
      src.http200Count > 0 &&
      (p.parseFailureRate >= 0.2 || p.fieldMissingDelta >= 0.15)
    ) {
      cause = "page_structure_change";
      shouldAutoPauseRecommendation = true;
      summary = `${displayName} 页面结构变化 (解析失败率 ${(p.parseFailureRate * 100).toFixed(0)}%)，建议暂停并离线回放修复`;
    } else if (p.networkOutageRate >= 0.3 || p.failureRate >= 0.4) {
      cause = "single_channel_outage";
      shouldAutoPauseRecommendation = true;
      summary = `${displayName} 单渠道故障，建议仅暂停该渠道`;
    } else if (p.candidateVolumeRatio !== null && p.candidateVolumeRatio < 0.6) {
      cause = "demand_or_supply_shift";
      summary = `${displayName} 抓取正常，仅市场供给波动`;
    }

    return {
      sourceKey: src.sourceKey,
      displayName,
      enabled: src.enabled,
      cause,
      shouldAutoPauseRecommendation,
      summary,
      metrics: {
        failureRate: Math.round(p.failureRate * 10000) / 10000,
        parseFailureRate: Math.round(p.parseFailureRate * 10000) / 10000,
        accessRestrictedRate: Math.round(p.accessRestrictedRate * 10000) / 10000,
        networkOutageRate: Math.round(p.networkOutageRate * 10000) / 10000,
        fieldMissingDelta: Math.round(p.fieldMissingDelta * 10000) / 10000,
        candidateVolumeRatio:
          p.candidateVolumeRatio !== null
            ? Math.round(p.candidateVolumeRatio * 10000) / 10000
            : null,
      },
    };
  });

  return {
    contractVersion: "k15-diag-v1" as const,
    generatedAt: now.toISOString(),
    megaseekCalls: 0 as const,
    localOnly: true as const,
    autoMergeMainAllowed: false as const,
    healthySourceCount: sources.filter((s) => s.cause === "healthy").length,
    degradedSourceCount: sources.filter(
      (s) => s.cause !== "healthy" && s.cause !== "demand_or_supply_shift",
    ).length,
    sources,
  };
}
