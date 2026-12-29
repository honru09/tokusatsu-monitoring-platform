// K15: Local Rule Experiments, Safe Declarative Operators, Counter-Examples,
// Offline Challenge Elimination, Human-Approved Canary Rollout, Auto-Rollback,
// and Strict Zero-Egress Guard for Labels/Diagnostics.
//
// Hard guarantees:
// - Rules may ONLY use predefined safe operators (exact_term, exclude_term,
//   co_occur, numeric_range). Arbitrary executable regexes or code/permission/
//   cost/publish mutations are rejected.
// - Human error labels, internal notes, logs, and code diffs NEVER leave the
//   local environment (0 calls to MegaSeek).
// - Worse / false-positive candidate rules are automatically eliminated in
//   offline evaluation.
// - Unapproved rules NEVER affect live traffic (shadow-only until human approval).
// - Approved rules roll out in stages (5% -> 25% -> 100%) and automatically
//   roll back on regression with a durable revocation record.

import { createHash } from "node:crypto";
import { normalizeCatalogText } from "./index.js";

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
    shadowMode: parseBoolEnv(env, "RULE_EXPERIMENTS_SHADOW", true),
    autoRollbackEnabled: parseBoolEnv(env, "RULE_AUTO_ROLLBACK_ENABLED", true),
    maxRegressionFpRate: parseFloatEnv(env, "RULE_MAX_REGRESSION_FP_RATE", 0.02),
    maxUnknownSpikeRate: parseFloatEnv(env, "RULE_MAX_UNKNOWN_SPIKE_RATE", 0.05),
  };
}

// --- Restricted Safe Declarative Operator DSL ---

export type SafeRuleOperator =
  | {
      op: "exact_term";
      term: string;
    }
  | {
      op: "exclude_term";
      term: string;
    }
  | {
      op: "co_occur";
      termA: string;
      termB: string;
    }
  | {
      op: "numeric_range";
      field: "priceCurrent" | "quantityEst" | "imageCount";
      min?: number | null;
      max?: number | null;
    };

export const ALLOWED_RULE_OPERATORS = new Set([
  "exact_term",
  "exclude_term",
  "co_occur",
  "numeric_range",
]);

export const ALLOWED_RULE_TARGET_FIELDS = new Set([
  "mainBody",
  "accessories",
  "edition_line",
  "shipping",
  "saleStructure",
  "riskFlag",
  "catalog_alias",
]);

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
  applicableSources: string[]; // empty = all sources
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

export interface RuleEvaluationItemInput {
  itemId: string;
  sourceKey: string;
  text: string;
  priceCurrent?: number | null;
  quantityEst?: number | null;
  imageCount?: number | null;
}

export function validateCandidateRuleSafety(
  rule: Partial<DeclarativeCandidateRule> & { operators?: unknown[] },
): { safe: boolean; violations: string[] } {
  const violations: string[] = [];
  if (!rule.targetField || !ALLOWED_RULE_TARGET_FIELDS.has(rule.targetField)) {
    violations.push(
      `Forbidden or unsupported targetField "${String(rule.targetField)}" (rules cannot alter permissions, costs, thresholds, or publishing)`,
    );
  }
  const ops = Array.isArray(rule.operators) ? rule.operators : [];
  if (ops.length === 0) {
    violations.push("Rule must define at least one safe operator");
  }
  for (const op of ops) {
    const rec = op as Record<string, unknown>;
    if (!rec || typeof rec !== "object" || !ALLOWED_RULE_OPERATORS.has(String(rec.op))) {
      violations.push(
        `Disallowed operator "${String(rec?.op)}" (arbitrary regex or executable code is forbidden)`,
      );
      continue;
    }
    if ("regex" in rec || "pattern" in rec || "code" in rec) {
      violations.push("Executable regex/code fields are forbidden in candidate rules");
    }
    if (
      (rec.op === "exact_term" || rec.op === "exclude_term") &&
      (typeof rec.term !== "string" || rec.term.trim().length < 2)
    ) {
      violations.push(`${rec.op} requires a non-empty term of length >= 2`);
    }
    if (
      rec.op === "co_occur" &&
      (typeof rec.termA !== "string" ||
        typeof rec.termB !== "string" ||
        rec.termA.trim().length < 2 ||
        rec.termB.trim().length < 2)
    ) {
      violations.push("co_occur requires two terms of length >= 2");
    }
  }
  if (!Array.isArray(rule.counterExamples) || rule.counterExamples.length === 0) {
    violations.push("Rule proposal must include at least one counter-example");
  }
  return { safe: violations.length === 0, violations };
}

export function evaluateDeclarativeRule(
  rule: DeclarativeCandidateRule,
  item: RuleEvaluationItemInput,
): boolean {
  if (
    rule.applicableSources.length > 0 &&
    !rule.applicableSources.includes(item.sourceKey)
  ) {
    return false;
  }
  const norm = normalizeCatalogText(item.text);
  if (!norm) return false;

  let hasPositiveCondition = false;
  for (const op of rule.operators) {
    if (op.op === "exact_term") {
      hasPositiveCondition = true;
      const needle = normalizeCatalogText(op.term);
      if (!needle || !norm.includes(needle)) return false;
    } else if (op.op === "exclude_term") {
      const excluded = normalizeCatalogText(op.term);
      if (excluded && norm.includes(excluded)) return false;
    } else if (op.op === "co_occur") {
      hasPositiveCondition = true;
      const a = normalizeCatalogText(op.termA);
      const b = normalizeCatalogText(op.termB);
      if (!a || !b || !norm.includes(a) || !norm.includes(b)) return false;
    } else if (op.op === "numeric_range") {
      hasPositiveCondition = true;
      const value = item[op.field];
      if (typeof value !== "number" || !Number.isFinite(value)) return false;
      if (op.min != null && value < op.min) return false;
      if (op.max != null && value > op.max) return false;
    }
  }
  return hasPositiveCondition;
}

// --- Local Error Clustering -> Candidate Rule + Counter-Example Generator ---

export interface LocalErrorCaseInput {
  sampleId: string;
  physicalUnitGroupId: string;
  sourceKey: string;
  text: string;
  errorCode: string;
  targetField: string;
  expectedValue: string;
  /** Internal human review label/reason — strictly local, NEVER sent to MegaSeek! */
  humanReviewNote?: string | null;
  isCounterExample?: boolean;
  isInsufficientEvidence?: boolean;
}

const KNOWN_NEGATIVE_COUNTER_PATTERNS: Record<
  string,
  Array<{ term: string; exampleText: string }>
> = {
  箱のみ: [
    { term: "箱のみ傷あり", exampleText: "CSM ファイズギア 箱のみ傷あり 本体美品" },
    { term: "箱のみスレ", exampleText: "DX ベルト 箱のみスレあり 中身未使用" },
  ],
  空箱: [
    { term: "空箱ではありません", exampleText: "空箱ではありません 本体入り" },
  ],
};

/**
 * Generates structured candidate rule proposals 100% locally from clustered
 * error cases (0 MegaSeek egress). Automatically pairs positive triggers with
 * counter-examples and insufficient-evidence boundary cases.
 */
export function generateCandidateRuleProposalsLocally(params: {
  errorCases: readonly LocalErrorCaseInput[];
  historicalCorpus?: readonly RuleEvaluationItemInput[];
  minClusterSize?: number;
  now?: Date;
}): DeclarativeCandidateRule[] {
  const now = params.now ?? new Date();
  const minClusterSize = params.minClusterSize ?? 2;

  // Group positive error cases by (targetField, expectedValue, recurring phrase)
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

  const candidatePhrases = [
    "箱のみ",
    "空箱",
    "本体なし",
    "動作未確認",
    "バラ売り不可",
    "ジャンク",
    "パーツのみ",
    "説明書のみ",
  ];

  for (const c of params.errorCases) {
    const matchedPhrase = candidatePhrases.find((p) => c.text.includes(p));
    if (!matchedPhrase) continue;
    const key = `${c.targetField}::${c.expectedValue}::${matchedPhrase}`;
    const cluster = clusters.get(key) ?? {
      targetField: c.targetField,
      targetValue: c.expectedValue,
      phrase: matchedPhrase,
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
    const autoCounters: RuleExampleSample[] = cluster.counters.map((c) => ({
      sampleId: c.sampleId,
      physicalUnitGroupId: c.physicalUnitGroupId,
      sourceKey: c.sourceKey,
      text: c.text,
      expectedMatch: false,
      category: "counter_example",
    }));

    const knownExcludes = KNOWN_NEGATIVE_COUNTER_PATTERNS[cluster.phrase] ?? [];
    for (const ex of knownExcludes) {
      operators.push({ op: "exclude_term", term: ex.term });
      if (!autoCounters.some((c) => c.text.includes(ex.term))) {
        autoCounters.push({
          sampleId: `auto_counter_${ex.term}`,
          physicalUnitGroupId: `auto_counter_${ex.term}`,
          sourceKey: [...cluster.sources][0] ?? "mercari",
          text: ex.exampleText,
          expectedMatch: false,
          category: "counter_example",
        });
      }
    }
    if (autoCounters.length === 0) {
      autoCounters.push({
        sampleId: `auto_counter_neg_${cluster.phrase}`,
        physicalUnitGroupId: `auto_counter_neg_${cluster.phrase}`,
        sourceKey: [...cluster.sources][0] ?? "mercari",
        text: `${cluster.phrase}ではなく本体完品`,
        expectedMatch: false,
        category: "counter_example",
      });
      operators.push({ op: "exclude_term", term: `${cluster.phrase}ではなく` });
    }

    const insufficientExamples: RuleExampleSample[] =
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
              text: "画像のものが全てです。詳細は写真をご確認ください。",
              expectedMatch: false,
              category: "insufficient_evidence",
            },
          ];

    const ruleId = `rule_${createHash("sha256")
      .update(`${cluster.targetField}:${cluster.targetValue}:${cluster.phrase}`)
      .digest("hex")
      .slice(0, 10)}`;

    const rule: DeclarativeCandidateRule = {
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
      counterExamples: autoCounters,
      insufficientEvidenceExamples: insufficientExamples,
      status: "candidate",
      canaryPercent: 0,
      createdAt: now.toISOString(),
      revocationHistory: [],
    };

    if (params.historicalCorpus && params.historicalCorpus.length > 0) {
      const affected = params.historicalCorpus.filter((item) =>
        evaluateDeclarativeRule(rule, item),
      ).length;
      rule.offlineDiff = {
        evaluatedAt: now.toISOString(),
        splitUsed: "val",
        affectedHistoricalCount: affected,
        baselinePrecision: null,
        candidatePrecision: null,
        baselineRecall: null,
        candidateRecall: null,
        counterExampleFalsePositives: 0,
        unknownRateDelta: 0,
        passed: false,
        eliminationReasons: ["尚未完成离线对照评测"],
      };
    }

    proposals.push(rule);
  }

  return proposals;
}

// --- Offline Challenge: Automatically Eliminates Worse / False-Positive Rules ---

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
  const eliminationReasons: string[] = [...safety.violations];

  let baseTp = 0;
  let baseFp = 0;
  let baseFn = 0;
  let candTp = 0;
  let candFp = 0;
  let candFn = 0;
  let affectedHistoricalCount = 0;
  let counterExampleFalsePositives = 0;

  // Test rule's own declared counter-examples + insufficient-evidence samples
  for (const ce of [
    ...params.rule.counterExamples,
    ...params.rule.insufficientEvidenceExamples,
  ]) {
    const triggered = evaluateDeclarativeRule(params.rule, {
      itemId: ce.sampleId,
      sourceKey: ce.sourceKey,
      text: ce.text,
      priceCurrent: ce.priceCurrent,
      quantityEst: ce.quantityEst,
      imageCount: ce.imageCount,
    });
    if (triggered) {
      counterExampleFalsePositives += 1;
    }
  }

  for (const row of evalRows) {
    const ruleHit = evaluateDeclarativeRule(params.rule, {
      itemId: row.sampleId,
      sourceKey: row.sourceKey,
      text: row.text,
      priceCurrent: row.priceCurrent,
      quantityEst: row.quantityEst,
      imageCount: row.imageCount,
    });
    const candPred = row.baselinePredictedMatch || ruleHit;
    if (candPred !== row.baselinePredictedMatch) {
      affectedHistoricalCount += 1;
    }
    if (row.isCounterExample && ruleHit) {
      counterExampleFalsePositives += 1;
    }

    if (row.baselinePredictedMatch && row.groundTruthMatch) baseTp += 1;
    else if (row.baselinePredictedMatch && !row.groundTruthMatch) baseFp += 1;
    else if (!row.baselinePredictedMatch && row.groundTruthMatch) baseFn += 1;

    if (candPred && row.groundTruthMatch) candTp += 1;
    else if (candPred && !row.groundTruthMatch) candFp += 1;
    else if (!candPred && row.groundTruthMatch) candFn += 1;
  }

  const baselinePrecision =
    baseTp + baseFp > 0 ? baseTp / (baseTp + baseFp) : null;
  const candidatePrecision =
    candTp + candFp > 0 ? candTp / (candTp + candFp) : null;
  const baselineRecall = baseTp + baseFn > 0 ? baseTp / (baseTp + baseFn) : null;
  const candidateRecall =
    candTp + candFn > 0 ? candTp / (candTp + candFn) : null;
  const unknownRateDelta = params.unknownRateDelta ?? 0;

  if (counterExampleFalsePositives > 0) {
    eliminationReasons.push(
      `反例/证据不足样本出现 ${counterExampleFalsePositives} 次误触发，自动淘汰`,
    );
  }
  if (
    baselinePrecision !== null &&
    candidatePrecision !== null &&
    candidatePrecision < baselinePrecision
  ) {
    eliminationReasons.push(
      `精确率倒退 (${(baselinePrecision * 100).toFixed(1)}% -> ${(candidatePrecision * 100).toFixed(1)}%)，自动淘汰`,
    );
  }
  if (
    baselineRecall !== null &&
    candidateRecall !== null &&
    candidateRecall < baselineRecall
  ) {
    eliminationReasons.push(
      `召回率倒退 (${(baselineRecall * 100).toFixed(1)}% -> ${(candidateRecall * 100).toFixed(1)}%)，自动淘汰`,
    );
  }
  if (unknownRateDelta > 0.05) {
    eliminationReasons.push(
      `未知占比异常上升 (+${(unknownRateDelta * 100).toFixed(1)}%)，自动淘汰`,
    );
  }
  if (evalRows.length === 0) {
    eliminationReasons.push("验证集无样本，不能放行");
  } else if (candTp <= baseTp && candFp >= baseFp) {
    eliminationReasons.push("相比基线无净增益，自动淘汰");
  }

  const passed = eliminationReasons.length === 0;
  const offlineDiff: RuleOfflineEvalDiff = {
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
  };

  return {
    ...params.rule,
    offlineDiff,
    // Passing offline challenge NEVER goes live automatically — strictly awaits human approval!
    status: passed ? "awaiting_human_approval" : "rejected_by_eval",
    canaryPercent: 0,
  };
}

// --- Human Approval, Canary Rollout (5% -> 25% -> 100%) & Auto-Rollback ---

export function approveRuleForCanary(
  rule: DeclarativeCandidateRule,
  params: { approvedBy: string; now?: Date },
): DeclarativeCandidateRule {
  if (rule.status !== "awaiting_human_approval") {
    throw new Error(
      `Rule ${rule.ruleId} cannot be approved from status "${rule.status}" (must pass offline evaluation first)`,
    );
  }
  const safety = validateCandidateRuleSafety(rule);
  if (!safety.safe) {
    throw new Error(`Unsafe rule rejected: ${safety.violations.join("; ")}`);
  }
  const now = params.now ?? new Date();
  return {
    ...rule,
    status: "approved",
    canaryPercent: 5, // Always starts at 5% canary!
    approvedBy: params.approvedBy,
    approvedAt: now.toISOString(),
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
  options: {
    switches?: RuleExperimentSwitches;
    now?: Date;
  } = {},
): {
  rule: DeclarativeCandidateRule;
  action: "rolled_back" | "promoted" | "hold";
  reason: string;
} {
  const switches = options.switches ?? ruleExperimentSwitchesFromEnv();
  const now = options.now ?? new Date();

  if (rule.status !== "approved") {
    return {
      rule,
      action: "hold",
      reason: `规则当前状态为 ${rule.status}，未在灰度中`,
    };
  }

  const regressed =
    liveMetrics.counterExampleHits > 0 ||
    liveMetrics.falsePositiveRate > switches.maxRegressionFpRate ||
    liveMetrics.unknownRateSpike > switches.maxUnknownSpikeRate;

  if (regressed && switches.autoRollbackEnabled) {
    const reason =
      liveMetrics.counterExampleHits > 0
        ? `线上命中 ${liveMetrics.counterExampleHits} 次反例，触发自动回退`
        : liveMetrics.falsePositiveRate > switches.maxRegressionFpRate
          ? `线上误报率 ${(liveMetrics.falsePositiveRate * 100).toFixed(2)}% 超限，触发自动回退`
          : `未知率上升 ${(liveMetrics.unknownRateSpike * 100).toFixed(2)}% 超限，触发自动回退`;
    const revocation: RuleRevocationRecord = {
      revokedAt: now.toISOString(),
      trigger: "auto_regression_rollback",
      actor: "system_regression_guard",
      reason,
      previousCanaryPercent: rule.canaryPercent,
      metricsSnapshot: {
        sampleCount: liveMetrics.sampleCount,
        falsePositiveRate: liveMetrics.falsePositiveRate,
        counterExampleHits: liveMetrics.counterExampleHits,
        unknownRateSpike: liveMetrics.unknownRateSpike,
      },
    };
    return {
      rule: {
        ...rule,
        status: "rolled_back",
        canaryPercent: 0,
        revocationHistory: [...rule.revocationHistory, revocation],
      },
      action: "rolled_back",
      reason,
    };
  }

  if (liveMetrics.sampleCount < 20) {
    return {
      rule,
      action: "hold",
      reason: `灰度观测样本 ${liveMetrics.sampleCount} < 20，保持当前 ${rule.canaryPercent}%`,
    };
  }

  const nextStage: CanaryStagePercent =
    rule.canaryPercent === 5 ? 25 : rule.canaryPercent === 25 ? 100 : 100;
  if (nextStage !== rule.canaryPercent) {
    return {
      rule: {
        ...rule,
        canaryPercent: nextStage,
      },
      action: "promoted",
      reason: `灰度指标正常，从 ${rule.canaryPercent}% 推进至 ${nextStage}%`,
    };
  }

  return {
    rule,
    action: "hold",
    reason: "已全量 100% 且指标稳定",
  };
}

export function revokeRuleManually(
  rule: DeclarativeCandidateRule,
  params: { revokedBy: string; reason: string; now?: Date },
): DeclarativeCandidateRule {
  const now = params.now ?? new Date();
  const revocation: RuleRevocationRecord = {
    revokedAt: now.toISOString(),
    trigger: "manual_human_revoke",
    actor: params.revokedBy,
    reason: params.reason,
    previousCanaryPercent: rule.canaryPercent,
  };
  return {
    ...rule,
    status: "rolled_back",
    canaryPercent: 0,
    revocationHistory: [...rule.revocationHistory, revocation],
  };
}

function deterministicCanaryBucket(ruleId: string, itemId: string): number {
  const hash = createHash("sha256").update(`${ruleId}:${itemId}`).digest();
  return (hash.readUInt32BE(0) % 10000) / 100; // [0, 100)
}

/**
 * Applies rules to a live item:
 * - Unapproved rules (candidate, shadow, awaiting_human_approval, rejected_by_eval,
 *   rolled_back) NEVER affect `liveMatches` — they are recorded only in `shadowMatches`.
 * - When switches.shadowMode=true, even approved rules are recorded in shadow only.
 */
export function applyLiveAndShadowRules(
  item: RuleEvaluationItemInput,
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
  if (!switches.enabled) {
    return { liveMatches: [], shadowMatches: [] };
  }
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
    const isApprovedLive =
      !switches.shadowMode &&
      rule.status === "approved" &&
      rule.canaryPercent > 0 &&
      deterministicCanaryBucket(rule.ruleId, item.itemId) < rule.canaryPercent;

    if (isApprovedLive) {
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

// --- Hard Outbound Guard: Error Labels, Logs & Source Code NEVER Leave Locally ---

const FORBIDDEN_EXTERNAL_DIAGNOSTIC_KEYS = [
  "humanReviewNote",
  "errorCode",
  "groundTruthValue",
  "groundTruthMatch",
  "wrong_ip",
  "wrong_version",
  "parts_as_complete",
  "wrong_shipping",
  "stackTrace",
  "rawLog",
  "sourceCodeDiff",
  "manualReviews",
  "frozenClusterIds",
];

export function assertNoLabelsOrDiagnosticsInExternalPayload(
  payload: unknown,
): void {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  for (const forbidden of FORBIDDEN_EXTERNAL_DIAGNOSTIC_KEYS) {
    if (raw.includes(forbidden)) {
      throw new Error(
        `DIAGNOSTIC_EGRESS_BLOCKED: forbidden label/internal field "${forbidden}" must never be sent to MegaSeek`,
      );
    }
  }
}
