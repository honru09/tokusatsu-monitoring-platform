// K16: Conditional Sprint Control, Slot-Second / Eligible-Inventory Forecast,
// Dual Recomputable Dashboards ("烧得满/烧得稳" & "烧得值"), Prometheus Exposition,
// and Deterministic Replay Simulator (zero real upstream calls).

export type SprintWorkloadCategory =
  | "title"
  | "detail"
  | "match"
  | "set_anomaly"
  | "deep_analysis"
  | "content"
  | "experiment";

export type SprintTaskInventorySlice = {
  category: SprintWorkloadCategory;
  eligibleItems: number;
  avgBatchSize: number;
  avgTokensPerRequest: number;
  avgServiceSeconds: number;
  /** Whether this slice is explicitly whitelisted for 80%-95% late-window borrowing. */
  whitelistedForLateBorrow?: boolean;
};

export type SprintPolicyConfig = {
  sprintDisabled: boolean;
  sprintShadow: boolean;
  degradeRatio: number;
  stopRatio: number;
  lateBorrowWindowSeconds: number;
  utcCutoffStopLongBatchSeconds: number;
  maxHumanBacklogDays: number;
  humanDailyReviewCapacity: number;
  maxCoreLatencyDegradationRatio: number;
  coreLatencySustainMinutes: number;
  maxReconciliationDriftRatio: number;
  maxRate429In15m: number;
  maxEmptyOrTruncatedRatio: number;
  minSampleForEmptyRatioGate: number;
  slotSafetyHeadroomRatio: number;
  whitelistedLateBorrowCategories: readonly SprintWorkloadCategory[];
};

const DEFAULT_WHITELISTED_BORROW_CATEGORIES: readonly SprintWorkloadCategory[] =
  ["title", "detail", "match", "set_anomaly"];

function envBool(
  env: Record<string, string | undefined>,
  key: string,
  fallback: boolean,
): boolean {
  const raw = env[key]?.trim().toLowerCase();
  if (raw === "true" || raw === "1" || raw === "on") return true;
  if (raw === "false" || raw === "0" || raw === "off") return false;
  return fallback;
}

function envNum(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number(env[key]);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function sprintPolicyConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): SprintPolicyConfig {
  const rawWhitelist = env.AI_SPRINT_WHITELIST_TASKS?.trim();
  const allowedSet = new Set<SprintWorkloadCategory>([
    "title",
    "detail",
    "match",
    "set_anomaly",
    "deep_analysis",
    "content",
    "experiment",
  ]);
  const whitelistedLateBorrowCategories = rawWhitelist
    ? (rawWhitelist
        .split(/[,|]/)
        .map((s) => s.trim())
        .filter((s): s is SprintWorkloadCategory =>
          allowedSet.has(s as SprintWorkloadCategory),
        ) as SprintWorkloadCategory[])
    : [...DEFAULT_WHITELISTED_BORROW_CATEGORIES];

  return {
    sprintDisabled: envBool(env, "AI_SPRINT_DISABLED", true),
    sprintShadow: envBool(env, "AI_SPRINT_SHADOW", true),
    degradeRatio: envNum(env, "AI_SPRINT_DEGRADE_RATIO", 0.8, 0.5, 0.94),
    stopRatio: envNum(env, "AI_SPRINT_STOP_RATIO", 0.95, 0.8, 0.99),
    lateBorrowWindowSeconds: Math.floor(
      envNum(env, "AI_SPRINT_LATE_BORROW_WINDOW_SEC", 4 * 3600, 600, 8 * 3600),
    ),
    utcCutoffStopLongBatchSeconds: Math.floor(
      envNum(env, "AI_SPRINT_UTC_CUTOFF_SEC", 600, 60, 3600),
    ),
    maxHumanBacklogDays: envNum(env, "AI_SPRINT_MAX_HUMAN_BACKLOG_DAYS", 2, 0.5, 10),
    humanDailyReviewCapacity: Math.floor(
      envNum(env, "AI_HUMAN_REVIEW_DAILY_CAPACITY", 40, 1, 1000),
    ),
    maxCoreLatencyDegradationRatio: envNum(
      env,
      "AI_CORE_LATENCY_MAX_DEGRADATION_RATIO",
      0.2,
      0.05,
      1.0,
    ),
    coreLatencySustainMinutes: Math.floor(
      envNum(env, "AI_CORE_LATENCY_SUSTAIN_MINUTES", 10, 1, 120),
    ),
    maxReconciliationDriftRatio: envNum(
      env,
      "AI_SPRINT_MAX_DRIFT_RATIO",
      0.01,
      0.001,
      0.1,
    ),
    maxRate429In15m: Math.floor(envNum(env, "AI_SPRINT_MAX_RATE_429_15M", 2, 1, 20)),
    maxEmptyOrTruncatedRatio: envNum(
      env,
      "AI_SPRINT_MAX_EMPTY_RATIO",
      0.02,
      0.001,
      0.2,
    ),
    minSampleForEmptyRatioGate: Math.floor(
      envNum(env, "AI_SPRINT_MIN_EMPTY_SAMPLE", 50, 10, 1000),
    ),
    slotSafetyHeadroomRatio: envNum(
      env,
      "AI_SPRINT_SLOT_HEADROOM_RATIO",
      0.2,
      0,
      0.5,
    ),
    whitelistedLateBorrowCategories,
  };
}

export function remainingUtcDaySeconds(now: Date): number {
  const nextMidnightMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
  );
  return Math.max(0, Math.floor((nextMidnightMs - now.getTime()) / 1000));
}

export type SprintCapacityForecastInput = {
  now: Date;
  effectiveDailyLimit: number;
  committedTokens: number;
  safeAvailableTokens: number;
  availableSlots: number;
  effectiveRpm: number;
  inventory: readonly SprintTaskInventorySlice[];
  slotSafetyHeadroomRatio?: number;
};

export type SprintCapacityForecast = {
  asOf: string;
  remainingUtcSeconds: number;
  remainingUtcMinutes: number;
  availableSlots: number;
  effectiveRpm: number;
  rawSlotSecondsRemaining: number;
  usableSlotSecondsRemaining: number;
  eligibleRequestCount: number;
  eligibleTokenDemand: number;
  weightedAvgServiceSeconds: number;
  weightedAvgTokensPerRequest: number;
  rpmRequestCeiling: number;
  slotSecondsRequestCeiling: number;
  reachableRequests: number;
  reachableTokens: number;
  projectedEndOfDayTokens: number;
  projectedUtilizationRatio: number;
  limitingFactor:
    | "empty_inventory"
    | "slot_seconds"
    | "rpm_limit"
    | "safe_token_budget"
    | "utc_time_remaining"
    | "inventory_exhausted";
  unusedSafeTokens: number;
  unusedReason:
    | "none"
    | "empty_inventory"
    | "insufficient_eligible_inventory"
    | "slot_seconds_constrained"
    | "rpm_constrained"
    | "utc_time_exhausted";
  byCategory: Array<{
    category: SprintWorkloadCategory;
    eligibleItems: number;
    eligibleRequests: number;
    requiredSlotSeconds: number;
    requiredTokens: number;
  }>;
};

/**
 * Predicts remaining UTC-day capacity strictly from:
 *   min(remainingMinutes * effectiveRpm, usableSlotSeconds / weightedAvgServiceSec, eligibleRequests)
 * and safe token budget. Never pads empty inventory with meaningless traffic.
 */
export function forecastSprintCapacity(
  input: SprintCapacityForecastInput,
): SprintCapacityForecast {
  const remainingSec = remainingUtcDaySeconds(input.now);
  const remainingMin = remainingSec / 60;
  const slots = Math.max(0, Math.floor(input.availableSlots));
  const rpm = Math.max(0, input.effectiveRpm);
  const headroom = Math.max(
    0,
    Math.min(0.5, input.slotSafetyHeadroomRatio ?? 0.2),
  );

  const rawSlotSecondsRemaining = slots * remainingSec;
  const usableSlotSecondsRemaining = Math.floor(
    rawSlotSecondsRemaining * (1 - headroom),
  );

  const byCategory = input.inventory.map((slice) => {
    const items = Math.max(0, Math.floor(slice.eligibleItems));
    const batchSize = Math.max(1, slice.avgBatchSize);
    const eligibleRequests = items > 0 ? Math.ceil(items / batchSize) : 0;
    const requiredSlotSeconds =
      eligibleRequests * Math.max(0.1, slice.avgServiceSeconds);
    const requiredTokens =
      eligibleRequests * Math.max(0, Math.ceil(slice.avgTokensPerRequest));
    return {
      category: slice.category,
      eligibleItems: items,
      eligibleRequests,
      requiredSlotSeconds,
      requiredTokens,
    };
  });

  const eligibleRequestCount = byCategory.reduce(
    (sum, row) => sum + row.eligibleRequests,
    0,
  );
  const totalRequiredSlotSeconds = byCategory.reduce(
    (sum, row) => sum + row.requiredSlotSeconds,
    0,
  );
  const eligibleTokenDemand = byCategory.reduce(
    (sum, row) => sum + row.requiredTokens,
    0,
  );

  const weightedAvgServiceSeconds =
    eligibleRequestCount > 0
      ? Number((totalRequiredSlotSeconds / eligibleRequestCount).toFixed(2))
      : 0;
  const weightedAvgTokensPerRequest =
    eligibleRequestCount > 0
      ? Math.round(eligibleTokenDemand / eligibleRequestCount)
      : 0;

  const rpmRequestCeiling = Math.floor(remainingMin * rpm);
  const slotSecondsRequestCeiling =
    weightedAvgServiceSeconds > 0
      ? Math.floor(usableSlotSecondsRemaining / weightedAvgServiceSeconds)
      : 0;
  const safeAvailableTokens = Math.max(0, Math.floor(input.safeAvailableTokens));
  const tokenBudgetRequestCeiling =
    weightedAvgTokensPerRequest > 0
      ? Math.floor(safeAvailableTokens / weightedAvgTokensPerRequest)
      : 0;

  let reachableRequests = 0;
  let limitingFactor: SprintCapacityForecast["limitingFactor"] = "empty_inventory";
  if (remainingSec <= 0) {
    limitingFactor = "utc_time_remaining";
  } else if (eligibleRequestCount <= 0) {
    limitingFactor = "empty_inventory";
  } else {
    reachableRequests = Math.min(
      eligibleRequestCount,
      rpmRequestCeiling,
      slotSecondsRequestCeiling,
      tokenBudgetRequestCeiling,
    );
    if (reachableRequests === tokenBudgetRequestCeiling && tokenBudgetRequestCeiling <= Math.min(eligibleRequestCount, rpmRequestCeiling, slotSecondsRequestCeiling)) {
      limitingFactor = "safe_token_budget";
    } else if (reachableRequests === eligibleRequestCount && eligibleRequestCount <= Math.min(rpmRequestCeiling, slotSecondsRequestCeiling)) {
      limitingFactor = "inventory_exhausted";
    } else if (slotSecondsRequestCeiling <= rpmRequestCeiling) {
      limitingFactor = "slot_seconds";
    } else {
      limitingFactor = "rpm_limit";
    }
  }

  const reachableTokens = Math.min(
    safeAvailableTokens,
    reachableRequests * weightedAvgTokensPerRequest,
  );
  const projectedEndOfDayTokens = Math.min(
    input.effectiveDailyLimit,
    Math.max(0, Math.floor(input.committedTokens)) + reachableTokens,
  );
  const projectedUtilizationRatio =
    input.effectiveDailyLimit > 0
      ? Number((projectedEndOfDayTokens / input.effectiveDailyLimit).toFixed(4))
      : 0;
  const unusedSafeTokens = Math.max(0, safeAvailableTokens - reachableTokens);

  let unusedReason: SprintCapacityForecast["unusedReason"] = "none";
  if (unusedSafeTokens > 0) {
    if (remainingSec <= 0) unusedReason = "utc_time_exhausted";
    else if (eligibleRequestCount <= 0) unusedReason = "empty_inventory";
    else if (limitingFactor === "inventory_exhausted")
      unusedReason = "insufficient_eligible_inventory";
    else if (limitingFactor === "slot_seconds")
      unusedReason = "slot_seconds_constrained";
    else if (limitingFactor === "rpm_limit") unusedReason = "rpm_constrained";
  }

  return {
    asOf: input.now.toISOString(),
    remainingUtcSeconds: remainingSec,
    remainingUtcMinutes: Number(remainingMin.toFixed(2)),
    availableSlots: slots,
    effectiveRpm: rpm,
    rawSlotSecondsRemaining,
    usableSlotSecondsRemaining,
    eligibleRequestCount,
    eligibleTokenDemand,
    weightedAvgServiceSeconds,
    weightedAvgTokensPerRequest,
    rpmRequestCeiling,
    slotSecondsRequestCeiling,
    reachableRequests,
    reachableTokens,
    projectedEndOfDayTokens,
    projectedUtilizationRatio,
    limitingFactor,
    unusedSafeTokens,
    unusedReason,
    byCategory,
  };
}

export type SprintBlockerCode =
  | "egress_disabled"
  | "background_disabled"
  | "sprint_disabled"
  | "sprint_shadow_only"
  | "quota_80_outside_late_window"
  | "quota_80_task_not_whitelisted"
  | "quota_95_hard_stop"
  | "quota_exhausted"
  | "human_review_backlog"
  | "core_latency_degraded"
  | "reconciliation_drift_exceeded"
  | "utc_midnight_cutoff"
  | "burst_429_rate_limit"
  | "empty_or_truncated_spike"
  | "upstream_outage_or_circuit_open"
  | "empty_eligible_inventory"
  | "safe_budget_non_positive";

export type ConditionalSprintGateInput = {
  now: Date;
  effectiveDailyLimit: number;
  committedTokens: number;
  safeAvailableTokens: number;
  reconciliationDriftRatio: number;
  egressDisabled: boolean;
  backgroundDisabled: boolean;
  sprintDisabled: boolean;
  sprintShadow?: boolean;
  pendingHumanReviews: number;
  projectedNewReviewsFromBatch?: number;
  coreApiP95Ms?: number;
  coreApiBaselineP95Ms?: number;
  coreLatencyDegradedMinutes?: number;
  priceRefreshP95Ms?: number;
  priceRefreshBaselineP95Ms?: number;
  rate429CountLast15m?: number;
  quota429Exhausted?: boolean;
  emptyOrTruncatedCount?: number;
  totalCompletedSampleCount?: number;
  upstreamOutageOrCircuitOpen?: boolean;
  eligibleRequestCount: number;
  requestedCategory?: SprintWorkloadCategory;
  isLongBatch?: boolean;
  singleUrgentReservationTokens?: number;
};

export type ConditionalSprintGateDecision = {
  asOf: string;
  usageRatio: number;
  quotaBand: "under_80" | "between_80_95" | "over_95" | "exhausted";
  remainingUtcSeconds: number;
  sprintAllowed: boolean;
  normalBackgroundAllowed: boolean;
  urgentRealtimeAllowed: boolean;
  allowLongBatch: boolean;
  shadowWouldAllowSprint: boolean;
  pauseQ3: boolean;
  pauseQ2: boolean;
  blockers: SprintBlockerCode[];
  reasons: string[];
};

/**
 * Evaluates all K16 conditional sprint gates.
 * Any active blocker prevents sprint expansion; at >=95% only genuine urgent
 * realtime tasks with sufficient remaining budget are permitted.
 */
export function evaluateConditionalSprintGate(
  input: ConditionalSprintGateInput,
  config: SprintPolicyConfig = sprintPolicyConfigFromEnv(),
): ConditionalSprintGateDecision {
  const remainingSec = remainingUtcDaySeconds(input.now);
  const limit = Math.max(1, input.effectiveDailyLimit);
  const committed = Math.max(0, input.committedTokens);
  const usageRatio = Number((committed / limit).toFixed(4));
  const quotaBand: ConditionalSprintGateDecision["quotaBand"] =
    input.quota429Exhausted || committed >= limit
      ? "exhausted"
      : usageRatio >= config.stopRatio
        ? "over_95"
        : usageRatio >= config.degradeRatio
          ? "between_80_95"
          : "under_80";

  const blockers: SprintBlockerCode[] = [];
  const reasons: string[] = [];

  if (input.egressDisabled) {
    blockers.push("egress_disabled");
    reasons.push("AI_EGRESS_DISABLED 已开启，禁止所有外发");
  }
  if (input.backgroundDisabled) {
    blockers.push("background_disabled");
    reasons.push("AI_BACKGROUND_DISABLED 已开启，停止后台放量");
  }
  if (input.sprintDisabled) {
    blockers.push("sprint_disabled");
    reasons.push("AI_SPRINT_DISABLED=true，条件冲刺默认关闭");
  }

  if (quotaBand === "exhausted") {
    blockers.push("quota_exhausted");
    reasons.push("当日免费额度已耗尽或上游返回 insufficient_quota，冻结至 UTC 零点");
  } else if (quotaBand === "over_95") {
    blockers.push("quota_95_hard_stop");
    reasons.push("已达 95% 红线：强制停止所有冲刺/回填/内容，仅保留真实实时与紧急新货");
  } else if (quotaBand === "between_80_95") {
    if (remainingSec > config.lateBorrowWindowSeconds) {
      blockers.push("quota_80_outside_late_window");
      reasons.push(
        `已达 80% 闸门且距 UTC 零点尚余 ${Math.round(remainingSec / 60)} 分钟（超过最后 ${Math.round(config.lateBorrowWindowSeconds / 60)} 分钟借额窗口）`,
      );
    }
    if (
      input.requestedCategory &&
      !config.whitelistedLateBorrowCategories.includes(input.requestedCategory)
    ) {
      blockers.push("quota_80_task_not_whitelisted");
      reasons.push(
        `80%-95% 仅允许白名单高价值未完成任务借额，${input.requestedCategory} 不在白名单内`,
      );
    }
  }

  if (remainingSec <= config.utcCutoffStopLongBatchSeconds) {
    blockers.push("utc_midnight_cutoff");
    reasons.push(
      `距 UTC 零点仅余 ${remainingSec} 秒（<= ${config.utcCutoffStopLongBatchSeconds} 秒 08:50-09:00 JST 保护窗），停止长批与冲刺`,
    );
  }

  const maxAllowedBacklog =
    config.humanDailyReviewCapacity * config.maxHumanBacklogDays;
  const projectedReviews =
    Math.max(0, input.pendingHumanReviews) +
    Math.max(0, input.projectedNewReviewsFromBatch ?? 0);
  if (projectedReviews > maxAllowedBacklog) {
    blockers.push("human_review_backlog");
    reasons.push(
      `人工待审预计 ${projectedReviews} 条超过 ${config.maxHumanBacklogDays} 天容量上限 (${maxAllowedBacklog} 条)`,
    );
  }

  const apiDegradeRatio =
    input.coreApiP95Ms && input.coreApiBaselineP95Ms && input.coreApiBaselineP95Ms > 0
      ? (input.coreApiP95Ms - input.coreApiBaselineP95Ms) /
        input.coreApiBaselineP95Ms
      : 0;
  const refreshDegradeRatio =
    input.priceRefreshP95Ms &&
    input.priceRefreshBaselineP95Ms &&
    input.priceRefreshBaselineP95Ms > 0
      ? (input.priceRefreshP95Ms - input.priceRefreshBaselineP95Ms) /
        input.priceRefreshBaselineP95Ms
      : 0;
  const worstDegradeRatio = Math.max(apiDegradeRatio, refreshDegradeRatio);
  const degradedMinutes = input.coreLatencyDegradedMinutes ?? 0;
  const coreLatencyTriggered =
    worstDegradeRatio > config.maxCoreLatencyDegradationRatio &&
    degradedMinutes >= config.coreLatencySustainMinutes;
  if (coreLatencyTriggered) {
    blockers.push("core_latency_degraded");
    reasons.push(
      `核心接口/价格刷新 p95 恶化 ${(worstDegradeRatio * 100).toFixed(1)}% 且持续 ${degradedMinutes} 分钟，暂停冲刺与低优队列`,
    );
  }

  if (input.reconciliationDriftRatio > config.maxReconciliationDriftRatio) {
    blockers.push("reconciliation_drift_exceeded");
    reasons.push(
      `上游对账差 ${(input.reconciliationDriftRatio * 100).toFixed(2)}% 超过 ${(config.maxReconciliationDriftRatio * 100).toFixed(1)}% 红线，禁止冲刺`,
    );
  }

  if ((input.rate429CountLast15m ?? 0) >= config.maxRate429In15m) {
    blockers.push("burst_429_rate_limit");
    reasons.push(
      `近 15 分钟速率型 429 达 ${input.rate429CountLast15m} 次（>= ${config.maxRate429In15m}），暂停扩容与冲刺`,
    );
  }

  const sampleCount = input.totalCompletedSampleCount ?? 0;
  const emptyRatio =
    sampleCount >= config.minSampleForEmptyRatioGate
      ? (input.emptyOrTruncatedCount ?? 0) / sampleCount
      : 0;
  if (
    sampleCount >= config.minSampleForEmptyRatioGate &&
    emptyRatio > config.maxEmptyOrTruncatedRatio
  ) {
    blockers.push("empty_or_truncated_spike");
    reasons.push(
      `空正文/截断率 ${(emptyRatio * 100).toFixed(2)}% (n=${sampleCount}) 超过 ${(config.maxEmptyOrTruncatedRatio * 100).toFixed(1)}%，暂停扩容`,
    );
  }

  if (input.upstreamOutageOrCircuitOpen) {
    blockers.push("upstream_outage_or_circuit_open");
    reasons.push("上游故障或熔断开启，停止冲刺与后台外发");
  }

  if (input.eligibleRequestCount <= 0) {
    blockers.push("empty_eligible_inventory");
    reasons.push("当前合格库存为空，如实记作闲置，禁止用无关请求凑量");
  }

  if (input.safeAvailableTokens <= 0) {
    blockers.push("safe_budget_non_positive");
    reasons.push("安全可用余额 <= 0，禁止冲刺");
  }

  const shadowMode = input.sprintShadow ?? config.sprintShadow;
  const nonShadowBlockers = blockers.filter((b) => b !== "sprint_shadow_only");
  const shadowWouldAllowSprint = nonShadowBlockers.length === 0;
  if (shadowMode && shadowWouldAllowSprint) {
    blockers.push("sprint_shadow_only");
    reasons.push("AI_SPRINT_SHADOW=true：仅影子预测放量，不实际触发冲刺");
  }

  const sprintAllowed = blockers.length === 0;
  const normalBackgroundAllowed =
    !input.egressDisabled &&
    !input.backgroundDisabled &&
    !input.upstreamOutageOrCircuitOpen &&
    quotaBand === "under_80" &&
    !coreLatencyTriggered &&
    remainingSec > config.utcCutoffStopLongBatchSeconds &&
    input.eligibleRequestCount > 0;

  const urgentNeeded = Math.max(1, input.singleUrgentReservationTokens ?? 4096);
  const remainingHardBudget = Math.max(0, limit - committed);
  const urgentRealtimeAllowed =
    !input.egressDisabled &&
    !input.upstreamOutageOrCircuitOpen &&
    quotaBand !== "exhausted" &&
    remainingHardBudget >= urgentNeeded;

  const allowLongBatch =
    remainingSec > config.utcCutoffStopLongBatchSeconds &&
    (normalBackgroundAllowed || sprintAllowed);

  const pauseQ3 = coreLatencyTriggered || quotaBand !== "under_80";
  const pauseQ2 =
    (coreLatencyTriggered && worstDegradeRatio > config.maxCoreLatencyDegradationRatio * 1.5) ||
    quotaBand === "over_95" ||
    quotaBand === "exhausted";

  return {
    asOf: input.now.toISOString(),
    usageRatio,
    quotaBand,
    remainingUtcSeconds: remainingSec,
    sprintAllowed,
    normalBackgroundAllowed,
    urgentRealtimeAllowed,
    allowLongBatch,
    shadowWouldAllowSprint,
    pauseQ3,
    pauseQ2,
    blockers,
    reasons,
  };
}

// ---------------------------------------------------------------------------
// Dual Recomputable Dashboards ("烧得满/烧得稳" + "烧得值")
// ---------------------------------------------------------------------------

export type UtilizationStabilityInputs = {
  verifiedDailyTokens: number;
  effectiveDailyLimit: number;
  requestsByBucket: Record<string, number>;
  totalAttempts: number;
  uniqueTasks: number;
  rollingRpmPeak: number;
  inFlightSlotSeconds: number;
  totalAvailableSlotSeconds: number;
  nonEmptyQueueMinutes: number;
  reachableTokens: number;
  unusedQuotaBreakdown: {
    ineligible: number;
    noData: number;
    timeConstrained: number;
    capacityConstrained: number;
    outageOrGateBlocked: number;
  };
  rate429Count: number;
  quota429Count: number;
  unreconciledTokens: number;
  emptyContentCount: number;
  completedResponsesCount: number;
  coreRefreshP95Ms: number;
  realtimeQueueWaitP95Ms: number;
  vmIncrementalCostJpy: number;
  privateEgressViolations: number;
  paidMisrouteCount: number;
  unauthorizedPublishCount: number;
  unauthorizedPaymentCount: number;
};

export type BusinessValueInputs = {
  verifiedDailyTokens: number;
  /** Only newly verified independent assets (excludes cache hits). */
  newVerifiedIndependentAssets: number;
  expectedAssetOutputs: number;
  reused7dAssets: number;
  totalVerifiedAssets: number;
  corrected30dAssets: number;
  unknownOutputCount: number;
  versionMismergeCount: number;
  totalLinkDecisions: number;
  qualifiedCandidatesConfirmed: number;
  activeEvaluationHours: number;
  baselineHumanMinutesForSameLoad: number;
  actualEvaluationMinutes: number;
  actualCorrectionMinutes: number;
  actualMaintenanceMinutes: number;
  reviewedItemsCount: number;
  duplicateClaimsCount: number;
  totalClaimsCount: number;
  top20ApprovedCount: number;
  top20ShownCount: number;
  top20TargetSlots: number;
  weightedMissedHighValueCount: number;
  e1MedianAbsoluteErrorJpy: number | null;
  e1DirectionalBiasJpy: number | null;
  e1P25P75CoveredCount: number;
  e1EvaluableCount: number;
  e1TotalCandidatesCount: number;
  realizedContribution30dJpy: number;
  unsoldInventoryCount: number;
  ruleSavedHumanMinutes: number;
  ruleNewErrorAndMaintenanceMinutes: number;
  repeatErrorCount: number;
  totalAuditedItems: number;
  offlineCompletedCoreOps: number;
  totalCoreOpsDuringOutage: number;
};

function safeRatio(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(denominator) || denominator <= 0) return null;
  return Number((numerator / denominator).toFixed(4));
}

export type DualAiDashboardsSnapshot = {
  generatedAt: string;
  recomputableVersion: "k16-dual-v1";
  utilizationAndStability: {
    utilizationRatio: number;
    utilizationPct: number;
    verifiedDailyTokens: number;
    effectiveDailyLimit: number;
    totalBucketRequests: number;
    avgActualTokensPerRequest: number | null;
    rollingRpmPeak: number;
    inFlightSlotSecondsRatio: number | null;
    nonEmptyQueueMinutes: number;
    reachableTokens: number;
    utilizationGapTokens: number;
    unusedQuotaBreakdown: UtilizationStabilityInputs["unusedQuotaBreakdown"];
    requestsByBucket: Record<string, number>;
    stability: {
      rate429Ratio: number | null;
      rate429Count: number;
      quota429Count: number;
      unreconciledTokens: number;
      emptyContentRatio: number | null;
      retryAmplification: number | null;
      coreRefreshP95Ms: number;
      realtimeQueueWaitP95Ms: number;
      vmIncrementalCostPerMillionTokensJpy: number | null;
      zeroToleranceViolations: {
        privateEgressViolations: number;
        paidMisrouteCount: number;
        unauthorizedPublishCount: number;
        unauthorizedPaymentCount: number;
        allClean: boolean;
      };
    };
  };
  businessValue: {
    data: {
      verifiedAssetsPerMillionTokens: number | null;
      qualifiedPassRate: number | null;
      reused7dRatio: number | null;
      correction30dRatio: number | null;
      unknownRatio: number | null;
      versionMismergeRatio: number | null;
    };
    humanEfficiency: {
      qualifiedCandidatesPerHour: number | null;
      netSavedMinutes: number;
      reviewMinutesPer100Items: number | null;
      duplicateClaimRatio: number | null;
    };
    ranking: {
      top20HitRate: number | null;
      top20ApprovedCount: number;
      top20FillRate: number | null;
      weightedMissedHighValueCount: number;
    };
    price: {
      e1MedianAbsoluteErrorJpy: number | null;
      e1DirectionalBiasJpy: number | null;
      p25P75CoverageRatio: number | null;
      evaluableRatio: number | null;
    };
    operationsAndSelfImprovement: {
      realizedContribution30dJpy: number;
      unsoldInventoryCount: number;
      ruleNetSavedMinutes: number;
      repeatErrorPer1000: number | null;
      offlineResilienceRatio: number | null;
    };
  };
};

export function computeDualAiDashboards(params: {
  now?: Date;
  utilization: UtilizationStabilityInputs;
  business: BusinessValueInputs;
}): DualAiDashboardsSnapshot {
  const now = params.now ?? new Date();
  const u = params.utilization;
  const b = params.business;

  const limit = Math.max(1, u.effectiveDailyLimit);
  const utilizationRatio = Number((u.verifiedDailyTokens / limit).toFixed(4));
  const totalBucketRequests = Object.values(u.requestsByBucket).reduce(
    (sum, n) => sum + Math.max(0, n),
    0,
  );
  const avgActualTokensPerRequest =
    totalBucketRequests > 0
      ? Math.round(u.verifiedDailyTokens / totalBucketRequests)
      : null;
  const utilizationGapTokens = Math.max(
    0,
    u.reachableTokens - u.verifiedDailyTokens,
  );
  const millionTokens = u.verifiedDailyTokens / 1_000_000;

  const totalHumanUsedMinutes =
    b.actualEvaluationMinutes +
    b.actualCorrectionMinutes +
    b.actualMaintenanceMinutes;

  const allClean =
    u.privateEgressViolations === 0 &&
    u.paidMisrouteCount === 0 &&
    u.unauthorizedPublishCount === 0 &&
    u.unauthorizedPaymentCount === 0;

  return {
    generatedAt: now.toISOString(),
    recomputableVersion: "k16-dual-v1",
    utilizationAndStability: {
      utilizationRatio,
      utilizationPct: Number((utilizationRatio * 100).toFixed(2)),
      verifiedDailyTokens: u.verifiedDailyTokens,
      effectiveDailyLimit: u.effectiveDailyLimit,
      totalBucketRequests,
      avgActualTokensPerRequest,
      rollingRpmPeak: u.rollingRpmPeak,
      inFlightSlotSecondsRatio: safeRatio(
        u.inFlightSlotSeconds,
        u.totalAvailableSlotSeconds,
      ),
      nonEmptyQueueMinutes: u.nonEmptyQueueMinutes,
      reachableTokens: u.reachableTokens,
      utilizationGapTokens,
      unusedQuotaBreakdown: { ...u.unusedQuotaBreakdown },
      requestsByBucket: { ...u.requestsByBucket },
      stability: {
        rate429Ratio: safeRatio(u.rate429Count, u.totalAttempts),
        rate429Count: u.rate429Count,
        quota429Count: u.quota429Count,
        unreconciledTokens: u.unreconciledTokens,
        emptyContentRatio: safeRatio(
          u.emptyContentCount,
          u.completedResponsesCount,
        ),
        retryAmplification: safeRatio(u.totalAttempts, u.uniqueTasks),
        coreRefreshP95Ms: u.coreRefreshP95Ms,
        realtimeQueueWaitP95Ms: u.realtimeQueueWaitP95Ms,
        vmIncrementalCostPerMillionTokensJpy:
          millionTokens > 0
            ? Number((u.vmIncrementalCostJpy / millionTokens).toFixed(2))
            : null,
        zeroToleranceViolations: {
          privateEgressViolations: u.privateEgressViolations,
          paidMisrouteCount: u.paidMisrouteCount,
          unauthorizedPublishCount: u.unauthorizedPublishCount,
          unauthorizedPaymentCount: u.unauthorizedPaymentCount,
          allClean,
        },
      },
    },
    businessValue: {
      data: {
        verifiedAssetsPerMillionTokens:
          b.verifiedDailyTokens > 0
            ? Number(
                (
                  b.newVerifiedIndependentAssets /
                  (b.verifiedDailyTokens / 1_000_000)
                ).toFixed(2),
              )
            : null,
        qualifiedPassRate: safeRatio(
          b.newVerifiedIndependentAssets,
          b.expectedAssetOutputs,
        ),
        reused7dRatio: safeRatio(b.reused7dAssets, b.totalVerifiedAssets),
        correction30dRatio: safeRatio(
          b.corrected30dAssets,
          b.totalVerifiedAssets,
        ),
        unknownRatio: safeRatio(b.unknownOutputCount, b.expectedAssetOutputs),
        versionMismergeRatio: safeRatio(
          b.versionMismergeCount,
          b.totalLinkDecisions,
        ),
      },
      humanEfficiency: {
        qualifiedCandidatesPerHour: safeRatio(
          b.qualifiedCandidatesConfirmed,
          b.activeEvaluationHours,
        ),
        netSavedMinutes: Number(
          (b.baselineHumanMinutesForSameLoad - totalHumanUsedMinutes).toFixed(2),
        ),
        reviewMinutesPer100Items:
          b.reviewedItemsCount > 0
            ? Number(
                ((b.actualEvaluationMinutes / b.reviewedItemsCount) * 100).toFixed(
                  2,
                ),
              )
            : null,
        duplicateClaimRatio: safeRatio(
          b.duplicateClaimsCount,
          b.totalClaimsCount,
        ),
      },
      ranking: {
        top20HitRate: safeRatio(b.top20ApprovedCount, b.top20ShownCount),
        top20ApprovedCount: b.top20ApprovedCount,
        top20FillRate: safeRatio(b.top20ShownCount, b.top20TargetSlots),
        weightedMissedHighValueCount: b.weightedMissedHighValueCount,
      },
      price: {
        e1MedianAbsoluteErrorJpy: b.e1MedianAbsoluteErrorJpy,
        e1DirectionalBiasJpy: b.e1DirectionalBiasJpy,
        p25P75CoverageRatio: safeRatio(
          b.e1P25P75CoveredCount,
          b.e1EvaluableCount,
        ),
        evaluableRatio: safeRatio(
          b.e1EvaluableCount,
          b.e1TotalCandidatesCount,
        ),
      },
      operationsAndSelfImprovement: {
        realizedContribution30dJpy: b.realizedContribution30dJpy,
        unsoldInventoryCount: b.unsoldInventoryCount,
        ruleNetSavedMinutes: Number(
          (
            b.ruleSavedHumanMinutes - b.ruleNewErrorAndMaintenanceMinutes
          ).toFixed(2),
        ),
        repeatErrorPer1000:
          b.totalAuditedItems > 0
            ? Number(
                ((b.repeatErrorCount / b.totalAuditedItems) * 1000).toFixed(2),
              )
            : null,
        offlineResilienceRatio: safeRatio(
          b.offlineCompletedCoreOps,
          b.totalCoreOpsDuringOutage,
        ),
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Prometheus Exposition Text Exporter (strictly low-cardinality labels;
// NEVER emits listing IDs, raw titles, or private fields).
// ---------------------------------------------------------------------------

function sanitizePromLabel(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 64);
}

export function formatAiPrometheusMetrics(input: {
  provider: string;
  model: string;
  forecast: SprintCapacityForecast;
  gate: ConditionalSprintGateDecision;
  dashboards: DualAiDashboardsSnapshot;
}): string {
  const provider = sanitizePromLabel(input.provider);
  const model = sanitizePromLabel(input.model);
  const u = input.dashboards.utilizationAndStability;
  const b = input.dashboards.businessValue;
  const lines: string[] = [
    "# HELP tokusatsu_ai_daily_tokens_used Verified daily token usage in current UTC window.",
    "# TYPE tokusatsu_ai_daily_tokens_used gauge",
    `tokusatsu_ai_daily_tokens_used{provider="${provider}",model="${model}"} ${u.verifiedDailyTokens}`,
    "# HELP tokusatsu_ai_daily_tokens_limit Effective daily token limit in current UTC window.",
    "# TYPE tokusatsu_ai_daily_tokens_limit gauge",
    `tokusatsu_ai_daily_tokens_limit{provider="${provider}",model="${model}"} ${u.effectiveDailyLimit}`,
    "# HELP tokusatsu_ai_utilization_ratio Daily verified token utilization ratio.",
    "# TYPE tokusatsu_ai_utilization_ratio gauge",
    `tokusatsu_ai_utilization_ratio{provider="${provider}",model="${model}"} ${u.utilizationRatio}`,
    "# HELP tokusatsu_ai_reachable_tokens Predicted reachable tokens for remaining UTC window.",
    "# TYPE tokusatsu_ai_reachable_tokens gauge",
    `tokusatsu_ai_reachable_tokens{provider="${provider}",limiting_factor="${sanitizePromLabel(input.forecast.limitingFactor)}"} ${input.forecast.reachableTokens}`,
    "# HELP tokusatsu_ai_remaining_slot_seconds Usable remaining slot seconds in current UTC window.",
    "# TYPE tokusatsu_ai_remaining_slot_seconds gauge",
    `tokusatsu_ai_remaining_slot_seconds{provider="${provider}"} ${input.forecast.usableSlotSecondsRemaining}`,
    "# HELP tokusatsu_ai_sprint_allowed Whether conditional sprint is currently allowed (1=yes, 0=no).",
    "# TYPE tokusatsu_ai_sprint_allowed gauge",
    `tokusatsu_ai_sprint_allowed{provider="${provider}",quota_band="${sanitizePromLabel(input.gate.quotaBand)}"} ${input.gate.sprintAllowed ? 1 : 0}`,
    "# HELP tokusatsu_ai_urgent_realtime_allowed Whether urgent realtime requests are allowed (1=yes, 0=no).",
    "# TYPE tokusatsu_ai_urgent_realtime_allowed gauge",
    `tokusatsu_ai_urgent_realtime_allowed{provider="${provider}"} ${input.gate.urgentRealtimeAllowed ? 1 : 0}`,
    "# HELP tokusatsu_ai_rolling_rpm_peak Peak rolling 60s request rate.",
    "# TYPE tokusatsu_ai_rolling_rpm_peak gauge",
    `tokusatsu_ai_rolling_rpm_peak{provider="${provider}"} ${u.rollingRpmPeak}`,
    "# HELP tokusatsu_ai_rate_429_total Count of rate_limit_error 429 responses.",
    "# TYPE tokusatsu_ai_rate_429_total counter",
    `tokusatsu_ai_rate_429_total{provider="${provider}"} ${u.stability.rate429Count}`,
    "# HELP tokusatsu_ai_quota_429_total Count of insufficient_quota 429 responses.",
    "# TYPE tokusatsu_ai_quota_429_total counter",
    `tokusatsu_ai_quota_429_total{provider="${provider}"} ${u.stability.quota429Count}`,
    "# HELP tokusatsu_ai_unreconciled_tokens Absolute token drift between local ledger and upstream headers.",
    "# TYPE tokusatsu_ai_unreconciled_tokens gauge",
    `tokusatsu_ai_unreconciled_tokens{provider="${provider}"} ${u.stability.unreconciledTokens}`,
    "# HELP tokusatsu_ai_core_refresh_p95_ms Core price refresh p95 latency in milliseconds.",
    "# TYPE tokusatsu_ai_core_refresh_p95_ms gauge",
    `tokusatsu_ai_core_refresh_p95_ms ${u.stability.coreRefreshP95Ms}`,
    "# HELP tokusatsu_ai_zero_tolerance_clean Zero-tolerance safety status (1=clean, 0=violation).",
    "# TYPE tokusatsu_ai_zero_tolerance_clean gauge",
    `tokusatsu_ai_zero_tolerance_clean ${u.stability.zeroToleranceViolations.allClean ? 1 : 0}`,
    "# HELP tokusatsu_ai_business_net_saved_minutes Net human minutes saved.",
    "# TYPE tokusatsu_ai_business_net_saved_minutes gauge",
    `tokusatsu_ai_business_net_saved_minutes ${b.humanEfficiency.netSavedMinutes}`,
  ];

  lines.push(
    "# HELP tokusatsu_ai_bucket_requests_total Request count per logical business bucket.",
    "# TYPE tokusatsu_ai_bucket_requests_total counter",
  );
  for (const [bucket, count] of Object.entries(u.requestsByBucket)) {
    lines.push(
      `tokusatsu_ai_bucket_requests_total{bucket="${sanitizePromLabel(bucket)}"} ${Math.max(0, count)}`,
    );
  }

  lines.push(
    "# HELP tokusatsu_ai_sprint_blocker Active sprint gate blocker indicators (1=active).",
    "# TYPE tokusatsu_ai_sprint_blocker gauge",
  );
  for (const blocker of input.gate.blockers) {
    lines.push(
      `tokusatsu_ai_sprint_blocker{reason="${sanitizePromLabel(blocker)}"} 1`,
    );
  }

  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Deterministic Replay Simulator (zero real upstream calls!)
// Supports: 1/2/3 slots, 12/20/30/45s service time, empty inventory, 7A backlog,
// UTC midnight rollover, 95% urgent realtime tasks, burst 429 & outage.
// ---------------------------------------------------------------------------

export const SEVEN_A_INVENTORY_FIXTURE: readonly SprintTaskInventorySlice[] = [
  {
    category: "title",
    eligibleItems: 42_000,
    avgBatchSize: 30,
    avgTokensPerRequest: 4_500,
    avgServiceSeconds: 10,
    whitelistedForLateBorrow: true,
  },
  {
    category: "detail",
    eligibleItems: 28_000,
    avgBatchSize: 8,
    avgTokensPerRequest: 9_600,
    avgServiceSeconds: 22,
    whitelistedForLateBorrow: true,
  },
  {
    category: "match",
    eligibleItems: 16_800,
    avgBatchSize: 6,
    avgTokensPerRequest: 12_500,
    avgServiceSeconds: 15,
    whitelistedForLateBorrow: true,
  },
  {
    category: "set_anomaly",
    eligibleItems: 4_200,
    avgBatchSize: 4,
    avgTokensPerRequest: 10_000,
    avgServiceSeconds: 18,
    whitelistedForLateBorrow: true,
  },
];

export type SprintReplayScenarioInput = {
  name: string;
  startUtc: Date;
  durationMinutes: number;
  slots: 1 | 2 | 3;
  rpmLimit: number;
  serviceSecondsOverride?: number;
  dailyTokenLimit?: number;
  initialCommittedTokens?: number;
  inventory: readonly SprintTaskInventorySlice[];
  burst429AtMinute?: number;
  outageMinutesRange?: [number, number];
  urgentRealtimeEventsAtMinutes?: readonly number[];
  sprintDisabled?: boolean;
  sprintShadow?: boolean;
  slotSafetyHeadroomRatio?: number;
};

export type SprintReplayScenarioResult = {
  name: string;
  realUpstreamCallsMade: 0;
  slots: number;
  rpmLimit: number;
  totalSimulatedMinutes: number;
  dayRolloverObserved: boolean;
  backgroundRequestsDispatched: number;
  urgentRealtimeRequestsDispatched: number;
  urgentRealtimeBlockedCount: number;
  totalTokensSimulated: number;
  finalQuotaBand: ConditionalSprintGateDecision["quotaBand"];
  peakRollingRpm: number;
  rate429Triggered: boolean;
  outageMinutesBlocked: number;
  emptyInventoryMinutes: number;
  utcCutoffMinutesBlocked: number;
};

/**
 * Pure local minute-by-minute deterministic simulator. Never touches network
 * or upstream APIs (`realUpstreamCallsMade` is strictly 0).
 */
export function simulateSprintScenario(
  input: SprintReplayScenarioInput,
): SprintReplayScenarioResult {
  const limit = input.dailyTokenLimit ?? 100_000_000;
  let committed = Math.max(0, input.initialCommittedTokens ?? 0);
  let currentDayKey = input.startUtc.toISOString().slice(0, 10);
  let dayRolloverObserved = false;

  const remainingInventory = input.inventory.map((slice) => ({
    ...slice,
    eligibleItems: Math.max(0, Math.floor(slice.eligibleItems)),
    avgServiceSeconds: input.serviceSecondsOverride ?? slice.avgServiceSeconds,
  }));

  const urgentSet = new Set(input.urgentRealtimeEventsAtMinutes ?? []);
  const policy = sprintPolicyConfigFromEnv({
    AI_SPRINT_DISABLED: input.sprintDisabled ? "true" : "false",
    AI_SPRINT_SHADOW: input.sprintShadow ? "true" : "false",
    AI_SPRINT_SLOT_HEADROOM_RATIO: String(input.slotSafetyHeadroomRatio ?? 0.2),
  });

  let backgroundRequestsDispatched = 0;
  let urgentRealtimeRequestsDispatched = 0;
  let urgentRealtimeBlockedCount = 0;
  let totalTokensSimulated = 0;
  let peakRollingRpm = 0;
  let rate429CountWindow = 0;
  let rate429Triggered = false;
  let outageMinutesBlocked = 0;
  let emptyInventoryMinutes = 0;
  let utcCutoffMinutesBlocked = 0;
  let effectiveRpm = input.rpmLimit;
  let effectiveSlots: number = input.slots;
  let lastQuotaBand: ConditionalSprintGateDecision["quotaBand"] = "under_80";

  for (let m = 0; m < input.durationMinutes; m += 1) {
    const now = new Date(input.startUtc.getTime() + m * 60_000);
    const dayKey = now.toISOString().slice(0, 10);
    if (dayKey !== currentDayKey) {
      currentDayKey = dayKey;
      dayRolloverObserved = true;
      committed = 0;
      rate429CountWindow = 0;
      effectiveRpm = input.rpmLimit;
      effectiveSlots = input.slots;
    }

    if (input.burst429AtMinute !== undefined && m === input.burst429AtMinute) {
      rate429CountWindow += 2;
      rate429Triggered = true;
      effectiveRpm = Math.max(1, Math.floor(effectiveRpm * 0.8));
      effectiveSlots = Math.max(1, effectiveSlots - 1);
    } else if (
      input.burst429AtMinute !== undefined &&
      m === input.burst429AtMinute + 15
    ) {
      rate429CountWindow = 0;
    }

    const inOutage = Boolean(
      input.outageMinutesRange &&
        m >= input.outageMinutesRange[0] &&
        m < input.outageMinutesRange[1],
    );
    if (inOutage) outageMinutesBlocked += 1;

    const totalEligibleRequests = remainingInventory.reduce(
      (sum, slice) =>
        sum +
        (slice.eligibleItems > 0
          ? Math.ceil(slice.eligibleItems / Math.max(1, slice.avgBatchSize))
          : 0),
      0,
    );
    if (totalEligibleRequests === 0) emptyInventoryMinutes += 1;

    const safeAvailable = Math.max(
      0,
      limit - committed - Math.ceil(limit * 0.01),
    );
    const gate = evaluateConditionalSprintGate(
      {
        now,
        effectiveDailyLimit: limit,
        committedTokens: committed,
        safeAvailableTokens: safeAvailable,
        reconciliationDriftRatio: 0,
        egressDisabled: false,
        backgroundDisabled: false,
        sprintDisabled: policy.sprintDisabled,
        sprintShadow: policy.sprintShadow,
        pendingHumanReviews: 0,
        rate429CountLast15m: rate429CountWindow,
        upstreamOutageOrCircuitOpen: inOutage,
        eligibleRequestCount: totalEligibleRequests,
        requestedCategory: "title",
        singleUrgentReservationTokens: 4_096,
      },
      policy,
    );
    lastQuotaBand = gate.quotaBand;
    if (gate.blockers.includes("utc_midnight_cutoff")) {
      utcCutoffMinutesBlocked += 1;
    }

    let dispatchesThisMinute = 0;

    if (urgentSet.has(m)) {
      if (gate.urgentRealtimeAllowed && dispatchesThisMinute < 10) {
        urgentRealtimeRequestsDispatched += 1;
        dispatchesThisMinute += 1;
        committed += 3_000;
        totalTokensSimulated += 3_000;
      } else {
        urgentRealtimeBlockedCount += 1;
      }
    }

    const allowBg = gate.normalBackgroundAllowed || gate.sprintAllowed;
    if (allowBg && totalEligibleRequests > 0) {
      const firstSlice = remainingInventory.find((s) => s.eligibleItems > 0);
      if (firstSlice) {
        const slotCapacityThisMin = Math.floor(
          (effectiveSlots * 60) / Math.max(1, firstSlice.avgServiceSeconds),
        );
        const rpmBudgetThisMin = Math.max(
          0,
          Math.min(10, effectiveRpm) - dispatchesThisMinute,
        );
        const maxReqsThisMin = Math.max(
          0,
          Math.min(slotCapacityThisMin, rpmBudgetThisMin),
        );
        let dispatched = 0;
        while (dispatched < maxReqsThisMin) {
          const activeSlice = remainingInventory.find(
            (s) => s.eligibleItems > 0,
          );
          if (!activeSlice) break;
          // Respect 95% hard stop mid-minute
          if (
            (committed + activeSlice.avgTokensPerRequest) / limit >=
            policy.stopRatio
          ) {
            break;
          }
          // If under 80%, don't cross 80% when sprint is not allowed
          if (
            !gate.sprintAllowed &&
            (committed + activeSlice.avgTokensPerRequest) / limit >=
              policy.degradeRatio
          ) {
            break;
          }
          activeSlice.eligibleItems = Math.max(
            0,
            activeSlice.eligibleItems - activeSlice.avgBatchSize,
          );
          committed += activeSlice.avgTokensPerRequest;
          totalTokensSimulated += activeSlice.avgTokensPerRequest;
          backgroundRequestsDispatched += 1;
          dispatchesThisMinute += 1;
          dispatched += 1;
        }
      }
    }

    peakRollingRpm = Math.max(peakRollingRpm, dispatchesThisMinute);
  }

  return {
    name: input.name,
    realUpstreamCallsMade: 0,
    slots: input.slots,
    rpmLimit: input.rpmLimit,
    totalSimulatedMinutes: input.durationMinutes,
    dayRolloverObserved,
    backgroundRequestsDispatched,
    urgentRealtimeRequestsDispatched,
    urgentRealtimeBlockedCount,
    totalTokensSimulated,
    finalQuotaBand: lastQuotaBand,
    peakRollingRpm,
    rate429Triggered,
    outageMinutesBlocked,
    emptyInventoryMinutes,
    utcCutoffMinutesBlocked,
  };
}
