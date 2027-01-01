// K05: Global Account-Level Concurrency, Rolling-Window Pacing & Redis Fail-Closed Admission.
// K07: Recovery Ramp-Up Wave Control (10% -> 25% -> 50% -> 100%) after outage.
//
// Coordinates ALL external AI attempts (and retries) across multiple API replicas
// and workers using one atomic Redis Lua script driven by Redis server TIME:
// - Hard rolling 60s cap <= 10 RPM (never exceeded even across replicas)
// - Total effective RPM default 9, background RPM default 7 (reserves 2 RPM for realtime)
// - Global in-flight leases <= 3 (with lease TTL + renewal + stale lease reaping)
// - Background in-flight <= backgroundMaxConcurrency (canary 1 -> 2 via env, reserving >=1 slot for realtime)
// - Queueing & retry backoff NEVER hold an in-flight lease
// - Fail-closed when Redis is required/configured and unreachable (zero unaccounted egress)

import { randomUUID } from "node:crypto";
import {
  MEGASEEK_ADMISSION_CLEAN_SUCCESSES_PER_STEP,
  MEGASEEK_ADMISSION_CLEAN_WINDOW_MS,
  MEGASEEK_BACKGROUND_MAX_CONCURRENCY,
  MEGASEEK_BACKGROUND_RPM_LIMIT,
  MEGASEEK_CONCURRENCY_CAP_CLEAN_PROBE_MS,
  MEGASEEK_CONCURRENCY_CAP_HOLD_MS,
  MEGASEEK_CONCURRENCY_CAP_MAX_HOLD_MS,
  MEGASEEK_CONCURRENCY_RAMP_STAGGER_MS,
  MEGASEEK_DISPATCH_MIN_SPACING_MS,
  MEGASEEK_HARD_RPM_LIMIT,
  MEGASEEK_IDLE_SLOT_BORROW_429_COOLDOWN_MS,
  MEGASEEK_IDLE_SLOT_BORROW_429_FULL_CLEAN_STREAK,
  MEGASEEK_IDLE_SLOT_BORROW_429_PROBE_BG_RPM,
  MEGASEEK_IDLE_SLOT_BORROW_429_PROBE_CLEAN_STREAK,
  MEGASEEK_IDLE_SLOT_BORROW_429_PROBE_MIN_SPACING_MS,
  MEGASEEK_IDLE_SLOT_BORROW_429_SHORT_COOLDOWN_MS,
  MEGASEEK_IDLE_SLOT_BORROW_IDLE_MS,
  MEGASEEK_IDLE_SLOT_BORROW_STARTUP_WARMUP_MS,
  MEGASEEK_MAX_CONCURRENCY,
  MEGASEEK_RPM_LIMIT,
  MEGASEEK_TPM_PACING_BUDGET_PER_MIN,
} from "./ai-config.js";
import type { AiOpsSwitches } from "./ai-ops-switches.js";

export type AdmissionPriority = "realtime" | "high" | "background";
export type AdmissionQuotaState = "normal" | "degraded" | "stopped";
export type RateLimitRecoveryStage =
  | "normal"
  | "cooldown"
  | "rate_rebound"
  | "borrow_short_cooldown"
  | "borrow_streak_wait"
  | "borrow_probe";

export type RateLimitRecoverySnapshot = {
  enabled: boolean;
  stage: RateLimitRecoveryStage;
  rateMultiplier: number;
  backgroundSlotPenalty: number;
  post429CleanSuccessStreak: number;
  probeCleanStreakTarget: number;
  fullCleanStreakTarget: number;
  recent429CountInFullWindow: number;
  escalationLevel: number;
  activeShortCooldownMs: number;
  fullCooldownMs: number;
  shortCooldownRemainingMs: number;
  fullCooldownRemainingMs: number;
  probeBgRpmCap: number;
  probeMinSpacingMs: number;
  activeMinSpacingMs: number;
  probeActive: boolean;
};

export type ConcurrencyRampReason =
  | "none"
  | "startup"
  | "post_429_recovery"
  | "borrow_restore"
  | "target_increase";

export type ConcurrencyRampState = {
  enabled: boolean;
  active: boolean;
  targetBgConcurrency: number;
  rampedBgConcurrency: number;
  staggerMs: number;
  reason: ConcurrencyRampReason;
  nextSlotUnlockAtMs: number | null;
  nextSlotUnlockInMs: number;
  lastStepAtMs: number | null;
};

export type DispatchPacingState = {
  enabled: boolean;
  minSpacingMs: number;
  probeMinSpacingMs: number;
  effectiveMinSpacingMs: number;
  lastDispatchAtMs: number | null;
};

export type LearnedConcurrencyCapProbeState =
  | "disabled"
  | "inactive"
  | "capped"
  | "waiting_clean_window"
  | "probe_ready"
  | "probing";

export type LearnedConcurrencyCapReason =
  | "rate_limit_429_at_peak_concurrency_3"
  | "probe_429_at_concurrency_3";

export type LearnedConcurrencyCapSnapshot = {
  enabled: boolean;
  learnedConcurrencyCap: number | null;
  capReason: LearnedConcurrencyCapReason | null;
  capUntil: string | null;
  capUntilMs: number | null;
  capPersisted?: boolean;
  capRestoredAt?: string | null;
  restoredCap?: number | null;
  capRemainingMs: number;
  probeState: LearnedConcurrencyCapProbeState;
  cleanWindowMs: number;
  cleanElapsedMs: number;
  cleanRemainingMs: number;
  holdMs: number;
  maxHoldMs: number;
  failureEscalations: number;
  probeLeaseId: string | null;
  probeStartedAt: string | null;
  lastProbeAt: string | null;
  lastProbeOutcome: "succeeded" | "failed_429" | "inconclusive" | null;
  // R33 observability: last 429 classified low-TPM noise (probe-exempt)
  lastRateLimitLowTpmNoise?: boolean;
  // R36 observability: noise 429s that did not drop a background slot
  noiseSlotPenaltySkippedCount?: number;
  // R39 observability: noise 429s that did not throttle rateMultiplier
  noiseRateThrottleSkippedCount?: number;
};

export type TpmPacingSnapshot = {
  enabled: boolean;
  learnedTpmBudgetPerMin: number | null;
  learnedTpmTriggeredAt: string | null;
  budgetPerMin: number;
  rollingTpm60s: number;
  peakTpm15m: number;
  headroomTokens60s: number;
  // R21 learning-curve observability
  tpmBudgetCeilingPerMin: number;
  tpmBudgetAdjustCount: number;
  tpmBudgetLastAdjustAt: string | null;
  tpmBudgetProbeState: "inactive" | "holding" | "probing_up" | "at_ceiling";
  // R22 persistence observability
  tpmBudgetNextProbeAt: string | null;
  learnedTpmTriggeredAtRestored: boolean;
  // R23 estimate safety factor applied to dispatch reservations
  tpmEstimateSafetyFactor: number;
  // R28 clean-window decay of the safety factor (base -> floor 1.15)
  tpmEstimateSafetyFactorEffective: number;
  tpmEstimateSafetyCleanMs: number | null;
  // R29 earned partial-snapback credit (ms of decay credit)
  tpmSafetySnapbackCreditMs: number;
  // R24 429-cycle observability
  tpmConc3BudgetFactor: number;
  // R48 clean-window step-up of the conc3 factor (R51 cap base+0.025)
  tpmConc3BudgetFactorEffective: number;
  tpmConc3FactorStepUpCapDelta: number;
  tpmConc3GateCount: number;
  tpmRelearnAny429Enabled: boolean;
  tpmRelearnAny429Count: number;
  // R30: conc3/probe 429s far from the TPM budget line that were NOT learned
  // from (concurrency signal, not a TPM signal).
  tpmRelearnFarFromLineSkippedCount: number;
  // R31: persisted pre-R30 far-from-line budget/line state repaired on restore
  tpmLegacyLineRepairCount: number;
  tpmLastRelearnSource: "conc3_cap" | "near_line_any_concurrency" | null;
  tpmLine429Tpm: number | null;
  tpmLine429At: string | null;
  tpmProbeUpLineCapPerMin: number | null;
  // R40 learned-budget floor observability
  tpmLearnedBudgetFloorPerMin: number;
  // R42: floor-regime probe-up steps that bypassed a line cap below budget
  tpmProbeUpFloorBypassCount: number;
  // R43: accelerated probe-up steps (clean >= 60m)
  tpmProbeUpAccelCount: number;
};

export type RateLimit429BurstSnapshot = {
  at: string;
  atMs: number;
  windowSeconds: number;
  dispatchesIn60s: number;
  dispatchOffsetsSec: number[];
  maxDispatchesIn1s: number;
  maxDispatchesIn5s: number;
  minDispatchGapMs: number | null;
  peakConcurrencyIn60s: number;
  tokensIn60s: number;
  activeAt429: number;
  effectiveBgAt429: number;
  stageAt429: RateLimitRecoveryStage;
};

export type DispatchBurstMetrics15m = {
  windowSeconds: number;
  dispatches15m: number;
  minDispatchGapMs15m: number | null;
  avgDispatchGapMs15m: number | null;
  p10DispatchGapMs15m: number | null;
  maxDispatchesIn1s15m: number;
  maxDispatchesIn5s15m: number;
  peakConcurrency15m: number;
  rollingTpm60s: number;
  peakTpm15m: number;
  pacingDenials15m: number;
  pacingWaitMs15m: number;
  avgPacingWaitMs15m: number | null;
  recent429BurstSnapshots: RateLimit429BurstSnapshot[];
};
export type IdleSlotBorrowBlockedReason =
  | "disabled"
  | "quota_not_normal"
  | "recovery_ramp_active"
  | "cooldown_active"
  | "rate_backoff_active"
  | "learned_concurrency_cap"
  | "recent_rate_limit_429"
  | "base_concurrency_below_2"
  | "no_spare_slot"
  | "realtime_in_flight"
  | "recent_realtime_activity"
  | "startup_idle_warmup";

export type ZeroIdleReasonKey =
  | "startup_warmup"
  | "cooldown_429"
  | "quota_stopped"
  | "rpm_or_pacing_wait"
  | "prefetch_miss_or_db_fetch"
  | "persist_or_dispatch_gap"
  | "no_pending_work"
  | "worker_poll_or_unscheduled";

export type AdmissionIdleHintKind =
  | "prefetch_miss_or_db_fetch"
  | "persist_handoff"
  | "no_pending_work"
  | "dispatch_gate_deferred";

export type ZeroIdleReasonBreakdown = {
  totalIdleIntervals: number;
  totalIdleSeconds: number;
  byReason: Record<ZeroIdleReasonKey, { count: number; seconds: number }>;
};

export type SlotUtilizationSnapshot = {
  windowSeconds: number;
  effectiveWindowSeconds: number;
  windowActualSeconds: number;
  isFullWindow: boolean;
  startupWarmupSeconds: number;
  inFlightSlotSeconds: number;
  bgInFlightSlotSeconds: number;
  availableSlotSeconds: number;
  effectiveBgAvailableSlotSeconds: number;
  utilizationRatio: number;
  bgUtilizationRatio: number;
  // R18 dual口径 aliases: vs effective bg slots / vs max concurrency slots
  utilVsEffBg: number;
  utilVsMaxConc: number;
  avgConcurrency: number;
  avgBgConcurrency: number;
  activeBusySeconds: number;
  fullSaturationSeconds: number;
  zeroActiveIdleSeconds: number;
  zeroActiveIdleRatio: number;
  zeroIdleReasons: ZeroIdleReasonBreakdown;
  activeCount: number;
  activeBackgroundCount: number;
  activeRealtimeCount: number;
  completedRequests: number;
  avgServiceSeconds: number | null;
  effectiveRpm: number;
};

const SLOT_UTILIZATION_WINDOW_MS = 15 * 60_000;
const SLOT_UTILIZATION_RETENTION_WINDOW_MS = 60 * 60_000;
const BURST_429_RETENTION_MS = 24 * 60 * 60_000;
const MAX_429_BURST_SNAPSHOTS = 20;
const MAX_COMPLETED_LEASE_SPANS = 5_000;
const MAX_IDLE_HINT_RECORDS = 2_000;

function computeBurstWindowStats(sortedTimestamps: readonly number[]): {
  minGapMs: number | null;
  avgGapMs: number | null;
  p10GapMs: number | null;
  maxIn1s: number;
  maxIn5s: number;
} {
  const n = sortedTimestamps.length;
  if (n === 0) {
    return {
      minGapMs: null,
      avgGapMs: null,
      p10GapMs: null,
      maxIn1s: 0,
      maxIn5s: 0,
    };
  }
  let maxIn1s = 1;
  let maxIn5s = 1;
  let left1s = 0;
  let left5s = 0;
  const gaps: number[] = [];
  let gapSum = 0;
  let minGapMs = Number.POSITIVE_INFINITY;
  for (let right = 0; right < n; right += 1) {
    const t = sortedTimestamps[right]!;
    if (right > 0) {
      const gap = Math.max(0, t - sortedTimestamps[right - 1]!);
      gaps.push(gap);
      gapSum += gap;
      if (gap < minGapMs) minGapMs = gap;
    }
    while (t - sortedTimestamps[left1s]! >= 1_000) left1s += 1;
    while (t - sortedTimestamps[left5s]! >= 5_000) left5s += 1;
    const count1s = right - left1s + 1;
    const count5s = right - left5s + 1;
    if (count1s > maxIn1s) maxIn1s = count1s;
    if (count5s > maxIn5s) maxIn5s = count5s;
  }
  gaps.sort((a, b) => a - b);
  const p10GapMs =
    gaps.length > 0
      ? gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * 0.1))]!
      : null;
  return {
    minGapMs: gaps.length > 0 ? Math.round(minGapMs) : null,
    avgGapMs: gaps.length > 0 ? Math.round(gapSum / gaps.length) : null,
    p10GapMs: p10GapMs !== null ? Math.round(p10GapMs) : null,
    maxIn1s,
    maxIn5s,
  };
}
const ZERO_IDLE_REASON_KEYS: readonly ZeroIdleReasonKey[] = [
  "startup_warmup",
  "cooldown_429",
  "quota_stopped",
  "rpm_or_pacing_wait",
  "prefetch_miss_or_db_fetch",
  "persist_or_dispatch_gap",
  "no_pending_work",
  "worker_poll_or_unscheduled",
];

export type AdmissionRedisClient = {
  eval(
    script: string,
    numberOfKeys: number,
    ...args: Array<string | number>
  ): Promise<unknown>;
};

export type GlobalAdmissionLease = {
  leaseId: string;
  generation: number;
  priority: AdmissionPriority;
  acquiredAtMs: number;
  expiresAtMs: number;
  renew: (leaseMs?: number) => Promise<boolean>;
  release: () => Promise<void>;
};

export type AdmissionAttemptResult =
  | {
      granted: true;
      lease: GlobalAdmissionLease;
      serverNowMs: number;
    }
  | {
      granted: false;
      reason:
        | "cooldown"
        | "quota_stopped"
        | "concurrency_full"
        | "background_concurrency_full"
        | "rpm_hard_cap"
        | "rpm_total_cap"
        | "rpm_background_cap"
        | "pacing_spacing"
        | "redis_unavailable";
      waitMs: number;
      serverNowMs: number;
    };

export type GlobalAdmissionConfig = {
  accountKey?: string;
  hardRpmLimit?: number;
  totalRpmLimit?: number;
  backgroundRpmLimit?: number;
  degradedBackgroundRpmLimit?: number;
  maxConcurrency?: number;
  backgroundMaxConcurrency?: number;
  degradedBackgroundMaxConcurrency?: number;
  idleSlotBorrowEnabled?: boolean;
  idleSlotBorrowIdleMs?: number;
  idleSlotBorrowStartupWarmupMs?: number;
  idleSlotBorrow429CooldownMs?: number;
  stepped429RecoveryEnabled?: boolean;
  idleSlotBorrow429ShortCooldownMs?: number;
  idleSlotBorrow429ProbeCleanStreak?: number;
  idleSlotBorrow429FullCleanStreak?: number;
  idleSlotBorrow429ProbeBgRpm?: number;
  idleSlotBorrow429ProbeMinSpacingMs?: number;
  dispatchPacingEnabled?: boolean;
  dispatchMinSpacingMs?: number;
  concurrencyRampEnabled?: boolean;
  concurrencyRampStaggerMs?: number;
  concurrencyCapLearningEnabled?: boolean;
  concurrencyCapHoldMs?: number;
  concurrencyCapMaxHoldMs?: number;
  concurrencyCapCleanProbeMs?: number;
  tpmPacingEnabled?: boolean;
  tpmPacingBudgetPerMin?: number;
  tpmBudgetProbeUpEnabled?: boolean;
  tpmEstimateSafetyFactor?: number;
  tpmSafetySnapbackCreditMs?: number;
  tpmConc3BudgetFactor?: number;
  tpmConc3FactorStepUpEnabled?: boolean;
  tpmConc3FactorStepUpCapDelta?: number;
  tpmRelearnAny429Enabled?: boolean;
  tpmLineHoldMs?: number;
  tpmLearnedBudgetFloorPerMin?: number;
  windowMs?: number;
  leaseMs?: number;
  cleanWindowMs?: number;
  cleanSuccessesPerStep?: number;
  idleCleanWindowMs?: number;
  redis?: AdmissionRedisClient;
  redisRequired?: boolean;
  now?: () => number;
  prefix?: string;
};

// Atomic Redis Lua script using Redis server TIME so clock skew between API
// replicas cannot bypass the 60s rolling window or leak concurrency leases.
//
// KEYS[1]: dispatch ZSET (member = leaseId, score = serverNowMs)
// KEYS[2]: background dispatch ZSET (member = leaseId, score = serverNowMs)
// KEYS[3]: active leases ZSET (member = leaseId, score = expiresAtMs)
// KEYS[4]: active background leases ZSET (member = leaseId, score = expiresAtMs)
// KEYS[5]: cooldown key (value = cooldownUntilMs)
// KEYS[6]: generation counter key
// KEYS[7]: last dispatch timestamp key
//
// ARGV[1]: priority ("realtime" | "high" | "background")
// ARGV[2]: leaseId
// ARGV[3]: windowMs (60000)
// ARGV[4]: hardRpmLimit (10)
// ARGV[5]: totalRpmLimit (9)
// ARGV[6]: bgRpmLimit (7)
// ARGV[7]: maxConcurrency (3)
// ARGV[8]: bgMaxConcurrency (1 or 2)
// ARGV[9]: leaseMs (60000)
// ARGV[10]: minSpacingMs (optional pacing)
// ARGV[11]: quotaState ("normal" | "degraded" | "stopped")
const REDIS_ADMIT_LUA = `
local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local dispatchKey = KEYS[1]
local bgDispatchKey = KEYS[2]
local activeKey = KEYS[3]
local activeBgKey = KEYS[4]
local cooldownKey = KEYS[5]
local genKey = KEYS[6]
local lastDispatchKey = KEYS[7]

local priority = ARGV[1]
local leaseId = ARGV[2]
local windowMs = tonumber(ARGV[3])
local hardRpm = tonumber(ARGV[4])
local totalRpm = tonumber(ARGV[5])
local bgRpm = tonumber(ARGV[6])
local maxConc = tonumber(ARGV[7])
local bgMaxConc = tonumber(ARGV[8])
local leaseMs = tonumber(ARGV[9])
local minSpacingMs = tonumber(ARGV[10])
local quotaState = ARGV[11]
local baseBgMaxConc = tonumber(ARGV[12]) or bgMaxConc

-- Prune expired rolling window dispatches and stale leases
local cutoff = nowMs - windowMs
redis.call('ZREMRANGEBYSCORE', dispatchKey, '-inf', cutoff)
redis.call('ZREMRANGEBYSCORE', bgDispatchKey, '-inf', cutoff)
redis.call('ZREMRANGEBYSCORE', activeKey, '-inf', nowMs)
redis.call('ZREMRANGEBYSCORE', activeBgKey, '-inf', nowMs)

if priority == 'background' and quotaState == 'stopped' then
  return {0, 'quota_stopped', windowMs, nowMs}
end

local cd = tonumber(redis.call('GET', cooldownKey) or '0')
if cd > nowMs then
  return {0, 'cooldown', math.max(1, cd - nowMs), nowMs}
end

local activeCount = redis.call('ZCARD', activeKey)
if activeCount >= maxConc then
  local oldest = redis.call('ZRANGE', activeKey, 0, 0, 'WITHSCORES')
  local wait = 250
  if oldest[2] then wait = math.max(50, math.min(5000, tonumber(oldest[2]) - nowMs)) end
  return {0, 'concurrency_full', wait, nowMs}
end

if priority == 'background' then
  local activeBgCount = redis.call('ZCARD', activeBgKey)
  local effectiveBgLimit = bgMaxConc
  if activeCount > activeBgCount then
    effectiveBgLimit = math.min(bgMaxConc, baseBgMaxConc)
  end
  if activeBgCount >= effectiveBgLimit then
    local oldestBg = redis.call('ZRANGE', activeBgKey, 0, 0, 'WITHSCORES')
    local wait = 250
    if oldestBg[2] then wait = math.max(50, math.min(5000, tonumber(oldestBg[2]) - nowMs)) end
    return {0, 'background_concurrency_full', wait, nowMs}
  end
end

local totalCount = redis.call('ZCARD', dispatchKey)
if totalCount >= hardRpm then
  local oldest = redis.call('ZRANGE', dispatchKey, 0, 0, 'WITHSCORES')
  local wait = oldest[2] and math.max(1, tonumber(oldest[2]) + windowMs - nowMs) or 1000
  return {0, 'rpm_hard_cap', wait, nowMs}
end

if priority ~= 'realtime' and totalCount >= totalRpm then
  local oldest = redis.call('ZRANGE', dispatchKey, 0, 0, 'WITHSCORES')
  local wait = oldest[2] and math.max(1, tonumber(oldest[2]) + windowMs - nowMs) or 1000
  return {0, 'rpm_total_cap', wait, nowMs}
end

if priority == 'background' then
  local bgCount = redis.call('ZCARD', bgDispatchKey)
  if bgCount >= bgRpm then
    local oldestBg = redis.call('ZRANGE', bgDispatchKey, 0, 0, 'WITHSCORES')
    local wait = oldestBg[2] and math.max(1, tonumber(oldestBg[2]) + windowMs - nowMs) or 1000
    return {0, 'rpm_background_cap', wait, nowMs}
  end
end

if minSpacingMs > 0 and priority ~= 'realtime' then
  local lastAt = tonumber(redis.call('GET', lastDispatchKey) or '0')
  if lastAt > 0 and (nowMs - lastAt) < minSpacingMs then
    return {0, 'pacing_spacing', minSpacingMs - (nowMs - lastAt), nowMs}
  end
end

local gen = redis.call('INCR', genKey)
local expiresAt = nowMs + leaseMs
redis.call('ZADD', dispatchKey, nowMs, leaseId)
redis.call('PEXPIRE', dispatchKey, windowMs + 5000)
if priority == 'background' then
  redis.call('ZADD', bgDispatchKey, nowMs, leaseId)
  redis.call('PEXPIRE', bgDispatchKey, windowMs + 5000)
  redis.call('ZADD', activeBgKey, expiresAt, leaseId)
  redis.call('PEXPIRE', activeBgKey, leaseMs + 5000)
end
redis.call('ZADD', activeKey, expiresAt, leaseId)
redis.call('PEXPIRE', activeKey, leaseMs + 5000)
redis.call('SET', lastDispatchKey, tostring(nowMs), 'PX', windowMs)

return {1, gen, expiresAt, nowMs}
`;

const REDIS_RENEW_LUA = `
local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local activeKey = KEYS[1]
local activeBgKey = KEYS[2]
local leaseId = ARGV[1]
local leaseMs = tonumber(ARGV[2])

local existing = redis.call('ZSCORE', activeKey, leaseId)
if not existing then
  return 0
end
local expiresAt = nowMs + leaseMs
redis.call('ZADD', activeKey, expiresAt, leaseId)
redis.call('PEXPIRE', activeKey, leaseMs + 5000)
if redis.call('ZSCORE', activeBgKey, leaseId) then
  redis.call('ZADD', activeBgKey, expiresAt, leaseId)
  redis.call('PEXPIRE', activeBgKey, leaseMs + 5000)
end
return 1
`;

const REDIS_RELEASE_LUA = `
local activeKey = KEYS[1]
local activeBgKey = KEYS[2]
local leaseId = ARGV[1]
local removed = redis.call('ZREM', activeKey, leaseId)
redis.call('ZREM', activeBgKey, leaseId)
return removed
`;

const REDIS_SET_COOLDOWN_LUA = `
local cooldownKey = KEYS[1]
local untilMs = tonumber(ARGV[1])
local ttlMs = tonumber(ARGV[2])
local existing = tonumber(redis.call('GET', cooldownKey) or '0')
if untilMs > existing then
  redis.call('SET', cooldownKey, tostring(untilMs), 'PX', math.max(1, ttlMs))
  return 1
end
return 0
`;

export class AdmissionRedisUnavailableError extends Error {
  readonly code = "AI_ADMISSION_REDIS_UNAVAILABLE";
  constructor(message = "Redis admission controller unavailable; failing closed to prevent unaccounted egress") {
    super(message);
    this.name = "AdmissionRedisUnavailableError";
  }
}

/**
 * K07 Recovery ramp-up controller: after an outage ends, caps effective throughput
 * through staged waves (10% -> 25% -> 50% -> 100%) to prevent recovery flood bursts.
 */
export class RecoveryRampController {
  private recoveryStartedAtMs: number | null = null;
  private readonly stages = [
    { durationMs: 5 * 60_000, ratio: 0.1 },
    { durationMs: 10 * 60_000, ratio: 0.25 },
    { durationMs: 15 * 60_000, ratio: 0.5 },
  ] as const;

  triggerRecovery(nowMs: number): void {
    this.recoveryStartedAtMs = nowMs;
  }

  clear(): void {
    this.recoveryStartedAtMs = null;
  }

  currentRatio(nowMs: number): number {
    if (this.recoveryStartedAtMs === null) return 1;
    let elapsed = Math.max(0, nowMs - this.recoveryStartedAtMs);
    for (const stage of this.stages) {
      if (elapsed < stage.durationMs) return stage.ratio;
      elapsed -= stage.durationMs;
    }
    this.recoveryStartedAtMs = null;
    return 1;
  }
}

export class GlobalAiAdmissionController {
  private readonly accountKey: string;
  private readonly hardRpmLimit: number;
  private readonly baseTotalRpmLimit: number;
  private baseBackgroundRpmLimit: number;
  private readonly degradedBackgroundRpmLimit: number;
  private readonly maxConcurrency: number;
  private backgroundMaxConcurrency: number;
  private readonly degradedBackgroundMaxConcurrency: number;
  private idleSlotBorrowEnabled: boolean;
  private readonly idleSlotBorrowIdleMs: number;
  private idleSlotBorrowStartupWarmupMs: number;
  private readonly idleSlotBorrow429CooldownMs: number;
  private stepped429RecoveryEnabled: boolean;
  private idleSlotBorrow429ShortCooldownMs: number;
  private idleSlotBorrow429ProbeCleanStreak: number;
  private idleSlotBorrow429FullCleanStreak: number;
  private idleSlotBorrow429ProbeBgRpm: number;
  private idleSlotBorrow429ProbeMinSpacingMs: number;
  private dispatchPacingEnabled: boolean;
  private dispatchMinSpacingMs: number;
  private concurrencyRampEnabled: boolean;
  private concurrencyRampStaggerMs: number;
  private concurrencyCapLearningEnabled: boolean;
  private concurrencyCapHoldMs: number;
  private concurrencyCapMaxHoldMs: number;
  private concurrencyCapCleanProbeMs: number;
  private tpmPacingEnabled: boolean;
  private tpmPacingBudgetPerMin: number;
  private readonly windowMs: number;
  private readonly leaseMs: number;
  private readonly cleanWindowMs: number;
  private readonly cleanSuccessesPerStep: number;
  private readonly idleCleanWindowMs: number;
  private readonly prefix: string;
  private readonly now: () => number;
  private readonly createdAtMs: number;
  private redis?: AdmissionRedisClient;
  private redisRequired: boolean;

  // Dynamic backoff state after rate_limit_error (K04/K05/R13)
  private rateMultiplier = 1;
  private backgroundSlotPenalty = 0;
  private cleanSuccessStreak = 0;
  private post429CleanSuccessStreak = 0;
  private probeFailureEscalations = 0;
  private lastRateLimitAtMs = 0;
  // R33: true when the most recent 429 was low-TPM noise at concurrency<=2
  // while a learned cap was active (R30 classification). Such a 429 must not
  // reset the slot-3 probe clean window nor block the probe borrow stage.
  private lastRateLimitLowTpmNoise = false;
  private noiseSlotPenaltySkippedCount = 0;
  private noiseRateThrottleSkippedCount = 0;
  private lastRecoveryStepAtMs = 0;
  private readonly recentRateLimit429Timestamps: number[] = [];

  // R9 idle slot borrowing realtime activity tracking (local + Redis-backed leases)
  private lastRealtimeAtMs = 0;
  private readonly activeRealtimeLeases = new Map<string, number>();

  // R10 in-flight lease & 15-minute slot-second utilization telemetry (tracked for BOTH Redis & local modes)
  private readonly trackedActiveLeases = new Map<
    string,
    { priority: AdmissionPriority; acquiredAtMs: number; expiresAtMs: number }
  >();
  private readonly trackedDispatches: Array<{
    at: number;
    priority: AdmissionPriority;
    leaseId: string;
  }> = [];
  private readonly completedLeaseSpans: Array<{
    priority: AdmissionPriority;
    startedAtMs: number;
    endedAtMs: number;
  }> = [];

  // R14 zero-idle attribution telemetry (mutually exclusive reason breakdown)
  private firstLeaseAcquiredAtMs = 0;
  private readonly cooldownSpans: Array<{ startedAtMs: number; endedAtMs: number }> = [];
  private readonly rpmDeniedTimestamps: number[] = [];
  private readonly idleHints: Array<{
    kind: AdmissionIdleHintKind;
    startedAtMs: number;
    endedAtMs: number;
  }> = [];

  // R16 concurrency ramp-up stagger & pre-429 burst telemetry
  private rampCurrentSlots = 1;
  private rampNextUnlockAtMs = 0;
  private rampLastStepAtMs = 0;
  private rampLastObservedMs = 0;
  private rampReason: ConcurrencyRampReason = "none";
  private lastTrackedDispatchAtMs = 0;
  private readonly pacingDenialEvents: Array<{ atMs: number; waitMs: number }> = [];
  private readonly pacingWaitEvents: Array<{ atMs: number; waitMs: number }> = [];
  private readonly recent429BurstSnapshots: RateLimit429BurstSnapshot[] = [];

  // R16b learned concurrency cap & clean-window single-probe state
  private learnedConcurrencyCap: number | null = null;
  private learnedCapReason: LearnedConcurrencyCapReason | null = null;
  private learnedCapUntilMs = 0;
  private learnedCapCleanWindowAnchorMs = 0;
  private capPersisted = false;
  private capRestoredAtMs = 0;
  private restoredCapValue: number | null = null;
  private learnedTpmTriggeredAtMs = 0;
  private capRestoreAttempted = false;
  private capRestoreInFlight: Promise<void> | null = null;
  private learnedTpmBudgetPerMin: number | null = null;
  private tpmBudgetProbeUpEnabled = true;
  private tpmEstimateSafetyFactor = 1.3;
  // R29: configured credit + credit earned at the latest long-clean 429
  private tpmSafetySnapbackCreditMs = 60 * 60_000;
  private tpmSafetySnapbackEarnedMs = 0;
  // R24: budget multiplier while a 3rd concurrent upstream lease would open.
  private tpmConc3BudgetFactor = 0.85;
  // R48: step the conc3 factor up with clean time (R51 cap base+0.025).
  private tpmConc3FactorStepUpEnabled = true;
  private tpmConc3FactorStepUpCapDelta = 0.025;
  private tpmConc3GateCount = 0;
  // R24: re-learn TPM budget on ANY near-line 429 (not only concurrency-3 ones)
  // and remember the observed 429 line so probe-up stops short of it.
  private tpmRelearnAny429Enabled = true;
  private tpmRelearnAny429Count = 0;
  private tpmRelearnFarFromLineSkippedCount = 0;
  private tpmLegacyLineRepairCount = 0;
  private tpmLastRelearnSource: "conc3_cap" | "near_line_any_concurrency" | null = null;
  private tpmLine429Tpm: number | null = null;
  private tpmLine429AtMs = 0;
  private tpmLineHoldMs = 180 * 60_000;
  private tpmLearnedBudgetFloorPerMin = 30_000;
  private tpmProbeUpFloorBypassCount = 0;
  private tpmProbeUpAccelCount = 0;
  private learnedTpmAdjustCount = 0;
  private learnedTpmLastAdjustAtMs = 0;
  private learnedTpmTriggeredAtRestored = false;
  private learnedCapFailures = 0;
  private learnedCapProbeLeaseId: string | null = null;
  private learnedCapProbeStartedAtMs = 0;
  private learnedCapLastProbeAtMs = 0;
  private learnedCapLastProbeOutcome:
    | "succeeded"
    | "failed_429"
    | "inconclusive"
    | null = null;
  private learnedCapLastReleasedProbe: {
    leaseId: string;
    startedAtMs: number;
    releasedAtMs: number;
  } | null = null;

  // R16b rolling 60s token throughput telemetry & optional TPM pacing
  private readonly dispatchedTokenEvents: Array<{
    atMs: number;
    tokens: number;
    leaseId?: string;
  }> = [];

  // R15 event-driven lease release listeners (0ms wakeup on slot free)
  private readonly leaseReleaseListeners = new Set<() => void>();

  // Local fallback state (used ONLY when Redis is not configured and not required)
  private localGeneration = 0;
  private localCooldownUntilMs = 0;
  private localLastDispatchMs = 0;
  private readonly localDispatches: Array<{ at: number; priority: AdmissionPriority; leaseId: string }> = [];
  private readonly localActive = new Map<string, { priority: AdmissionPriority; expiresAtMs: number }>();

  // Priority queue anti-starvation wait tracking
  private readonly waitingStarvationAgeMs = 30_000;
  readonly recoveryRamp = new RecoveryRampController();

  constructor(config: GlobalAdmissionConfig = {}) {
    this.accountKey = config.accountKey ?? "megaseek:default";
    this.hardRpmLimit = Math.max(1, Math.floor(config.hardRpmLimit ?? MEGASEEK_HARD_RPM_LIMIT));
    this.baseTotalRpmLimit = Math.max(
      1,
      Math.min(this.hardRpmLimit, Math.floor(config.totalRpmLimit ?? MEGASEEK_RPM_LIMIT)),
    );
    this.baseBackgroundRpmLimit = Math.max(
      1,
      Math.min(this.baseTotalRpmLimit, Math.floor(config.backgroundRpmLimit ?? MEGASEEK_BACKGROUND_RPM_LIMIT)),
    );
    this.degradedBackgroundRpmLimit = Math.max(
      1,
      Math.min(this.baseBackgroundRpmLimit, Math.floor(config.degradedBackgroundRpmLimit ?? 3)),
    );
    this.maxConcurrency = Math.max(1, Math.floor(config.maxConcurrency ?? MEGASEEK_MAX_CONCURRENCY));
    this.backgroundMaxConcurrency = Math.max(
      1,
      Math.min(
        Math.max(1, this.maxConcurrency - 1),
        Math.floor(config.backgroundMaxConcurrency ?? MEGASEEK_BACKGROUND_MAX_CONCURRENCY),
      ),
    );
    this.degradedBackgroundMaxConcurrency = Math.max(
      1,
      Math.min(this.backgroundMaxConcurrency, Math.floor(config.degradedBackgroundMaxConcurrency ?? 1)),
    );
    this.idleSlotBorrowEnabled = config.idleSlotBorrowEnabled ?? true;
    this.idleSlotBorrowIdleMs = Math.max(
      5_000,
      Math.min(600_000, Math.floor(config.idleSlotBorrowIdleMs ?? MEGASEEK_IDLE_SLOT_BORROW_IDLE_MS)),
    );
    this.idleSlotBorrowStartupWarmupMs = Math.max(
      0,
      Math.min(
        this.idleSlotBorrowIdleMs,
        Math.floor(
          config.idleSlotBorrowStartupWarmupMs ??
            Math.min(
              MEGASEEK_IDLE_SLOT_BORROW_STARTUP_WARMUP_MS,
              this.idleSlotBorrowIdleMs,
            ),
        ),
      ),
    );
    this.idleSlotBorrow429CooldownMs = Math.max(
      60_000,
      Math.min(
        3_600_000,
        Math.floor(config.idleSlotBorrow429CooldownMs ?? MEGASEEK_IDLE_SLOT_BORROW_429_COOLDOWN_MS),
      ),
    );
    this.stepped429RecoveryEnabled = config.stepped429RecoveryEnabled ?? true;
    this.idleSlotBorrow429ShortCooldownMs = Math.max(
      15_000,
      Math.min(
        this.idleSlotBorrow429CooldownMs,
        Math.floor(
          config.idleSlotBorrow429ShortCooldownMs ??
            MEGASEEK_IDLE_SLOT_BORROW_429_SHORT_COOLDOWN_MS,
        ),
      ),
    );
    this.idleSlotBorrow429ProbeCleanStreak = Math.max(
      1,
      Math.min(
        20,
        Math.floor(
          config.idleSlotBorrow429ProbeCleanStreak ??
            MEGASEEK_IDLE_SLOT_BORROW_429_PROBE_CLEAN_STREAK,
        ),
      ),
    );
    this.idleSlotBorrow429FullCleanStreak = Math.max(
      this.idleSlotBorrow429ProbeCleanStreak + 1,
      Math.min(
        40,
        Math.floor(
          config.idleSlotBorrow429FullCleanStreak ??
            MEGASEEK_IDLE_SLOT_BORROW_429_FULL_CLEAN_STREAK,
        ),
      ),
    );
    this.idleSlotBorrow429ProbeBgRpm = Math.max(
      1,
      Math.min(
        this.baseBackgroundRpmLimit,
        Math.floor(
          config.idleSlotBorrow429ProbeBgRpm ??
            MEGASEEK_IDLE_SLOT_BORROW_429_PROBE_BG_RPM,
        ),
      ),
    );
    this.idleSlotBorrow429ProbeMinSpacingMs = Math.max(
      0,
      Math.min(
        30_000,
        Math.floor(
          config.idleSlotBorrow429ProbeMinSpacingMs ??
            MEGASEEK_IDLE_SLOT_BORROW_429_PROBE_MIN_SPACING_MS,
        ),
      ),
    );
    this.dispatchPacingEnabled = config.dispatchPacingEnabled ?? false;
    this.dispatchMinSpacingMs = Math.max(
      0,
      Math.min(
        30_000,
        Math.floor(
          config.dispatchMinSpacingMs ?? MEGASEEK_DISPATCH_MIN_SPACING_MS,
        ),
      ),
    );
    this.concurrencyRampEnabled = config.concurrencyRampEnabled ?? false;
    this.concurrencyRampStaggerMs = Math.max(
      0,
      Math.min(
        60_000,
        Math.floor(
          config.concurrencyRampStaggerMs ?? MEGASEEK_CONCURRENCY_RAMP_STAGGER_MS,
        ),
      ),
    );
    this.concurrencyCapLearningEnabled =
      config.concurrencyCapLearningEnabled ?? true;
    this.concurrencyCapHoldMs = Math.max(
      5 * 60_000,
      Math.min(
        6 * 60 * 60_000,
        Math.floor(config.concurrencyCapHoldMs ?? MEGASEEK_CONCURRENCY_CAP_HOLD_MS),
      ),
    );
    this.concurrencyCapMaxHoldMs = Math.max(
      this.concurrencyCapHoldMs,
      Math.min(
        12 * 60 * 60_000,
        Math.floor(
          config.concurrencyCapMaxHoldMs ?? MEGASEEK_CONCURRENCY_CAP_MAX_HOLD_MS,
        ),
      ),
    );
    this.concurrencyCapCleanProbeMs = Math.max(
      60_000,
      Math.min(
        2 * 60 * 60_000,
        Math.floor(
          config.concurrencyCapCleanProbeMs ??
            MEGASEEK_CONCURRENCY_CAP_CLEAN_PROBE_MS,
        ),
      ),
    );
    this.tpmPacingEnabled = config.tpmPacingEnabled ?? false;
    this.tpmBudgetProbeUpEnabled = config.tpmBudgetProbeUpEnabled ?? true;
    this.tpmEstimateSafetyFactor = Math.max(1, Math.min(2, config.tpmEstimateSafetyFactor ?? 1.3));
    this.tpmSafetySnapbackCreditMs = Math.max(0, Math.min(240 * 60_000, Math.floor(config.tpmSafetySnapbackCreditMs ?? 60 * 60_000)));
    this.tpmConc3BudgetFactor = Math.max(0.5, Math.min(1, config.tpmConc3BudgetFactor ?? 0.85));
    this.tpmConc3FactorStepUpEnabled = config.tpmConc3FactorStepUpEnabled ?? true;
    this.tpmConc3FactorStepUpCapDelta = Math.max(0, Math.min(0.15, config.tpmConc3FactorStepUpCapDelta ?? 0.025));
    this.tpmRelearnAny429Enabled = config.tpmRelearnAny429Enabled ?? true;
    this.tpmLineHoldMs = Math.max(0, Math.min(24 * 60, (config.tpmLineHoldMs ?? 180 * 60_000) / 60_000)) * 60_000;
    this.tpmLearnedBudgetFloorPerMin = Math.max(10_000, Math.min(85_000, Math.floor(config.tpmLearnedBudgetFloorPerMin ?? 30_000)));
    this.tpmPacingBudgetPerMin = Math.max(
      10_000,
      Math.min(
        200_000,
        Math.floor(
          config.tpmPacingBudgetPerMin ?? MEGASEEK_TPM_PACING_BUDGET_PER_MIN,
        ),
      ),
    );
    this.windowMs = Math.max(1_000, Math.floor(config.windowMs ?? 60_000));
    this.leaseMs = Math.max(5_000, Math.floor(config.leaseMs ?? 65_000));
    this.cleanWindowMs = Math.max(
      10_000,
      Math.min(
        600_000,
        Math.floor(config.cleanWindowMs ?? MEGASEEK_ADMISSION_CLEAN_WINDOW_MS),
      ),
    );
    this.cleanSuccessesPerStep = Math.max(
      1,
      Math.min(
        20,
        Math.floor(
          config.cleanSuccessesPerStep ??
            MEGASEEK_ADMISSION_CLEAN_SUCCESSES_PER_STEP,
        ),
      ),
    );
    this.idleCleanWindowMs = Math.max(
      this.cleanWindowMs,
      Math.min(
        1_800_000,
        Math.floor(config.idleCleanWindowMs ?? this.cleanWindowMs * 2),
      ),
    );
    this.prefix = config.prefix ?? `tokusatsu:ai-admission:v1:${this.accountKey}`;
    this.now = config.now ?? Date.now;
    this.createdAtMs = this.now();
    this.redis = config.redis;
    this.redisRequired = config.redisRequired ?? Boolean(config.redis);
    if (this.concurrencyRampEnabled && this.concurrencyRampStaggerMs > 0) {
      this.rampNextUnlockAtMs = this.createdAtMs + this.concurrencyRampStaggerMs;
      this.rampReason = "startup";
    }
  }

  setRedisClient(redis: AdmissionRedisClient | undefined, required = Boolean(redis)): void {
    this.redis = redis;
    this.redisRequired = required;
    void this.restoreLearnedCapOnce();
  }

  // R19: learned cap survives api/worker restarts via Redis (TTL = cap hold).
  private async persistLearnedCap(force = false): Promise<void> {
    if (!this.redis) return;
    if (!force && this.learnedConcurrencyCap === null && this.learnedTpmBudgetPerMin === null) return;
    // R22: TPM learning state must outlive the concurrency cap so a deploy
    // after cap expiry does not reset the probe-up clean-window anchor.
    const ttlMs = Math.max(
      24 * 60 * 60_000,
      this.learnedCapUntilMs - this.now(),
    );
    try {
      await this.redis.eval(
        "return redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])",
        1,
        `${this.prefix}:learned_cap`,
        JSON.stringify({
          cap: this.learnedConcurrencyCap,
          reason: this.learnedCapReason,
          untilMs: this.learnedCapUntilMs,
          failures: this.learnedCapFailures,
          tpmBudgetPerMin: this.learnedTpmBudgetPerMin,
          tpmTriggeredAtMs: this.learnedTpmTriggeredAtMs || null,
          tpmLastAdjustAtMs: this.learnedTpmLastAdjustAtMs || null,
          tpmAdjustCount: this.learnedTpmAdjustCount,
          lastRateLimitAtMs: this.lastRateLimitAtMs || null,
          tpmLine429Tpm: this.tpmLine429Tpm,
          tpmLine429AtMs: this.tpmLine429AtMs || null,
        }),
        ttlMs,
      );
      this.capPersisted = true;
    } catch { /* memory cap still applies; persistence is best-effort */ }
  }

  async restoreLearnedCapOnce(): Promise<void> {
    if (!this.redis || this.capRestoreAttempted) return;
    // R31: setRedisClient + snapshot can race two restores; both would apply
    // the same payload (double repair/persist). Share one in-flight read.
    if (this.capRestoreInFlight) return this.capRestoreInFlight;
    this.capRestoreInFlight = this.restoreLearnedCapInner().finally(() => {
      this.capRestoreInFlight = null;
    });
    return this.capRestoreInFlight;
  }

  private async restoreLearnedCapInner(): Promise<void> {
    if (!this.redis || this.capRestoreAttempted) return;
    try {
      const raw = await this.redis.eval(
        "return redis.call('GET', KEYS[1])",
        1,
        `${this.prefix}:learned_cap`,
      );
      // R20: only lock after a successful read; bootstrap-time connection
      // failures (offline queue disabled) must retry on later calls.
      this.capRestoreAttempted = true;
      if (typeof raw !== "string" || !raw) return;
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const nowMs = this.now();
      const untilMs = Number(parsed.untilMs);
      const cap = Number(parsed.cap);
      const capValid =
        Number.isFinite(untilMs) && untilMs > nowMs &&
        Number.isFinite(cap) && cap >= 1 && cap <= 2;
      if (capValid && this.learnedConcurrencyCap === null) {
        this.learnedConcurrencyCap = cap;
        this.learnedCapReason =
          parsed.reason === "probe_429_at_concurrency_3"
            ? "probe_429_at_concurrency_3"
            : "rate_limit_429_at_peak_concurrency_3";
        this.learnedCapUntilMs = untilMs;
        this.learnedCapFailures = Math.min(3, Math.max(1, Number(parsed.failures) || 1));
        this.learnedCapCleanWindowAnchorMs = nowMs;
        this.capRestoredAtMs = nowMs;
        this.restoredCapValue = cap;
        this.capPersisted = true;
      }
      // R22: restore TPM learning state independently of cap expiry, with
      // its original triggeredAt anchor (no 30m probe delay after deploys).
      const tpm = Number(parsed.tpmBudgetPerMin);
      if (Number.isFinite(tpm) && tpm >= this.tpmLearnedBudgetFloorPerMin && tpm <= 90_000) {
        this.learnedTpmBudgetPerMin = tpm;
        const validTs = (v: unknown): number => {
          const n = Number(v);
          return Number.isFinite(n) && n > 0 && n <= nowMs + 60_000 &&
            nowMs - n <= 7 * 24 * 60 * 60_000
            ? n
            : 0;
        };
        const triggeredAt = validTs(parsed.tpmTriggeredAtMs);
        if (triggeredAt > 0) {
          if (this.learnedTpmTriggeredAtMs === 0) {
            this.learnedTpmTriggeredAtMs = triggeredAt;
            this.learnedTpmTriggeredAtRestored = true;
          }
        } else if (this.learnedTpmTriggeredAtMs === 0) {
          // Legacy payload: anchor at restore once, then upgrade-persist so
          // the next restart preserves it.
          this.learnedTpmTriggeredAtMs = nowMs;
          void this.persistLearnedCap();
        }
        const lastAdjustAt = validTs(parsed.tpmLastAdjustAtMs);
        if (lastAdjustAt > this.learnedTpmLastAdjustAtMs) {
          this.learnedTpmLastAdjustAtMs = lastAdjustAt;
        }
        const adjustCount = Number(parsed.tpmAdjustCount);
        if (Number.isFinite(adjustCount) && adjustCount > this.learnedTpmAdjustCount) {
          this.learnedTpmAdjustCount = Math.min(10_000, Math.floor(adjustCount));
        }
        const lineTpm = Number(parsed.tpmLine429Tpm);
        const lineAt = validTs(parsed.tpmLine429AtMs);
        if (
          Number.isFinite(lineTpm) && lineTpm >= 30_000 && lineTpm <= 200_000 &&
          lineAt > this.tpmLine429AtMs
        ) {
          this.tpmLine429Tpm = lineTpm;
          this.tpmLine429AtMs = lineAt;
        }
        const last429At = validTs(parsed.lastRateLimitAtMs);
        if (last429At > this.lastRateLimitAtMs) {
          this.lastRateLimitAtMs = last429At;
        }
        if (capValid) this.capPersisted = true;
        // R31: repair pre-R30 persisted far-from-line state (see helper).
        this.repairLegacyFarFromLineTpmState();
      }
    } catch { /* corrupted/unavailable: memory state stands */ }
  }

  setBackgroundMaxConcurrency(limit: number): void {
    this.backgroundMaxConcurrency = Math.max(
      1,
      Math.min(Math.max(1, this.maxConcurrency - 1), Math.floor(limit)),
    );
  }

  setBackgroundRpmLimit(limit: number): void {
    const ceiling = Math.max(1, Math.min(this.baseTotalRpmLimit, this.hardRpmLimit - 1));
    this.baseBackgroundRpmLimit = Math.max(1, Math.min(ceiling, Math.floor(limit)));
  }

  setIdleSlotBorrowEnabled(enabled: boolean): void {
    this.idleSlotBorrowEnabled = enabled;
  }

  setIdleSlotBorrowStartupWarmupMs(ms: number): void {
    if (!Number.isFinite(ms)) return;
    this.idleSlotBorrowStartupWarmupMs = Math.max(
      0,
      Math.min(this.idleSlotBorrowIdleMs, Math.floor(ms)),
    );
  }

  /**
   * R15: Subscribes to in-process lease release events so waiting callers
   * (gateway admission & filler dispatch gate) wake immediately on slot free
   * instead of polling on fixed intervals.
   */
  onLeaseReleased(listener: () => void): () => void {
    this.leaseReleaseListeners.add(listener);
    return () => {
      this.leaseReleaseListeners.delete(listener);
    };
  }

  /**
   * R15: Waits up to `maxWaitMs` for any admission lease release event.
   * Resolves `true` if woken by a release, `false` on timeout.
   */
  waitForLeaseRelease(maxWaitMs: number): Promise<boolean> {
    const boundedMs = Math.max(1, Math.floor(maxWaitMs));
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe: (() => void) | undefined;
      const finish = (released: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        unsubscribe?.();
        unsubscribe = undefined;
        resolve(released);
      };
      unsubscribe = this.onLeaseReleased(() => finish(true));
      timer = setTimeout(() => finish(false), boundedMs);
      timer.unref?.();
    });
  }

  private notifyLeaseReleased(): void {
    if (this.leaseReleaseListeners.size === 0) return;
    const listeners = [...this.leaseReleaseListeners];
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Listener errors must never block lease release telemetry.
      }
    }
  }

  setStepped429RecoveryPolicy(policy: {
    enabled?: boolean;
    shortCooldownMs?: number;
    probeCleanStreak?: number;
    fullCleanStreak?: number;
    probeBgRpm?: number;
    probeMinSpacingMs?: number;
  }): void {
    if (typeof policy.enabled === "boolean") {
      this.stepped429RecoveryEnabled = policy.enabled;
    }
    if (
      typeof policy.shortCooldownMs === "number" &&
      Number.isFinite(policy.shortCooldownMs)
    ) {
      this.idleSlotBorrow429ShortCooldownMs = Math.max(
        15_000,
        Math.min(
          this.idleSlotBorrow429CooldownMs,
          Math.floor(policy.shortCooldownMs),
        ),
      );
    }
    if (
      typeof policy.probeCleanStreak === "number" &&
      Number.isFinite(policy.probeCleanStreak)
    ) {
      this.idleSlotBorrow429ProbeCleanStreak = Math.max(
        1,
        Math.min(20, Math.floor(policy.probeCleanStreak)),
      );
    }
    if (
      typeof policy.fullCleanStreak === "number" &&
      Number.isFinite(policy.fullCleanStreak)
    ) {
      this.idleSlotBorrow429FullCleanStreak = Math.max(
        this.idleSlotBorrow429ProbeCleanStreak + 1,
        Math.min(40, Math.floor(policy.fullCleanStreak)),
      );
    }
    if (
      typeof policy.probeBgRpm === "number" &&
      Number.isFinite(policy.probeBgRpm)
    ) {
      this.idleSlotBorrow429ProbeBgRpm = Math.max(
        1,
        Math.min(this.baseBackgroundRpmLimit, Math.floor(policy.probeBgRpm)),
      );
    }
    if (
      typeof policy.probeMinSpacingMs === "number" &&
      Number.isFinite(policy.probeMinSpacingMs)
    ) {
      this.idleSlotBorrow429ProbeMinSpacingMs = Math.max(
        0,
        Math.min(30_000, Math.floor(policy.probeMinSpacingMs)),
      );
    }
  }

  /**
   * R16: Updates global dispatch pacing policy (env rollbackable via
   * AI_DISPATCH_PACING_ENABLED / AI_DISPATCH_MIN_SPACING_MS).
   */
  setDispatchPacingPolicy(policy: {
    enabled?: boolean;
    minSpacingMs?: number;
  }): void {
    if (typeof policy.enabled === "boolean") {
      this.dispatchPacingEnabled = policy.enabled;
    }
    if (
      typeof policy.minSpacingMs === "number" &&
      Number.isFinite(policy.minSpacingMs)
    ) {
      this.dispatchMinSpacingMs = Math.max(
        0,
        Math.min(30_000, Math.floor(policy.minSpacingMs)),
      );
    }
  }

  /**
   * R16: Updates concurrency ramp-up stagger policy (env rollbackable via
   * AI_CONCURRENCY_RAMP_ENABLED / AI_CONCURRENCY_RAMP_STAGGER_MS).
   */
  setConcurrencyRampPolicy(policy: {
    enabled?: boolean;
    staggerMs?: number;
  }): void {
    const wasEnabled = this.concurrencyRampEnabled;
    if (typeof policy.enabled === "boolean") {
      this.concurrencyRampEnabled = policy.enabled;
    }
    if (
      typeof policy.staggerMs === "number" &&
      Number.isFinite(policy.staggerMs)
    ) {
      this.concurrencyRampStaggerMs = Math.max(
        0,
        Math.min(60_000, Math.floor(policy.staggerMs)),
      );
    }
    if (
      !wasEnabled &&
      this.concurrencyRampEnabled &&
      this.concurrencyRampStaggerMs > 0 &&
      this.rampNextUnlockAtMs === 0 &&
      this.rampLastStepAtMs === 0
    ) {
      this.rampNextUnlockAtMs = this.createdAtMs + this.concurrencyRampStaggerMs;
      this.rampReason = "startup";
    }
  }

  /**
   * R16b: Updates learned concurrency cap & clean-window single-probe policy
   * (rollbackable via AI_CONCURRENCY_CAP_LEARNING_ENABLED=false).
   */
  setConcurrencyCapPolicy(policy: {
    enabled?: boolean;
    holdMs?: number;
    maxHoldMs?: number;
    cleanProbeMs?: number;
  }): void {
    if (typeof policy.enabled === "boolean") {
      this.concurrencyCapLearningEnabled = policy.enabled;
      if (!policy.enabled) {
        this.learnedCapProbeLeaseId = null;
        this.learnedCapProbeStartedAtMs = 0;
        this.learnedCapLastReleasedProbe = null;
      }
    }
    if (typeof policy.holdMs === "number" && Number.isFinite(policy.holdMs)) {
      this.concurrencyCapHoldMs = Math.max(
        5 * 60_000,
        Math.min(6 * 60 * 60_000, Math.floor(policy.holdMs)),
      );
    }
    if (
      typeof policy.maxHoldMs === "number" &&
      Number.isFinite(policy.maxHoldMs)
    ) {
      this.concurrencyCapMaxHoldMs = Math.max(
        this.concurrencyCapHoldMs,
        Math.min(12 * 60 * 60_000, Math.floor(policy.maxHoldMs)),
      );
    } else if (this.concurrencyCapMaxHoldMs < this.concurrencyCapHoldMs) {
      this.concurrencyCapMaxHoldMs = this.concurrencyCapHoldMs;
    }
    if (
      typeof policy.cleanProbeMs === "number" &&
      Number.isFinite(policy.cleanProbeMs)
    ) {
      this.concurrencyCapCleanProbeMs = Math.max(
        60_000,
        Math.min(2 * 60 * 60_000, Math.floor(policy.cleanProbeMs)),
      );
    }
  }

  /**
   * R16b: Updates optional token-budget (TPM) pacing policy (default OFF;
   * rollbackable/configurable via AI_TPM_PACING_ENABLED / AI_TPM_PACING_BUDGET_PER_MIN).
   */
  setTpmPacingPolicy(policy: {
    enabled?: boolean;
    budgetPerMin?: number;
    probeUpEnabled?: boolean;
    estimateSafetyFactor?: number;
    safetySnapbackCreditMs?: number;
    conc3BudgetFactor?: number;
    conc3FactorStepUpEnabled?: boolean;
    conc3FactorStepUpCapDelta?: number;
    relearnAny429Enabled?: boolean;
    lineHoldMs?: number;
    learnedBudgetFloorPerMin?: number;
  }): void {
    if (
      typeof policy.conc3BudgetFactor === "number" &&
      Number.isFinite(policy.conc3BudgetFactor)
    ) {
      this.tpmConc3BudgetFactor = Math.max(0.5, Math.min(1, policy.conc3BudgetFactor));
    }
    if (typeof policy.conc3FactorStepUpEnabled === "boolean") {
      this.tpmConc3FactorStepUpEnabled = policy.conc3FactorStepUpEnabled;
    }
    if (
      typeof policy.conc3FactorStepUpCapDelta === "number" &&
      Number.isFinite(policy.conc3FactorStepUpCapDelta)
    ) {
      this.tpmConc3FactorStepUpCapDelta = Math.max(
        0,
        Math.min(0.15, policy.conc3FactorStepUpCapDelta),
      );
    }
    if (typeof policy.relearnAny429Enabled === "boolean") {
      this.tpmRelearnAny429Enabled = policy.relearnAny429Enabled;
    }
    if (typeof policy.lineHoldMs === "number" && Number.isFinite(policy.lineHoldMs)) {
      this.tpmLineHoldMs = Math.max(0, Math.min(24 * 60 * 60_000, Math.floor(policy.lineHoldMs)));
    }
    if (
      typeof policy.learnedBudgetFloorPerMin === "number" &&
      Number.isFinite(policy.learnedBudgetFloorPerMin)
    ) {
      this.tpmLearnedBudgetFloorPerMin = Math.max(
        10_000,
        Math.min(85_000, Math.floor(policy.learnedBudgetFloorPerMin)),
      );
    }
    if (
      typeof policy.estimateSafetyFactor === "number" &&
      Number.isFinite(policy.estimateSafetyFactor)
    ) {
      this.tpmEstimateSafetyFactor = Math.max(
        1,
        Math.min(2, policy.estimateSafetyFactor),
      );
    }
    if (
      typeof policy.safetySnapbackCreditMs === "number" &&
      Number.isFinite(policy.safetySnapbackCreditMs)
    ) {
      this.tpmSafetySnapbackCreditMs = Math.max(
        0,
        Math.min(240 * 60_000, Math.floor(policy.safetySnapbackCreditMs)),
      );
    }
    if (typeof policy.probeUpEnabled === "boolean") {
      this.tpmBudgetProbeUpEnabled = policy.probeUpEnabled;
    }
    if (typeof policy.enabled === "boolean") {
      this.tpmPacingEnabled = policy.enabled;
    }
    if (
      typeof policy.budgetPerMin === "number" &&
      Number.isFinite(policy.budgetPerMin)
    ) {
      this.tpmPacingBudgetPerMin = Math.max(
        10_000,
        Math.min(200_000, Math.floor(policy.budgetPerMin)),
      );
    }
  }

  /**
   * Centralized switch sync helper used by both AiGatewayService and AiFillerService
   * so admission policy never drifts between call sites.
   */
  applyOpsSwitches(switches: AiOpsSwitches): void {
    this.setBackgroundMaxConcurrency(switches.backgroundMaxConcurrency);
    this.setBackgroundRpmLimit(switches.backgroundRpmLimit);
    this.setIdleSlotBorrowEnabled(switches.idleSlotBorrowEnabled);
    this.setIdleSlotBorrowStartupWarmupMs(switches.idleSlotBorrowStartupWarmupMs);
    this.setStepped429RecoveryPolicy({
      enabled: switches.stepped429RecoveryEnabled,
      shortCooldownMs: switches.idleSlotBorrow429ShortCooldownMs,
      probeCleanStreak: switches.idleSlotBorrow429ProbeCleanStreak,
      fullCleanStreak: switches.idleSlotBorrow429FullCleanStreak,
      probeBgRpm: switches.idleSlotBorrow429ProbeBgRpm,
      probeMinSpacingMs: switches.idleSlotBorrow429ProbeMinSpacingMs,
    });
    this.setDispatchPacingPolicy({
      enabled: switches.dispatchPacingEnabled,
      minSpacingMs: switches.dispatchMinSpacingMs,
    });
    this.setConcurrencyRampPolicy({
      enabled: switches.concurrencyRampEnabled,
      staggerMs: switches.concurrencyRampStaggerMs,
    });
    this.setConcurrencyCapPolicy({
      enabled: switches.concurrencyCapLearningEnabled,
      holdMs: switches.concurrencyCapHoldMs,
      maxHoldMs: switches.concurrencyCapMaxHoldMs,
      cleanProbeMs: switches.concurrencyCapCleanProbeMs,
    });
    this.setTpmPacingPolicy({
      enabled: switches.tpmPacingEnabled,
      budgetPerMin: switches.tpmPacingBudgetPerMin,
      probeUpEnabled: switches.tpmBudgetProbeUpEnabled,
      estimateSafetyFactor: switches.tpmEstimateSafetyFactor,
      safetySnapbackCreditMs: switches.tpmSafetySnapbackCreditMs,
      conc3BudgetFactor: switches.tpmConc3BudgetFactor,
      conc3FactorStepUpEnabled: switches.tpmConc3FactorStepUpEnabled,
      conc3FactorStepUpCapDelta: switches.tpmConc3FactorStepUpCapDelta,
      relearnAny429Enabled: switches.tpmRelearnAny429Enabled,
      lineHoldMs: switches.tpmLineHoldMs,
      learnedBudgetFloorPerMin: switches.tpmLearnedBudgetFloorPerMin,
    });
  }

  /**
   * R16b: Records estimated or settled token usage for rolling 60s TPM
   * observability and optional token-budget pacing. When `leaseId` matches an
   * earlier dispatch estimate, replaces the estimate in place to avoid double-counting.
   */
  recordTokenUsage(
    tokens: number,
    nowMs = this.now(),
    leaseId?: string,
  ): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    const rounded = Math.max(1, Math.round(tokens));
    const ts = Math.floor(nowMs);
    if (leaseId) {
      for (let i = this.dispatchedTokenEvents.length - 1; i >= 0; i -= 1) {
        if (this.dispatchedTokenEvents[i]!.leaseId === leaseId) {
          this.dispatchedTokenEvents[i]!.tokens = rounded;
          return;
        }
      }
    }
    this.dispatchedTokenEvents.push({
      atMs: ts,
      tokens: rounded,
      ...(leaseId ? { leaseId } : {}),
    });
    if (this.dispatchedTokenEvents.length > MAX_IDLE_HINT_RECORDS) {
      this.dispatchedTokenEvents.splice(
        0,
        this.dispatchedTokenEvents.length - MAX_IDLE_HINT_RECORDS,
      );
    }
  }

  private rollingTokensIn60s(nowMs: number): number {
    const cutoff = nowMs - 60_000;
    let total = 0;
    for (let i = this.dispatchedTokenEvents.length - 1; i >= 0; i -= 1) {
      const ev = this.dispatchedTokenEvents[i]!;
      if (ev.atMs < cutoff) break;
      if (ev.atMs <= nowMs) total += ev.tokens;
    }
    return total;
  }

  private computePeakTpmInWindow(
    windowStart: number,
    windowEnd: number,
  ): number {
    const events = this.dispatchedTokenEvents.filter(
      (ev) => ev.atMs >= windowStart - 60_000 && ev.atMs <= windowEnd,
    );
    if (events.length === 0) return 0;
    let left = 0;
    let sum = 0;
    let peak = 0;
    for (let right = 0; right < events.length; right += 1) {
      const rightEv = events[right]!;
      sum += rightEv.tokens;
      while (rightEv.atMs - events[left]!.atMs > 60_000) {
        sum -= events[left]!.tokens;
        left += 1;
      }
      if (rightEv.atMs >= windowStart && sum > peak) {
        peak = sum;
      }
    }
    return peak;
  }

  /** R24: concurrent upstream leases that are still alive (any priority). */
  private activeLeaseCount(nowMs: number): number {
    let n = 0;
    for (const entry of this.trackedActiveLeases.values()) {
      if (entry.expiresAtMs > nowMs) n += 1;
    }
    return n;
  }

  /**
   * R48: the R24 conc3 factor (0.85) was borrow-slot protection from the
   * 429-cycle era. In conc3 steady state at the 85k budget ceiling it caps
   * the pacing gate at 72.25k reserved TPM: R47/R48 production ran 6h+
   * 429-free at settled peak TPM 82k, tier2 93%, yet pacing denials stayed
   * 76/15m (avg wait ~8s) and util ~0.76, holding rate just under 80M/day.
   * Step the factor up +0.025 per 60 clean minutes since the last 429
   * (same clean anchor + R29 credit as the safety-factor decay), capped at
   * base+capDelta (R51: +0.025 = 0.875 default; 0.92 tolerated ~69m and
   * 0.90 ~102m in production, each then 429, and the cap-2 hold cost
   * more than the extra gate bought); any new 429 resets clean time and the
   * factor snaps back toward base (earned credit keeps one 0.875 step).
   * Rollback: AI_TPM_CONC3_FACTOR_STEP_UP_ENABLED=false, or restore the
   * R49 cap via AI_TPM_CONC3_FACTOR_STEP_UP_CAP_DELTA=0.05.
   */
  effectiveTpmConc3BudgetFactor(nowMs = this.now()): number {
    const base = this.tpmConc3BudgetFactor;
    if (!this.tpmConc3FactorStepUpEnabled || this.lastRateLimitAtMs <= 0) {
      return base;
    }
    const cap = Math.min(1, Math.round((base + this.tpmConc3FactorStepUpCapDelta) * 1000) / 1000);
    if (base >= cap) return base;
    const cleanMs =
      Math.max(0, nowMs - this.lastRateLimitAtMs) +
      this.tpmSafetySnapbackEarnedMs;
    const steps = Math.floor(cleanMs / (60 * 60_000));
    return Math.min(cap, Math.round((base + 0.025 * steps) * 1000) / 1000);
  }

  /** R24: budget multiplier; <1 only while a 3rd concurrent lease would open. */
  private tpmBudgetFactorFor(nowMs: number): number {
    return this.activeLeaseCount(nowMs) >= 2
      ? this.effectiveTpmConc3BudgetFactor(nowMs)
      : 1;
  }

  private tpmPacingWaitMs(
    nowMs: number,
    estimatedTokens: number,
    budgetFactor = 1,
  ): number {
    if (!this.tpmPacingEnabled && this.learnedTpmBudgetPerMin === null) return 0;
    const budget = Math.floor(
      (this.learnedTpmBudgetPerMin ?? this.tpmPacingBudgetPerMin) * budgetFactor,
    );
    const est = Math.max(1_000, Math.floor(estimatedTokens));
    const cutoff = nowMs - 60_000;
    const active = this.dispatchedTokenEvents.filter(
      (ev) => ev.atMs > cutoff && ev.atMs <= nowMs,
    );
    let rolling = 0;
    for (const ev of active) rolling += ev.tokens;
    if (rolling === 0 || rolling + est <= budget) {
      return 0;
    }
    const excess = rolling + est - budget;
    let freed = 0;
    for (const ev of active) {
      freed += ev.tokens;
      if (freed >= excess) {
        return Math.max(250, Math.min(30_000, ev.atMs + 60_000 - nowMs));
      }
    }
    return Math.max(
      250,
      Math.min(30_000, active[0]!.atMs + 60_000 - nowMs),
    );
  }


  /**
   * R21 TPM learning curve: a learned budget from one 429 observation is a
   * static ceiling forever. After a full clean window (no 429 for 30m and
   * at least 30m since the last adjustment) probe up +5% toward the env
   * ceiling; the next 429 near the line re-learns downward immediately.
   */
  /**
   * R31: R30 stopped NEW far-from-line conc3 429s from cutting the TPM
   * budget, but the pre-R30 persisted state still throttles production:
   * 2026-12-31 18:34 JST probe 429 at rolling 58,205 vs ceiling 85,000
   * (68%) left learned budget 57,040 pinned at the 0.98x line cap, so
   * probe-up stays locked for the 180m line hold and conc2 steady state
   * eats pacing denials. Detect that exact legacy shape (line far below
   * the env ceiling AND budget sitting at the line cap, i.e. derived from
   * that observation) and drop both, returning pacing to the env ceiling.
   * Near-line learned budgets (line >= 85% of ceiling) are untouched.
   * Rollback: AI_TPM_RELEARN_ANY_429_ENABLED=false disables the repair.
   */
  private repairLegacyFarFromLineTpmState(): boolean {
    if (!this.tpmRelearnAny429Enabled) return false;
    const line = this.tpmLine429Tpm;
    const budget = this.learnedTpmBudgetPerMin;
    if (line === null || budget === null) return false;
    if (line >= this.tpmPacingBudgetPerMin * 0.85) return false;
    if (budget > Math.floor(line * 0.98) + 1_000) return false;
    // A fresh near-line learn (budget was ~63k, line 58k) has the same shape
    // until probe-up pins it at the line cap. Only repair once an adjustment
    // after the trigger proves the budget is pinned there (production:
    // triggered 18:34 JST, probe-up adjust 19:04 JST to exactly 57,040).
    if (this.learnedTpmLastAdjustAtMs <= this.learnedTpmTriggeredAtMs) return false;
    this.tpmLine429Tpm = null;
    this.tpmLine429AtMs = 0;
    this.learnedTpmBudgetPerMin = null;
    this.learnedTpmTriggeredAtMs = 0;
    this.tpmLegacyLineRepairCount += 1;
    // Force: budget just became null, the cleared state must overwrite Redis
    // even when no concurrency cap remains to persist.
    void this.persistLearnedCap(true);
    return true;
  }

  private maybeProbeUpLearnedTpmBudget(nowMs: number): void {
    if (!this.tpmBudgetProbeUpEnabled) return;
    if (this.learnedTpmBudgetPerMin === null) return;
    const ceiling = Math.max(this.tpmPacingBudgetPerMin, this.learnedTpmBudgetPerMin);
    if (this.learnedTpmBudgetPerMin >= ceiling) return;
    const cleanMs = 30 * 60_000;
    if (this.lastRateLimitAtMs > 0 && nowMs - this.lastRateLimitAtMs < cleanMs) return;
    const anchor = Math.max(this.learnedTpmTriggeredAtMs, this.learnedTpmLastAdjustAtMs);
    if (anchor > 0 && nowMs - anchor < cleanMs) return;
    // R43: recovery was step-bound. Production 2027-01-01: budget 31,500,
    // peak rolling TPM 38,786 with zero 429 and ~70m clean, yet probe-up
    // only +5%/30m (31,500 -> 33,075 at 01:24 UTC) — reaching even 45k
    // takes ~8 steps / 4h of clean running, pinning rate ~24M/day while
    // the provider had already healed past the budget. Longer clean
    // evidence earns a bigger bounded step (60m: +10%, 120m: +15%); the
    // line cap below still binds, and a fresh near-line 429 re-learns
    // straight back down. Rollback: AI_TPM_RELEARN_ANY_429_ENABLED=false
    // keeps the plain +5% step (and drops the line cap).
    const cleanSince429Ms =
      this.lastRateLimitAtMs > 0
        ? nowMs - this.lastRateLimitAtMs
        : this.learnedTpmTriggeredAtMs > 0
          ? nowMs - this.learnedTpmTriggeredAtMs
          : 0;
    const stepRate = !this.tpmRelearnAny429Enabled
      ? 0.05
      : cleanSince429Ms >= 120 * 60_000
        ? 0.15
        : cleanSince429Ms >= 60 * 60_000
          ? 0.1
          : 0.05;
    let next = Math.min(
      ceiling,
      this.learnedTpmBudgetPerMin +
        Math.max(1_000, Math.floor(this.learnedTpmBudgetPerMin * stepRate)),
    );
    // R24: never probe past the TPM level at which upstream last 429'd (98%)
    // while that observation is fresh; stops the probe-up -> 429 sawtooth.
    const lineCap = this.probeUpLineCap(nowMs);
    // R42: floor-regime deadlock. Production 2027-01-01: budget pinned at
    // the 30k floor, observed line 29,158, lineCap 28,574 < budget, so
    // probe-up was a permanent no-op for the whole 180m line hold even
    // after clean windows — no recovery path if the provider healed. The
    // gate's effective settled cap at the floor (budget x conc3 0.85 /
    // safety 1.3 ≈ 19.6k) sits far below the observed line, so a single
    // +5% step after a full clean window is a bounded recovery test; a
    // fresh near-line 429 re-learns straight back to the floor. Only in
    // the floor regime (budget within one step of the floor) and only
    // when the line cap is already below budget. Rollback:
    // AI_TPM_RELEARN_ANY_429_ENABLED=false (also drops the line cap).
    const floorBypass =
      lineCap !== null &&
      lineCap < this.learnedTpmBudgetPerMin &&
      this.learnedTpmBudgetPerMin <=
        this.tpmLearnedBudgetFloorPerMin * 1.05;
    if (lineCap !== null && !floorBypass) next = Math.min(next, lineCap);
    if (next <= this.learnedTpmBudgetPerMin) return;
    if (floorBypass) this.tpmProbeUpFloorBypassCount += 1;
    if (stepRate > 0.05) this.tpmProbeUpAccelCount += 1;
    this.learnedTpmBudgetPerMin = next;
    this.learnedTpmAdjustCount += 1;
    this.learnedTpmLastAdjustAtMs = nowMs;
    void this.persistLearnedCap();
  }

  private probeUpLineCap(nowMs: number): number | null {
    if (
      !this.tpmRelearnAny429Enabled ||
      this.tpmLine429Tpm === null ||
      nowMs - this.tpmLine429AtMs > this.tpmLineHoldMs
    ) {
      return null;
    }
    return Math.floor(this.tpmLine429Tpm * 0.98);
  }

  /**
   * R24: learn the TPM budget from a 429. `legacy` = concurrency-3 / probe 429
   * (R19: rolling >= 55k). Otherwise any 429 whose rolling TPM sat near the
   * learned budget (>=85%, >=40k) counts: production 2026-12-31 saw repeat
   * 429s at effBg=2 that never lowered the budget because only conc-3 429s
   * were learned from.
   *
   * R30: the legacy path must ALSO be near the line. Production 2026-12-31
   * 18:34 JST: a slot-3 probe 429'd within a minute at rolling 58,205 vs
   * budget 85,000 (68%) — a concurrency limit, not a TPM limit — yet the
   * absolute 55k legacy rule cut the learned budget to 55,294 and locked
   * probe-up behind a 57,040 line cap, throttling the conc2 steady state
   * (pacing denials 23/15m) on top of the cap hold. Far-from-line conc3
   * 429s now only learn the concurrency cap, not the TPM budget.
   */
  /**
   * R40: near-line = rolling TPM at/above 85% of the current budget.
   * The old absolute >=40k leg only binds when budget < ~47k — exactly
   * the degraded-provider regime (2027-01-01 line 40,369, budget pinned
   * at the old 45k floor) where learning must continue downward.
   * Noise classification uses this same predicate (R38 alignment).
   */
  private isNearLineTpm(tpm: number, budget: number): boolean {
    return tpm >= budget * 0.85;
  }

  private learnTpmFrom429(nowMs: number, legacy: boolean): void {
    const tpmAt429 = this.rollingTokensIn60s(nowMs);
    const budget = this.learnedTpmBudgetPerMin ?? this.tpmPacingBudgetPerMin;
    const nearLineTpm = this.isNearLineTpm(tpmAt429, budget);
    const legacyHit = legacy && tpmAt429 >= 55_000 && nearLineTpm;
    const nearLine = this.tpmRelearnAny429Enabled && nearLineTpm;
    if (!legacyHit && !nearLine) {
      if (legacy && tpmAt429 >= 40_000) {
        this.tpmRelearnFarFromLineSkippedCount += 1;
      }
      return;
    }
    if (this.tpmRelearnAny429Enabled) {
      this.tpmLine429Tpm =
        this.tpmLine429Tpm !== null && nowMs - this.tpmLine429AtMs <= this.tpmLineHoldMs
          ? Math.min(this.tpmLine429Tpm, tpmAt429)
          : tpmAt429;
      this.tpmLine429AtMs = nowMs;
    }
    // R40: floor was 45k; provider line fell to 40,369 so budget could
    // never learn under the line and 429s repeated every few minutes.
    const learned = Math.max(
      this.tpmLearnedBudgetFloorPerMin,
      Math.min(85_000, Math.floor(tpmAt429 * 0.95)),
    );
    this.learnedTpmBudgetPerMin =
      this.learnedTpmBudgetPerMin === null
        ? learned
        : Math.min(this.learnedTpmBudgetPerMin, learned);
    this.learnedTpmTriggeredAtMs = nowMs;
    this.learnedTpmAdjustCount += 1;
    this.learnedTpmLastAdjustAtMs = nowMs;
    this.tpmRelearnAny429Count += 1;
    this.tpmLastRelearnSource = legacyHit ? "conc3_cap" : "near_line_any_concurrency";
  }

  /**
   * R28: the R23 safety factor (1.3) caps settled throughput at
   * budget*conc3Factor/1.3 (~55.6k TPM = 80M/day at budget 85k) even after
   * long clean windows, and pacing waits were the top admission delay in the
   * R28 long window (avg ~10s/denial, util ~77%, rate ~65M/day). Decay the
   * factor by 0.05 per 30 clean minutes since the last 429, floor 1.15;
   * any new 429 resets clean time so the factor snaps back to base.
   * R53: conc3@0.875 held 3h+ with zero 429 at util ~0.81 / rate ~76M/day,
   * pacing denials ~61/15m still binding; after >=180 clean minutes the
   * floor steps to 1.10 (+~4.5% reservation headroom toward 80M/day).
   * Env rollback: AI_TPM_ESTIMATE_SAFETY_FACTOR=1.15 pins at/below floor
   * (no decay), =1 disables reservation inflation entirely.
   */
  effectiveTpmEstimateSafetyFactor(nowMs = this.now()): number {
    const base = this.tpmEstimateSafetyFactor;
    if (this.lastRateLimitAtMs <= 0) return base;
    const cleanMs =
      Math.max(0, nowMs - this.lastRateLimitAtMs) +
      this.tpmSafetySnapbackEarnedMs;
    const floor =
      base <= 1.15 ? base : cleanMs >= 180 * 60_000 ? 1.1 : 1.15;
    if (base <= floor) return base;
    const steps = Math.floor(cleanMs / (30 * 60_000));
    return Math.max(floor, Math.round((base - 0.05 * steps) * 100) / 100);
  }

  tpmPacingSnapshot(nowMs = this.now()): TpmPacingSnapshot {
    this.maybeProbeUpLearnedTpmBudget(nowMs);
    if (!this.capRestoreAttempted) void this.restoreLearnedCapOnce();
    this.pruneTrackedTelemetry(nowMs);
    const windowStart = Math.max(this.createdAtMs, nowMs - SLOT_UTILIZATION_WINDOW_MS);
    const rollingTpm60s = this.rollingTokensIn60s(nowMs);
    const peakTpm15m = Math.max(
      rollingTpm60s,
      this.computePeakTpmInWindow(windowStart, nowMs),
    );
    return {
      // R20: learned budget activates pacing even when env switch is off.
      enabled: this.tpmPacingEnabled || this.learnedTpmBudgetPerMin !== null,
      learnedTpmBudgetPerMin: this.learnedTpmBudgetPerMin,
      learnedTpmTriggeredAt:
        this.learnedTpmTriggeredAtMs > 0
          ? new Date(this.learnedTpmTriggeredAtMs).toISOString()
          : null,
      budgetPerMin: this.learnedTpmBudgetPerMin ?? this.tpmPacingBudgetPerMin,
      rollingTpm60s,
      peakTpm15m,
      headroomTokens60s: Math.max(0, (this.learnedTpmBudgetPerMin ?? this.tpmPacingBudgetPerMin) - rollingTpm60s),
      tpmBudgetCeilingPerMin: Math.max(this.tpmPacingBudgetPerMin, this.learnedTpmBudgetPerMin ?? 0),
      tpmBudgetAdjustCount: this.learnedTpmAdjustCount,
      tpmBudgetLastAdjustAt:
        this.learnedTpmLastAdjustAtMs > 0
          ? new Date(this.learnedTpmLastAdjustAtMs).toISOString()
          : null,
      tpmBudgetNextProbeAt: (() => {
        if (this.learnedTpmBudgetPerMin === null || !this.tpmBudgetProbeUpEnabled) return null;
        const ceiling = Math.max(this.tpmPacingBudgetPerMin, this.learnedTpmBudgetPerMin);
        if (this.learnedTpmBudgetPerMin >= ceiling) return null;
        const cleanMs = 30 * 60_000;
        const anchor = Math.max(
          this.learnedTpmTriggeredAtMs,
          this.learnedTpmLastAdjustAtMs,
          this.lastRateLimitAtMs,
        );
        return anchor > 0 ? new Date(anchor + cleanMs).toISOString() : null;
      })(),
      learnedTpmTriggeredAtRestored: this.learnedTpmTriggeredAtRestored,
      tpmEstimateSafetyFactor: this.tpmEstimateSafetyFactor,
      tpmEstimateSafetyFactorEffective:
        this.effectiveTpmEstimateSafetyFactor(nowMs),
      tpmEstimateSafetyCleanMs:
        this.lastRateLimitAtMs > 0
          ? Math.max(0, nowMs - this.lastRateLimitAtMs)
          : null,
      tpmSafetySnapbackCreditMs: this.tpmSafetySnapbackEarnedMs,
      tpmConc3BudgetFactor: this.tpmConc3BudgetFactor,
      tpmConc3BudgetFactorEffective: this.effectiveTpmConc3BudgetFactor(nowMs),
      tpmConc3FactorStepUpCapDelta: this.tpmConc3FactorStepUpCapDelta,
      tpmConc3GateCount: this.tpmConc3GateCount,
      tpmRelearnAny429Enabled: this.tpmRelearnAny429Enabled,
      tpmRelearnAny429Count: this.tpmRelearnAny429Count,
      tpmRelearnFarFromLineSkippedCount: this.tpmRelearnFarFromLineSkippedCount,
      tpmLegacyLineRepairCount: this.tpmLegacyLineRepairCount,
      tpmLastRelearnSource: this.tpmLastRelearnSource,
      tpmLine429Tpm: this.tpmLine429Tpm,
      tpmLine429At:
        this.tpmLine429AtMs > 0 ? new Date(this.tpmLine429AtMs).toISOString() : null,
      tpmProbeUpLineCapPerMin: this.probeUpLineCap(nowMs),
      tpmLearnedBudgetFloorPerMin: this.tpmLearnedBudgetFloorPerMin,
      tpmProbeUpFloorBypassCount: this.tpmProbeUpFloorBypassCount,
      tpmProbeUpAccelCount: this.tpmProbeUpAccelCount,
      tpmBudgetProbeState:
        this.learnedTpmBudgetPerMin === null
          ? "inactive"
          : this.learnedTpmBudgetPerMin >= Math.max(this.tpmPacingBudgetPerMin, this.learnedTpmBudgetPerMin)
            ? "at_ceiling"
            : this.learnedTpmAdjustCount > 0
              ? "probing_up"
              : "holding",
    };
  }

  /**
   * R16: Records actual wall-clock wait spent sleeping on `pacing_spacing`
   * so `pacingWaitMs15m` reflects true pacing smoothing overhead.
   */
  recordPacingWait(waitMs: number, nowMs = this.now()): void {
    if (!Number.isFinite(waitMs) || waitMs <= 0) return;
    this.pacingWaitEvents.push({
      atMs: Math.floor(nowMs),
      waitMs: Math.round(waitMs),
    });
    if (this.pacingWaitEvents.length > MAX_IDLE_HINT_RECORDS) {
      this.pacingWaitEvents.splice(
        0,
        this.pacingWaitEvents.length - MAX_IDLE_HINT_RECORDS,
      );
    }
  }

  private recordPacingDenial(waitMs: number, nowMs: number): void {
    this.pacingDenialEvents.push({
      atMs: Math.floor(nowMs),
      waitMs: Math.max(1, Math.round(waitMs)),
    });
    if (this.pacingDenialEvents.length > MAX_IDLE_HINT_RECORDS) {
      this.pacingDenialEvents.splice(
        0,
        this.pacingDenialEvents.length - MAX_IDLE_HINT_RECORDS,
      );
    }
  }

  /**
   * Immediately records realtime traffic arrival/completion so idle slot
   * borrowing drops effectiveBgConcurrency back to 2 without killing in-flight
   * background requests.
   */
  recordRealtimeActivity(nowMs = this.now()): void {
    if (nowMs > this.lastRealtimeAtMs) {
      this.lastRealtimeAtMs = nowMs;
    }
    const baseAllowed = Math.max(
      1,
      this.backgroundMaxConcurrency - this.backgroundSlotPenalty,
    );
    if (this.rampCurrentSlots > baseAllowed) {
      this.rampCurrentSlots = baseAllowed;
      this.rampNextUnlockAtMs = 0;
      this.rampReason = "none";
    }
  }

  /**
   * Syncs a recent rate-limit 429 timestamp discovered in persistent storage
   * (e.g. after API restart) so idle slot borrowing still respects the 15m guard.
   */
  syncExternalRateLimitAt(atMs: number, nowMs = this.now()): void {
    if (!Number.isFinite(atMs) || atMs <= 0) return;
    if (nowMs - atMs >= this.idleSlotBorrow429CooldownMs) return;
    if (atMs > this.lastRateLimitAtMs) {
      this.lastRateLimitAtMs = atMs;
      this.post429CleanSuccessStreak = 0;
    }
  }

  recentRateLimitCount(
    nowMs = this.now(),
    windowMs = this.idleSlotBorrow429CooldownMs,
  ): number {
    const cutoff = nowMs - Math.max(1_000, windowMs);
    while (
      this.recentRateLimit429Timestamps.length > 0 &&
      this.recentRateLimit429Timestamps[0]! <= cutoff
    ) {
      this.recentRateLimit429Timestamps.shift();
    }
    return this.recentRateLimit429Timestamps.length;
  }

  private activeRealtimeCount(nowMs: number): number {
    for (const [id, exp] of this.activeRealtimeLeases.entries()) {
      if (exp <= nowMs) this.activeRealtimeLeases.delete(id);
    }
    return this.activeRealtimeLeases.size;
  }

  /**
   * R14: Records an external lifecycle span (prefetch miss / DB fetch, DB persist
   * handoff, no pending work, or dispatch gate deferral) so zero-active idle
   * intervals in slotUtilization15m can be attributed to real root causes.
   */
  recordIdleHint(
    kind: AdmissionIdleHintKind,
    startedAtMs: number,
    endedAtMs: number,
  ): void {
    if (!Number.isFinite(startedAtMs) || !Number.isFinite(endedAtMs)) return;
    const start = Math.floor(startedAtMs);
    const end = Math.max(start + 1, Math.floor(endedAtMs));
    this.idleHints.push({ kind, startedAtMs: start, endedAtMs: end });
    if (this.idleHints.length > MAX_IDLE_HINT_RECORDS) {
      this.idleHints.splice(0, this.idleHints.length - MAX_IDLE_HINT_RECORDS);
    }
  }

  private recordTrackedLeaseAcquire(
    leaseId: string,
    priority: AdmissionPriority,
    nowMs: number,
    leaseMs: number,
  ): void {
    if (this.firstLeaseAcquiredAtMs === 0 || nowMs < this.firstLeaseAcquiredAtMs) {
      this.firstLeaseAcquiredAtMs = nowMs;
    }
    if (nowMs > this.lastTrackedDispatchAtMs) {
      this.lastTrackedDispatchAtMs = nowMs;
    }
    this.trackedDispatches.push({ at: nowMs, priority, leaseId });
    this.trackedActiveLeases.set(leaseId, {
      priority,
      acquiredAtMs: nowMs,
      expiresAtMs: nowMs + leaseMs,
    });
    this.pruneTrackedTelemetry(nowMs);
  }

  private recordTrackedLeaseRenew(
    leaseId: string,
    nowMs: number,
    nextLeaseMs: number,
  ): void {
    const entry = this.trackedActiveLeases.get(leaseId);
    if (entry) {
      entry.expiresAtMs = nowMs + nextLeaseMs;
    }
  }

  private recordTrackedLeaseRelease(leaseId: string, nowMs: number): void {
    const entry = this.trackedActiveLeases.get(leaseId);
    if (!entry) {
      this.notifyLeaseReleased();
      return;
    }
    this.trackedActiveLeases.delete(leaseId);
    const endedAtMs = Math.max(entry.acquiredAtMs, nowMs);
    this.completedLeaseSpans.push({
      priority: entry.priority,
      startedAtMs: entry.acquiredAtMs,
      endedAtMs,
    });
    if (this.learnedCapProbeLeaseId && leaseId === this.learnedCapProbeLeaseId) {
      // Probe lease ended before explicit recordSuccess/recordRateLimitBackoff:
      // immediately clear active probe lease (so no second probe can overlap),
      // keep a 5s resolution window for release->recordSuccess ordering, and
      // otherwise reset clean-window anchor so inconclusive errors don't spin.
      this.learnedCapLastReleasedProbe = {
        leaseId,
        startedAtMs: this.learnedCapProbeStartedAtMs,
        releasedAtMs: nowMs,
      };
      this.learnedCapProbeLeaseId = null;
      this.learnedCapProbeStartedAtMs = 0;
      if (this.learnedConcurrencyCap !== null) {
        this.learnedCapCleanWindowAnchorMs = Math.max(
          this.learnedCapCleanWindowAnchorMs,
          nowMs,
        );
        this.learnedCapLastProbeOutcome = "inconclusive";
      }
    }
    this.pruneTrackedTelemetry(nowMs);
    this.notifyLeaseReleased();
  }

  private pruneTrackedTelemetry(
    nowMs: number,
    utilizationWindowMs = SLOT_UTILIZATION_RETENTION_WINDOW_MS,
  ): void {
    const retentionMs = Math.max(
      SLOT_UTILIZATION_RETENTION_WINDOW_MS,
      utilizationWindowMs,
    );
    const dispatchCutoff = nowMs - Math.max(this.windowMs, retentionMs);
    while (
      this.trackedDispatches.length > 0 &&
      this.trackedDispatches[0]!.at <= dispatchCutoff
    ) {
      this.trackedDispatches.shift();
    }
    for (const [id, entry] of this.trackedActiveLeases.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        this.trackedActiveLeases.delete(id);
        this.completedLeaseSpans.push({
          priority: entry.priority,
          startedAtMs: entry.acquiredAtMs,
          endedAtMs: Math.max(entry.acquiredAtMs, entry.expiresAtMs),
        });
        if (this.learnedCapProbeLeaseId && id === this.learnedCapProbeLeaseId) {
          this.learnedCapProbeLeaseId = null;
          this.learnedCapProbeStartedAtMs = 0;
          if (this.learnedConcurrencyCap !== null) {
            this.learnedCapCleanWindowAnchorMs = Math.max(
              this.learnedCapCleanWindowAnchorMs,
              entry.expiresAtMs,
            );
            this.learnedCapLastProbeOutcome = "inconclusive";
          }
        }
      }
    }
    const spanCutoff = nowMs - retentionMs;
    while (
      this.completedLeaseSpans.length > 0 &&
      this.completedLeaseSpans[0]!.endedAtMs <= spanCutoff
    ) {
      this.completedLeaseSpans.shift();
    }
    if (this.completedLeaseSpans.length > MAX_COMPLETED_LEASE_SPANS) {
      this.completedLeaseSpans.splice(
        0,
        this.completedLeaseSpans.length - MAX_COMPLETED_LEASE_SPANS,
      );
    }
    while (
      this.cooldownSpans.length > 0 &&
      this.cooldownSpans[0]!.endedAtMs <= spanCutoff
    ) {
      this.cooldownSpans.shift();
    }
    while (
      this.rpmDeniedTimestamps.length > 0 &&
      this.rpmDeniedTimestamps[0]! <= spanCutoff
    ) {
      this.rpmDeniedTimestamps.shift();
    }
    while (
      this.idleHints.length > 0 &&
      this.idleHints[0]!.endedAtMs <= spanCutoff
    ) {
      this.idleHints.shift();
    }
    while (
      this.pacingDenialEvents.length > 0 &&
      this.pacingDenialEvents[0]!.atMs <= spanCutoff
    ) {
      this.pacingDenialEvents.shift();
    }
    while (
      this.pacingWaitEvents.length > 0 &&
      this.pacingWaitEvents[0]!.atMs <= spanCutoff
    ) {
      this.pacingWaitEvents.shift();
    }
    while (
      this.dispatchedTokenEvents.length > 0 &&
      this.dispatchedTokenEvents[0]!.atMs <= spanCutoff
    ) {
      this.dispatchedTokenEvents.shift();
    }
    const burst429Cutoff = nowMs - BURST_429_RETENTION_MS;
    while (
      this.recent429BurstSnapshots.length > 0 &&
      this.recent429BurstSnapshots[0]!.atMs <= burst429Cutoff
    ) {
      this.recent429BurstSnapshots.shift();
    }
  }

  private computePeakConcurrency(
    windowStart: number,
    windowEnd: number,
    nowMs: number,
  ): number {
    type SweepEvent = { at: number; delta: number };
    const events: SweepEvent[] = [];
    const addSpan = (startedAtMs: number, endedAtMs: number) => {
      const s = Math.max(windowStart, startedAtMs);
      const e = Math.min(windowEnd, endedAtMs);
      if (e <= s) return;
      events.push({ at: s, delta: 1 });
      events.push({ at: e, delta: -1 });
    };
    for (const span of this.completedLeaseSpans) {
      addSpan(span.startedAtMs, span.endedAtMs);
    }
    for (const entry of this.trackedActiveLeases.values()) {
      if (entry.expiresAtMs <= windowStart) continue;
      addSpan(entry.acquiredAtMs, Math.min(nowMs, entry.expiresAtMs));
    }
    if (events.length === 0) return 0;
    events.sort((a, b) => (a.at !== b.at ? a.at - b.at : a.delta - b.delta));
    let cur = 0;
    let peak = 0;
    for (const ev of events) {
      cur += ev.delta;
      if (cur > peak) peak = cur;
    }
    return peak;
  }

  private capture429BurstSnapshot(
    nowMs: number,
    effectiveBgAt429: number,
    stageAt429: RateLimitRecoveryStage,
  ): RateLimit429BurstSnapshot {
    const windowStart = nowMs - 60_000;
    const recentTimestamps = this.trackedDispatches
      .filter((d) => d.at >= windowStart && d.at <= nowMs)
      .map((d) => d.at)
      .sort((a, b) => a - b);
    const stats = computeBurstWindowStats(recentTimestamps);
    let activeAt429 = 0;
    for (const entry of this.trackedActiveLeases.values()) {
      if (entry.expiresAtMs > nowMs) activeAt429 += 1;
    }
    const peakConcurrencyIn60s = Math.max(
      activeAt429,
      this.computePeakConcurrency(windowStart, nowMs, nowMs),
    );
    const dispatchOffsetsSec = recentTimestamps
      .slice(-30)
      .map((at) => Number(((at - nowMs) / 1_000).toFixed(2)));
    const tokensIn60s = this.rollingTokensIn60s(nowMs);
    const snapshot: RateLimit429BurstSnapshot = {
      at: new Date(nowMs).toISOString(),
      atMs: nowMs,
      windowSeconds: 60,
      dispatchesIn60s: recentTimestamps.length,
      dispatchOffsetsSec,
      maxDispatchesIn1s: stats.maxIn1s,
      maxDispatchesIn5s: stats.maxIn5s,
      minDispatchGapMs: stats.minGapMs,
      peakConcurrencyIn60s,
      tokensIn60s,
      activeAt429,
      effectiveBgAt429,
      stageAt429,
    };
    this.recent429BurstSnapshots.push(snapshot);
    if (this.recent429BurstSnapshots.length > MAX_429_BURST_SNAPSHOTS) {
      this.recent429BurstSnapshots.splice(
        0,
        this.recent429BurstSnapshots.length - MAX_429_BURST_SNAPSHOTS,
      );
    }
    return snapshot;
  }

  /**
   * R16: Computes 15-minute dispatch burst & pacing observability metrics
   * (minDispatchGapMs15m, maxDispatchesIn1s15m, maxDispatchesIn5s15m,
   * pacingWaitMs15m, peakConcurrency15m, and pre-429 60s burst snapshots).
   */
  burstMetricsSnapshot(
    nowMs = this.now(),
    windowMs = SLOT_UTILIZATION_WINDOW_MS,
  ): DispatchBurstMetrics15m {
    const safeWindowMs = Math.max(1_000, Math.floor(windowMs));
    this.pruneTrackedTelemetry(nowMs, Math.max(SLOT_UTILIZATION_WINDOW_MS, safeWindowMs));
    const windowStart = Math.max(this.createdAtMs, nowMs - safeWindowMs);
    const dispatchTimestamps = this.trackedDispatches
      .filter((d) => d.at >= windowStart && d.at <= nowMs)
      .map((d) => d.at)
      .sort((a, b) => a - b);
    const stats = computeBurstWindowStats(dispatchTimestamps);
    const peakConcurrency15m = this.computePeakConcurrency(
      windowStart,
      nowMs,
      nowMs,
    );
    let pacingDenials15m = 0;
    for (const ev of this.pacingDenialEvents) {
      if (ev.atMs >= windowStart && ev.atMs <= nowMs) pacingDenials15m += 1;
    }
    let pacingWaitMs15m = 0;
    let pacingWaitCount15m = 0;
    for (const ev of this.pacingWaitEvents) {
      if (ev.atMs >= windowStart && ev.atMs <= nowMs) {
        pacingWaitMs15m += ev.waitMs;
        pacingWaitCount15m += 1;
      }
    }
    const rollingTpm60s = this.rollingTokensIn60s(nowMs);
    const peakTpm15m = Math.max(
      rollingTpm60s,
      this.computePeakTpmInWindow(windowStart, nowMs),
    );
    return {
      windowSeconds: Math.round(safeWindowMs / 1_000),
      dispatches15m: dispatchTimestamps.length,
      minDispatchGapMs15m: stats.minGapMs,
      avgDispatchGapMs15m: stats.avgGapMs,
      p10DispatchGapMs15m: stats.p10GapMs,
      maxDispatchesIn1s15m: stats.maxIn1s,
      maxDispatchesIn5s15m: stats.maxIn5s,
      peakConcurrency15m,
      rollingTpm60s,
      peakTpm15m,
      pacingDenials15m,
      pacingWaitMs15m: Math.round(pacingWaitMs15m),
      avgPacingWaitMs15m:
        pacingWaitCount15m > 0
          ? Math.round(pacingWaitMs15m / pacingWaitCount15m)
          : null,
      recent429BurstSnapshots: this.recent429BurstSnapshots.slice(-5),
    };
  }

  private evaluateConcurrencyRamp(params: {
    rawTargetBg: number;
    quotaState: AdmissionQuotaState;
    cooldownActive: boolean;
    borrowedSlotTarget: boolean;
    inPost429Window: boolean;
    nowMs: number;
    commit: boolean;
  }): ConcurrencyRampState {
    const rawTarget = Math.max(0, Math.floor(params.rawTargetBg));
    if (!this.concurrencyRampEnabled || this.concurrencyRampStaggerMs <= 0) {
      return {
        enabled: this.concurrencyRampEnabled,
        active: false,
        targetBgConcurrency: rawTarget,
        rampedBgConcurrency: rawTarget,
        staggerMs: this.concurrencyRampStaggerMs,
        reason: "none",
        nextSlotUnlockAtMs: null,
        nextSlotUnlockInMs: 0,
        lastStepAtMs: this.rampLastStepAtMs > 0 ? this.rampLastStepAtMs : null,
      };
    }

    let curSlots = this.rampCurrentSlots;
    let nextUnlockAt = this.rampNextUnlockAtMs;
    let lastStepAt = this.rampLastStepAtMs;
    let reason = this.rampReason;

    if (params.quotaState === "stopped" || params.cooldownActive) {
      curSlots = 1;
      nextUnlockAt = 0;
      reason = params.cooldownActive ? "post_429_recovery" : "none";
      if (params.commit) {
        this.rampCurrentSlots = curSlots;
        this.rampNextUnlockAtMs = nextUnlockAt;
        this.rampReason = reason;
        this.rampLastObservedMs = Math.max(this.rampLastObservedMs, params.nowMs);
      }
      return {
        enabled: true,
        active: false,
        targetBgConcurrency: rawTarget,
        rampedBgConcurrency: Math.min(rawTarget, 1),
        staggerMs: this.concurrencyRampStaggerMs,
        reason,
        nextSlotUnlockAtMs: null,
        nextSlotUnlockInMs: 0,
        lastStepAtMs: lastStepAt > 0 ? lastStepAt : null,
      };
    }

    if (rawTarget <= curSlots) {
      curSlots = Math.max(1, rawTarget);
      nextUnlockAt = 0;
      reason = "none";
    } else {
      if (nextUnlockAt === 0) {
        if (params.inPost429Window) {
          reason = "post_429_recovery";
        } else if (
          this.firstLeaseAcquiredAtMs === 0 &&
          params.nowMs - this.createdAtMs <=
            Math.max(60_000, this.concurrencyRampStaggerMs * 3)
        ) {
          reason = "startup";
        } else if (params.borrowedSlotTarget) {
          reason = "borrow_restore";
        } else {
          reason = "target_increase";
        }
        nextUnlockAt = params.nowMs + this.concurrencyRampStaggerMs;
      }
      while (
        curSlots < rawTarget &&
        nextUnlockAt > 0 &&
        params.nowMs >= nextUnlockAt
      ) {
        curSlots += 1;
        lastStepAt = nextUnlockAt;
        if (curSlots < rawTarget) {
          nextUnlockAt += this.concurrencyRampStaggerMs;
        } else {
          nextUnlockAt = 0;
          reason = "none";
        }
      }
    }

    if (params.commit) {
      this.rampCurrentSlots = curSlots;
      this.rampNextUnlockAtMs = nextUnlockAt;
      this.rampLastStepAtMs = lastStepAt;
      this.rampReason = reason;
      this.rampLastObservedMs = Math.max(this.rampLastObservedMs, params.nowMs);
    }

    const rampedBg = Math.max(1, Math.min(rawTarget, curSlots));
    const active = rampedBg < rawTarget && nextUnlockAt > params.nowMs;
    return {
      enabled: true,
      active,
      targetBgConcurrency: rawTarget,
      rampedBgConcurrency: rampedBg,
      staggerMs: this.concurrencyRampStaggerMs,
      reason: active ? reason : "none",
      nextSlotUnlockAtMs: active ? nextUnlockAt : null,
      nextSlotUnlockInMs: active ? Math.max(0, nextUnlockAt - params.nowMs) : 0,
      lastStepAtMs: lastStepAt > 0 ? lastStepAt : null,
    };
  }

  /**
   * R10: Computes exact in-flight slot-second utilization over a rolling window
   * (default 15 minutes) using sweep-line integration over all active and
   * recently completed admission leases (works identically in Redis & local mode).
   */
  slotUtilizationSnapshot(
    nowMs = this.now(),
    quotaState: AdmissionQuotaState = "normal",
    windowMs = SLOT_UTILIZATION_WINDOW_MS,
  ): SlotUtilizationSnapshot {
    const safeWindowMs = Math.max(1_000, Math.floor(windowMs));
    this.pruneTrackedTelemetry(nowMs, Math.max(SLOT_UTILIZATION_WINDOW_MS, safeWindowMs));
    const limits = this.effectiveLimits(quotaState, nowMs);
    const windowStart = Math.max(this.createdAtMs, nowMs - safeWindowMs);
    const effectiveWindowMs = Math.max(1_000, nowMs - windowStart);
    const effectiveWindowSeconds = effectiveWindowMs / 1_000;

    type SweepEvent = { at: number; delta: number };
    const allEvents: SweepEvent[] = [];
    let inFlightSlotMs = 0;
    let bgInFlightSlotMs = 0;
    let completedInWindow = 0;
    let completedDurationSumMs = 0;

    const addSpan = (
      priority: AdmissionPriority,
      startedAtMs: number,
      endedAtMs: number,
      completed: boolean,
    ) => {
      if (completed && endedAtMs >= windowStart && endedAtMs <= nowMs) {
        completedInWindow += 1;
        completedDurationSumMs += Math.max(0, endedAtMs - startedAtMs);
      }
      const clampedStart = Math.max(windowStart, startedAtMs);
      const clampedEnd = Math.min(nowMs, endedAtMs);
      if (clampedEnd <= clampedStart) return;
      const dur = clampedEnd - clampedStart;
      inFlightSlotMs += dur;
      if (priority === "background") bgInFlightSlotMs += dur;
      allEvents.push({ at: clampedStart, delta: 1 });
      allEvents.push({ at: clampedEnd, delta: -1 });
    };

    for (const span of this.completedLeaseSpans) {
      addSpan(span.priority, span.startedAtMs, span.endedAtMs, true);
    }
    let activeCount = 0;
    let activeBackgroundCount = 0;
    for (const entry of this.trackedActiveLeases.values()) {
      if (entry.expiresAtMs <= nowMs) continue;
      activeCount += 1;
      if (entry.priority === "background") activeBackgroundCount += 1;
      addSpan(entry.priority, entry.acquiredAtMs, nowMs, false);
    }

    // Sweep-line to measure exact wall-clock seconds with >=1 active lease,
    // >=effectiveBgConcurrency active leases (full saturation), and exact
    // zero-active idle intervals with root-cause attribution (R14).
    allEvents.sort((a, b) => (a.at !== b.at ? a.at - b.at : a.delta - b.delta));
    let activeBusyMs = 0;
    let fullSaturationMs = 0;
    let curConc = 0;
    let prevAt = windowStart;
    const saturationTarget = Math.max(1, limits.effectiveBgConcurrency);
    const idleIntervals: Array<{ start: number; end: number }> = [];
    for (const ev of allEvents) {
      if (ev.at > prevAt) {
        const dt = ev.at - prevAt;
        if (curConc >= 1) activeBusyMs += dt;
        else idleIntervals.push({ start: prevAt, end: ev.at });
        if (curConc >= saturationTarget) fullSaturationMs += dt;
      }
      curConc += ev.delta;
      prevAt = ev.at;
    }
    if (nowMs > prevAt) {
      const dt = nowMs - prevAt;
      if (curConc >= 1) activeBusyMs += dt;
      else idleIntervals.push({ start: prevAt, end: nowMs });
      if (curConc >= saturationTarget) fullSaturationMs += dt;
    }

    const byReasonMs = {} as Record<
      ZeroIdleReasonKey,
      { count: number; ms: number }
    >;
    for (const key of ZERO_IDLE_REASON_KEYS) {
      byReasonMs[key] = { count: 0, ms: 0 };
    }
    const overlapsSpan = (
      spans: ReadonlyArray<{ startedAtMs: number; endedAtMs: number }>,
      start: number,
      end: number,
      slackMs = 0,
    ) =>
      spans.some(
        (s) => s.endedAtMs + slackMs >= start && s.startedAtMs - slackMs <= end,
      );
    const classifyZeroIdleInterval = (
      start: number,
      end: number,
    ): ZeroIdleReasonKey => {
      const dur = end - start;
      // 1. Cold boot before any lease has ever been acquired since process start
      if (
        start <= this.createdAtMs + 500 &&
        (this.firstLeaseAcquiredAtMs === 0 || end <= this.firstLeaseAcquiredAtMs)
      ) {
        return "startup_warmup";
      }
      // 2. Explicit 429 / account cooldown overlap
      if (overlapsSpan(this.cooldownSpans, start, end, 250)) {
        return "cooldown_429";
      }
      // 3. Quota 95% hard stop
      if (quotaState === "stopped") {
        return "quota_stopped";
      }
      // 4. Rolling RPM or probe spacing denial during this idle gap
      if (
        this.rpmDeniedTimestamps.some(
          (ts) => ts >= start - 250 && ts <= end + 250,
        )
      ) {
        return "rpm_or_pacing_wait";
      }
      // 5. Cold DB candidate scan / prefetch miss recorded during this idle gap
      if (
        this.idleHints.some(
          (h) =>
            h.kind === "prefetch_miss_or_db_fetch" &&
            h.endedAtMs + 500 >= start &&
            h.startedAtMs - 500 <= end,
        )
      ) {
        return "prefetch_miss_or_db_fetch";
      }
      // 6. Explicit no_pending_work signal
      if (
        this.idleHints.some(
          (h) =>
            h.kind === "no_pending_work" &&
            h.endedAtMs + 1_000 >= start &&
            h.startedAtMs - 1_000 <= end,
        )
      ) {
        return "no_pending_work";
      }
      // 7. DB persist handoff or short (<5s) inter-batch dispatch handoff gap
      if (
        dur <= 5_000 ||
        this.idleHints.some(
          (h) =>
            h.kind === "persist_handoff" &&
            h.endedAtMs + 500 >= start &&
            h.startedAtMs - 500 <= end,
        )
      ) {
        return "persist_or_dispatch_gap";
      }
      return "worker_poll_or_unscheduled";
    };

    let attributedIdleMs = 0;
    for (const interval of idleIntervals) {
      const dur = Math.max(0, interval.end - interval.start);
      if (dur <= 0) continue;
      const reason = classifyZeroIdleInterval(interval.start, interval.end);
      byReasonMs[reason].count += 1;
      byReasonMs[reason].ms += dur;
      attributedIdleMs += dur;
    }
    const zeroIdleByReason = {} as Record<
      ZeroIdleReasonKey,
      { count: number; seconds: number }
    >;
    for (const key of ZERO_IDLE_REASON_KEYS) {
      zeroIdleByReason[key] = {
        count: byReasonMs[key].count,
        seconds: Number((byReasonMs[key].ms / 1_000).toFixed(2)),
      };
    }
    const zeroIdleReasons: ZeroIdleReasonBreakdown = {
      totalIdleIntervals: idleIntervals.length,
      totalIdleSeconds: Number((attributedIdleMs / 1_000).toFixed(2)),
      byReason: zeroIdleByReason,
    };

    const inFlightSlotSeconds = inFlightSlotMs / 1_000;
    const bgInFlightSlotSeconds = bgInFlightSlotMs / 1_000;
    const availableSlotSeconds =
      effectiveWindowSeconds * Math.max(1, limits.maxConcurrency);
    const effectiveBgAvailableSlotSeconds =
      effectiveWindowSeconds * Math.max(1, limits.effectiveBgConcurrency);
    const zeroActiveIdleMs = Math.max(0, effectiveWindowMs - activeBusyMs);

    const dispatchesInWindow = this.trackedDispatches.filter(
      (d) => d.at >= windowStart && d.at <= nowMs,
    ).length;

    const startupWarmupMs =
      this.firstLeaseAcquiredAtMs > 0
        ? Math.max(0, this.firstLeaseAcquiredAtMs - this.createdAtMs)
        : Math.max(0, nowMs - this.createdAtMs);
    const windowSecondsRounded = Math.round(safeWindowMs / 1_000);
    const windowActualSeconds = Number(effectiveWindowSeconds.toFixed(1));

    return {
      windowSeconds: windowSecondsRounded,
      effectiveWindowSeconds: windowActualSeconds,
      windowActualSeconds,
      isFullWindow: effectiveWindowMs >= safeWindowMs - 1_000,
      startupWarmupSeconds: Number((startupWarmupMs / 1_000).toFixed(2)),
      inFlightSlotSeconds: Number(inFlightSlotSeconds.toFixed(2)),
      bgInFlightSlotSeconds: Number(bgInFlightSlotSeconds.toFixed(2)),
      availableSlotSeconds: Number(availableSlotSeconds.toFixed(2)),
      effectiveBgAvailableSlotSeconds: Number(
        effectiveBgAvailableSlotSeconds.toFixed(2),
      ),
      utilizationRatio: Number(
        Math.min(1, inFlightSlotSeconds / Math.max(1, availableSlotSeconds)).toFixed(4),
      ),
      bgUtilizationRatio: Number(
        Math.min(
          1,
          bgInFlightSlotSeconds / Math.max(1, effectiveBgAvailableSlotSeconds),
        ).toFixed(4),
      ),
      utilVsEffBg: Number(
        Math.min(
          1,
          bgInFlightSlotSeconds / Math.max(1, effectiveBgAvailableSlotSeconds),
        ).toFixed(4),
      ),
      utilVsMaxConc: Number(
        Math.min(1, inFlightSlotSeconds / Math.max(1, availableSlotSeconds)).toFixed(4),
      ),
      avgConcurrency: Number(
        (inFlightSlotSeconds / effectiveWindowSeconds).toFixed(3),
      ),
      avgBgConcurrency: Number(
        (bgInFlightSlotSeconds / effectiveWindowSeconds).toFixed(3),
      ),
      activeBusySeconds: Number((activeBusyMs / 1_000).toFixed(2)),
      fullSaturationSeconds: Number((fullSaturationMs / 1_000).toFixed(2)),
      zeroActiveIdleSeconds: Number((zeroActiveIdleMs / 1_000).toFixed(2)),
      zeroActiveIdleRatio: Number(
        (zeroActiveIdleMs / effectiveWindowMs).toFixed(4),
      ),
      zeroIdleReasons,
      activeCount,
      activeBackgroundCount,
      activeRealtimeCount: this.activeRealtimeCount(nowMs),
      completedRequests: completedInWindow,
      avgServiceSeconds:
        completedInWindow > 0
          ? Number((completedDurationSumMs / completedInWindow / 1_000).toFixed(2))
          : null,
      effectiveRpm: Number(
        ((dispatchesInWindow / effectiveWindowSeconds) * 60).toFixed(2),
      ),
    };
  }

  /**
   * Apply rate backoff on 429 rate_limit_error (K04):
   * - multiplies effective RPM by multiplier (default 0.8)
   * - drops background concurrency by 1 slot (min 1)
   * - sets account-wide cooldown until cooldownUntilMs
   */
  async recordRateLimitBackoff(params: {
    cooldownUntilMs: number;
    throttleMultiplier?: number;
    dropBackgroundSlot?: boolean;
  }): Promise<void> {
    const nowMs = this.now();
    // If a new 429 occurs while actively probing slot 3, escalate the stepped
    // recovery cooldown so repeat 429s never oscillate.
    const priorLimits = this.effectiveLimits("normal", nowMs, { commitRamp: false });
    const snapshot = this.capture429BurstSnapshot(
      nowMs,
      priorLimits.effectiveBgConcurrency,
      priorLimits.rateLimitRecovery.stage,
    );
    if (priorLimits.rateLimitRecovery.stage === "borrow_probe") {
      this.probeFailureEscalations = Math.min(2, this.probeFailureEscalations + 1);
    }
    // R16b learned concurrency cap: if 429 occurred with peakConcurrency>=3 (or
    // during a slot-3 recovery probe), learn cap=2 for a long hold window (default
    // 90m, escalating up to maxHoldMs=240m on repeat/probe failure) so effBg stays
    // steady at 2 instead of oscillating 1<->3.
    const recentlyReleasedProbe =
      this.learnedCapLastReleasedProbe !== null &&
      nowMs - this.learnedCapLastReleasedProbe.releasedAtMs <= 5_000;
    const wasLearnedCapProbing =
      this.learnedCapProbeLeaseId !== null || recentlyReleasedProbe;
    const hitAtConcurrency3 =
      snapshot.peakConcurrencyIn60s >= 3 || snapshot.activeAt429 >= 3;
    // R24: TPM budget learning runs for every 429 (legacy conc-3 rule + near-line).
    this.learnTpmFrom429(
      nowMs,
      this.concurrencyCapLearningEnabled && (wasLearnedCapProbing || hitAtConcurrency3),
    );
    if (this.concurrencyCapLearningEnabled) {
      if (wasLearnedCapProbing || hitAtConcurrency3) {
        const capTarget = Math.max(1, Math.min(2, this.backgroundMaxConcurrency));
        if (wasLearnedCapProbing) {
          this.learnedCapFailures = Math.min(3, Math.max(2, this.learnedCapFailures + 1));
          this.learnedCapLastProbeOutcome = "failed_429";
        } else if (
          this.learnedConcurrencyCap !== null &&
          nowMs < this.learnedCapUntilMs
        ) {
          this.learnedCapFailures = Math.min(3, this.learnedCapFailures + 1);
        } else {
          this.learnedCapFailures = Math.max(1, Math.min(3, this.learnedCapFailures + 1));
        }
        const holdMultiplier =
          this.learnedCapFailures >= 3
            ? this.concurrencyCapMaxHoldMs / Math.max(1, this.concurrencyCapHoldMs)
            : this.learnedCapFailures === 2
              ? 1.5
              : 1;
        const holdDurationMs = Math.min(
          this.concurrencyCapMaxHoldMs,
          Math.max(
            this.concurrencyCapHoldMs,
            Math.round(this.concurrencyCapHoldMs * holdMultiplier),
          ),
        );
        this.learnedConcurrencyCap = capTarget;
        this.learnedCapReason = wasLearnedCapProbing
          ? "probe_429_at_concurrency_3"
          : "rate_limit_429_at_peak_concurrency_3";
        this.learnedCapUntilMs = nowMs + holdDurationMs;
        this.learnedCapCleanWindowAnchorMs = Math.max(
          nowMs,
          params.cooldownUntilMs,
        );
        this.learnedCapProbeLeaseId = null;
        void this.persistLearnedCap();
        this.learnedCapProbeStartedAtMs = 0;
        this.learnedCapLastReleasedProbe = null;
      } else if (this.learnedConcurrencyCap !== null) {
        // A 429 at concurrency<=2 while cap is active resets the clean-window clock
        // so we never probe slot 3 until a full cleanProbeMs passes without 429s.
        // R30: a low-TPM 429 is upstream noise, not evidence slot 3 is
        // unsafe — resetting the full 30m clean window for it indefinitely
        // postpones the probe. Near-line 429s still reset. Roll back with
        // AI_TPM_RELEARN_ANY_429_ENABLED=false.
        // R38: "low" must align with the near-line definition in
        // learnTpmFrom429 (>=40k AND >=85% of budget). The old <50% of
        // budget left a dead zone: once the budget learned down to the
        // provider line (~50.8k on 2027-01-01), conc2 steady TPM 27-41k
        // (53-81% of budget) 429s neither relearned TPM nor counted as
        // noise, so every one dropped a slot (effBg oscillating 2->1
        // every few minutes, skipped count stuck at 0). Below near-line
        // is not TPM evidence; pacing + cooldown + throttle still apply.
        const budget =
          this.learnedTpmBudgetPerMin ?? this.tpmPacingBudgetPerMin;
        const lowTpmNoise =
          this.tpmRelearnAny429Enabled &&
          !this.isNearLineTpm(snapshot.tokensIn60s, budget);
        // R33: remember the classification — the probe clean-window anchor
        // previously took max(anchor, lastRateLimitAtMs), so every noise
        // 429 reset the 30m window anyway and the R30 exemption never took
        // effect in production (2026-12-31 night: probe never fired).
        this.lastRateLimitLowTpmNoise = lowTpmNoise;
        if (!lowTpmNoise) {
          this.learnedCapCleanWindowAnchorMs = Math.max(
            nowMs,
            params.cooldownUntilMs,
          );
        }
      } else {
        // R37: cap already cleared (probe succeeded / hold expired) but a
        // low-TPM 429 at conc<=2 is still upstream noise. R36 only
        // classified noise while capped, so uncapped noise 429s kept
        // dropping a slot + resetting ramp (2027-01-01 06:13 JST:
        // cap=null yet effBg=1, tier0 concurrency_below_2). Classify the
        // same way; near-line 429s stay full penalty.
        const budget =
          this.learnedTpmBudgetPerMin ?? this.tpmPacingBudgetPerMin;
        this.lastRateLimitLowTpmNoise =
          this.tpmRelearnAny429Enabled &&
          (this.tpmPacingEnabled || this.learnedTpmBudgetPerMin !== null) &&
          !this.isNearLineTpm(snapshot.tokensIn60s, budget);
      }
    } else {
      this.lastRateLimitLowTpmNoise = false;
    }
    // R36: a low-TPM noise 429 at conc<=2 while capped (R30 classification)
    // is upstream noise, not evidence conc2 is unsafe. Dropping a slot and
    // resetting the ramp for it kept effBg=1 for ~32% of samples on
    // 2027-01-01 (R35 long window) and dragged the conc2 steady rate.
    // Keep the cooldown; skip slot penalty and ramp reset. R39 also skips
    // the rateMultiplier throttle: production 2027-01-01 noise 429s every
    // few minutes pinned rateMultiplier at 0.512-0.8 in 29/55 samples,
    // scaling bgRpm 8->4-6 and holding recovery in rate_rebound, although
    // a below-near-line 429 is not RPM evidence either (effRpm ~1.8).
    // Near-line/conc3/probe 429s clear the noise flag above
    // and keep the full penalty. Roll back with
    // AI_TPM_RELEARN_ANY_429_ENABLED=false (flag never set then).
    const noise429 =
      this.lastRateLimitLowTpmNoise &&
      !hitAtConcurrency3 &&
      !wasLearnedCapProbing;
    if (noise429) this.noiseSlotPenaltySkippedCount += 1;
    // Reset concurrency ramp so post-429 recovery climbs slot-by-slot (+staggerMs)
    // instead of firing multiple background slots simultaneously when cooldown ends.
    if (!noise429) {
      this.rampCurrentSlots = 1;
      this.rampNextUnlockAtMs = 0;
      this.rampReason = "post_429_recovery";
    }
    const mult = params.throttleMultiplier ?? 0.8;
    if (noise429) {
      this.noiseRateThrottleSkippedCount += 1;
    } else if (mult > 0 && mult < 1) {
      this.rateMultiplier = Math.max(0.25, Number((this.rateMultiplier * mult).toFixed(3)));
    }
    if (params.dropBackgroundSlot && !noise429) {
      this.backgroundSlotPenalty = Math.min(
        Math.max(0, this.backgroundMaxConcurrency - 1),
        this.backgroundSlotPenalty + 1,
      );
    }
    this.cleanSuccessStreak = 0;
    this.post429CleanSuccessStreak = 0;
    // R29: long clean run before this 429 earns partial snapback credit;
    // a repeat 429 inside 2h earns none (full snapback, conservative).
    // R49: production 2027-01-01 07:38 UTC fired TWO 429s 3.7s apart (two
    // in-flight conc3 leases hitting the same wall); the second one saw
    // "repeat inside 2h" and wiped the credit the first had just earned,
    // so safety factor snapped 1.15->1.3 and conc3 factor to base 0.85
    // instead of the intended 1.2 / 0.875 intermediate step. A burst
    // repeat within 5m is the same incident, not a new failure: keep the
    // earned credit. A genuine repeat after the burst window still wipes.
    const sinceLast429Ms =
      this.lastRateLimitAtMs > 0 ? nowMs - this.lastRateLimitAtMs : -1;
    this.tpmSafetySnapbackEarnedMs =
      sinceLast429Ms >= 2 * 60 * 60_000
        ? this.tpmSafetySnapbackCreditMs
        : sinceLast429Ms <= 5 * 60_000 && this.tpmSafetySnapbackEarnedMs > 0
          ? this.tpmSafetySnapbackEarnedMs
          : 0;
    this.lastRateLimitAtMs = nowMs;
    this.recentRateLimit429Timestamps.push(nowMs);
    this.recentRateLimitCount(nowMs);
    this.lastRecoveryStepAtMs = Math.max(nowMs, params.cooldownUntilMs);
    void this.persistLearnedCap();
    await this.setCooldown(params.cooldownUntilMs);
  }

  /**
   * Gently step rate back up after clean observation windows and restore
   * penalized background concurrency slots quickly once rateMultiplier rebounds.
   */
  recordCleanWindow(nowMs = this.now()): void {
    if (this.rateMultiplier < 1) {
      this.rateMultiplier = Math.min(1, Number((this.rateMultiplier / 0.8).toFixed(3)));
      if (this.rateMultiplier >= 0.99) {
        this.rateMultiplier = 1;
        this.backgroundSlotPenalty = Math.max(0, this.backgroundSlotPenalty - 1);
      } else if (
        this.stepped429RecoveryEnabled &&
        this.rateMultiplier >= 0.8 &&
        this.backgroundSlotPenalty > 0
      ) {
        // R13: Restore effBg 1->2 as soon as rateMultiplier rebounds to >=0.8
        // instead of holding single-slot starvation across multiple windows.
        this.backgroundSlotPenalty = Math.max(0, this.backgroundSlotPenalty - 1);
      }
    } else if (this.backgroundSlotPenalty > 0) {
      this.backgroundSlotPenalty = Math.max(0, this.backgroundSlotPenalty - 1);
    }
    this.cleanSuccessStreak = 0;
    this.lastRecoveryStepAtMs = nowMs;
  }

  /**
   * Called by AiGatewayService after every successful upstream MegaSeek call.
   * Tracks both rateMultiplier rebound (`cleanSuccessStreak`) and post-429
   * stepped borrow recovery (`post429CleanSuccessStreak`).
   */
  recordSuccess(
    nowMs = this.now(),
    options?: { leaseId?: string },
  ): {
    steppedUp: boolean;
    rateMultiplier: number;
    backgroundSlotPenalty: number;
  } {
    if (this.localCooldownUntilMs > nowMs) {
      return {
        steppedUp: false,
        rateMultiplier: this.rateMultiplier,
        backgroundSlotPenalty: this.backgroundSlotPenalty,
      };
    }
    // R16b: Resolve single slot-3 probe when the probe request completes cleanly
    // with zero 429s since probe dispatch (handles both recordSuccess->release
    // and release->recordSuccess ordering).
    if (this.concurrencyCapLearningEnabled && this.learnedConcurrencyCap !== null) {
      const activeProbeMatches =
        this.learnedCapProbeLeaseId !== null &&
        (options?.leaseId === undefined ||
          options.leaseId === this.learnedCapProbeLeaseId) &&
        this.lastRateLimitAtMs < this.learnedCapProbeStartedAtMs;
      const releasedProbeMatches =
        this.learnedCapLastReleasedProbe !== null &&
        nowMs - this.learnedCapLastReleasedProbe.releasedAtMs <= 5_000 &&
        (options?.leaseId === undefined ||
          options.leaseId === this.learnedCapLastReleasedProbe.leaseId) &&
        this.lastRateLimitAtMs < this.learnedCapLastReleasedProbe.startedAtMs;
      if (activeProbeMatches || releasedProbeMatches) {
        this.learnedConcurrencyCap = null;
        this.learnedCapReason = null;
        this.learnedCapUntilMs = 0;
        this.learnedCapCleanWindowAnchorMs = 0;
        this.learnedCapFailures = 0;
        this.learnedCapProbeLeaseId = null;
        this.learnedCapProbeStartedAtMs = 0;
        this.learnedCapLastReleasedProbe = null;
        this.learnedCapLastProbeOutcome = "succeeded";
      }
    }
    const withinFull429Window =
      this.lastRateLimitAtMs > 0 &&
      nowMs - this.lastRateLimitAtMs < this.idleSlotBorrow429CooldownMs;
    if (withinFull429Window) {
      this.post429CleanSuccessStreak += 1;
    } else if (this.probeFailureEscalations > 0) {
      this.probeFailureEscalations = 0;
    }

    if (this.rateMultiplier >= 1 && this.backgroundSlotPenalty <= 0) {
      this.cleanSuccessStreak = 0;
      return {
        steppedUp: false,
        rateMultiplier: this.rateMultiplier,
        backgroundSlotPenalty: this.backgroundSlotPenalty,
      };
    }
    this.cleanSuccessStreak += 1;
    const windowAnchor = Math.max(
      this.lastRecoveryStepAtMs,
      this.lastRateLimitAtMs,
      this.localCooldownUntilMs,
    );
    if (
      this.cleanSuccessStreak >= this.cleanSuccessesPerStep &&
      nowMs - windowAnchor >= this.cleanWindowMs
    ) {
      this.recordCleanWindow(nowMs);
      return {
        steppedUp: true,
        rateMultiplier: this.rateMultiplier,
        backgroundSlotPenalty: this.backgroundSlotPenalty,
      };
    }
    return {
      steppedUp: false,
      rateMultiplier: this.rateMultiplier,
      backgroundSlotPenalty: this.backgroundSlotPenalty,
    };
  }

  /**
   * Periodic timer hook so a heavily throttled instance (e.g. 0.25x -> 1 RPM)
   * also recovers after an idle clean window with zero 429s past cooldown.
   */
  maybeRecoverOnCleanWindow(nowMs = this.now()): {
    steppedUp: boolean;
    rateMultiplier: number;
    backgroundSlotPenalty: number;
  } {
    if (this.rateMultiplier >= 1 && this.backgroundSlotPenalty <= 0) {
      return {
        steppedUp: false,
        rateMultiplier: this.rateMultiplier,
        backgroundSlotPenalty: this.backgroundSlotPenalty,
      };
    }
    if (this.localCooldownUntilMs > nowMs) {
      return {
        steppedUp: false,
        rateMultiplier: this.rateMultiplier,
        backgroundSlotPenalty: this.backgroundSlotPenalty,
      };
    }
    const windowAnchor = Math.max(
      this.lastRecoveryStepAtMs,
      this.lastRateLimitAtMs,
      this.localCooldownUntilMs,
    );
    if (nowMs - windowAnchor >= this.idleCleanWindowMs) {
      this.recordCleanWindow(nowMs);
      return {
        steppedUp: true,
        rateMultiplier: this.rateMultiplier,
        backgroundSlotPenalty: this.backgroundSlotPenalty,
      };
    }
    return {
      steppedUp: false,
      rateMultiplier: this.rateMultiplier,
      backgroundSlotPenalty: this.backgroundSlotPenalty,
    };
  }

  async setCooldown(cooldownUntilMs: number): Promise<void> {
    const nowMs = this.now();
    this.localCooldownUntilMs = Math.max(this.localCooldownUntilMs, cooldownUntilMs);
    if (cooldownUntilMs > nowMs) {
      this.cooldownSpans.push({ startedAtMs: nowMs, endedAtMs: cooldownUntilMs });
      if (this.cooldownSpans.length > MAX_IDLE_HINT_RECORDS) {
        this.cooldownSpans.splice(0, this.cooldownSpans.length - MAX_IDLE_HINT_RECORDS);
      }
    }
    if (!this.redis) return;
    const ttlMs = Math.max(1, cooldownUntilMs - nowMs);
    try {
      await this.redis.eval(
        REDIS_SET_COOLDOWN_LUA,
        1,
        `${this.prefix}:cooldown`,
        cooldownUntilMs,
        ttlMs,
      );
    } catch (error) {
      if (this.redisRequired) throw new AdmissionRedisUnavailableError();
      throw error;
    }
  }

  effectiveLimits(
    quotaState: AdmissionQuotaState = "normal",
    nowMs = this.now(),
    options?: { commitRamp?: boolean },
  ) {
    const ramp = this.recoveryRamp.currentRatio(nowMs);
    const scale = this.rateMultiplier * ramp;
    const totalRpm = Math.max(
      1,
      Math.min(this.hardRpmLimit, Math.floor(this.baseTotalRpmLimit * scale)),
    );
    const rawBgRpm =
      quotaState === "stopped"
        ? 0
        : quotaState === "degraded"
          ? this.degradedBackgroundRpmLimit
          : this.baseBackgroundRpmLimit;
    let backgroundRpm =
      rawBgRpm === 0
        ? 0
        : Math.max(1, Math.min(totalRpm, Math.floor(rawBgRpm * scale)));
    const rawBgConc =
      quotaState === "degraded"
        ? this.degradedBackgroundMaxConcurrency
        : Math.max(1, this.backgroundMaxConcurrency - this.backgroundSlotPenalty);
    const backgroundMaxConcurrency = Math.min(
      Math.max(1, this.maxConcurrency - 1),
      rawBgConc,
    );

    const activeRealtime = this.activeRealtimeCount(nowMs);
    const realtimeAnchorMs = Math.max(this.createdAtMs, this.lastRealtimeAtMs);
    const msSinceRealtimeOrStart = Math.max(0, nowMs - realtimeAnchorMs);
    const elapsedSince429Ms =
      this.lastRateLimitAtMs > 0
        ? Math.max(0, nowMs - this.lastRateLimitAtMs)
        : Number.POSITIVE_INFINITY;
    const withinFull429Window =
      this.lastRateLimitAtMs > 0 &&
      elapsedSince429Ms < this.idleSlotBorrow429CooldownMs;
    const recent429CountInFullWindow = withinFull429Window
      ? Math.max(
          1,
          this.recentRateLimitCount(nowMs, this.idleSlotBorrow429CooldownMs),
        )
      : 0;
    const escalationLevel = withinFull429Window
      ? Math.min(
          2,
          Math.max(0, recent429CountInFullWindow - 1) +
            this.probeFailureEscalations,
        )
      : 0;
    const activeShortCooldownMs = !withinFull429Window
      ? this.idleSlotBorrow429ShortCooldownMs
      : escalationLevel >= 2
        ? this.idleSlotBorrow429CooldownMs
        : escalationLevel === 1
          ? Math.min(
              this.idleSlotBorrow429CooldownMs,
              Math.round(this.idleSlotBorrow429ShortCooldownMs * 2.5),
            )
          : this.idleSlotBorrow429ShortCooldownMs;
    const shortCooldownRemainingMs = withinFull429Window
      ? Math.max(0, activeShortCooldownMs - elapsedSince429Ms)
      : 0;
    const fullCooldownRemainingMs = withinFull429Window
      ? Math.max(0, this.idleSlotBorrow429CooldownMs - elapsedSince429Ms)
      : 0;

    // R13 stepped 429 recovery stage evaluation:
    // cooldown -> rate_rebound -> borrow_short_cooldown / borrow_streak_wait -> borrow_probe -> normal.
    let recoveryStage: RateLimitRecoveryStage = "normal";
    let borrowBlockedBy429 = false;
    let probeActive = false;
    if (this.localCooldownUntilMs > nowMs) {
      recoveryStage = "cooldown";
      borrowBlockedBy429 = true;
    } else if (this.rateMultiplier < 1 || this.backgroundSlotPenalty > 0) {
      recoveryStage = "rate_rebound";
      borrowBlockedBy429 = true;
    } else if (withinFull429Window) {
      if (
        // R33: low-TPM noise 429 while capped — once the short cooldown
        // passes and a small clean streak is shown, allow the stepped
        // borrow probe instead of waiting out the full 429 window, which
        // (with periodic noise 429s) postponed the slot-3 probe forever.
        this.lastRateLimitLowTpmNoise &&
        this.concurrencyCapLearningEnabled &&
        this.learnedConcurrencyCap !== null &&
        shortCooldownRemainingMs === 0 &&
        this.post429CleanSuccessStreak >= this.idleSlotBorrow429ProbeCleanStreak
      ) {
        recoveryStage = "borrow_probe";
        borrowBlockedBy429 = false;
        probeActive = true;
      } else if (!this.stepped429RecoveryEnabled) {
        recoveryStage = "borrow_short_cooldown";
        borrowBlockedBy429 = true;
      } else if (
        shortCooldownRemainingMs === 0 &&
        this.post429CleanSuccessStreak >= this.idleSlotBorrow429FullCleanStreak
      ) {
        // Early full recovery after clean probe streak with zero 429s!
        recoveryStage = "normal";
        borrowBlockedBy429 = false;
      } else if (
        shortCooldownRemainingMs === 0 &&
        this.post429CleanSuccessStreak >= this.idleSlotBorrow429ProbeCleanStreak
      ) {
        // Safe stepped probe: allow effBg 2->3 under conservative RPM & spacing guardrails.
        recoveryStage = "borrow_probe";
        borrowBlockedBy429 = false;
        probeActive = true;
      } else {
        recoveryStage =
          shortCooldownRemainingMs > 0
            ? "borrow_short_cooldown"
            : "borrow_streak_wait";
        borrowBlockedBy429 = true;
      }
    }

    const requiredIdleWarmupMs =
      this.lastRealtimeAtMs > 0
        ? this.idleSlotBorrowIdleMs
        : this.idleSlotBorrowStartupWarmupMs;

    // R16b learned concurrency cap & clean-window single-probe evaluation
    const activeProbeStillLive =
      this.learnedCapProbeLeaseId !== null &&
      this.trackedActiveLeases.has(this.learnedCapProbeLeaseId) &&
      (this.trackedActiveLeases.get(this.learnedCapProbeLeaseId)?.expiresAtMs ?? 0) >
        nowMs;
    const capActive =
      this.concurrencyCapLearningEnabled && this.learnedConcurrencyCap !== null;
    const capRemainingMs = capActive
      ? Math.max(0, this.learnedCapUntilMs - nowMs)
      : 0;
    // R33: a low-TPM noise 429 (conc<=2, cap active) does not move the
    // probe clean-window anchor; near-line/conc3 429s still do via
    // learnedCapCleanWindowAnchorMs. Cooldown still applies.
    const cleanAnchorMs = Math.max(
      this.learnedCapCleanWindowAnchorMs,
      this.lastRateLimitLowTpmNoise ? 0 : this.lastRateLimitAtMs,
      // An expired cooldown must not anchor the window (every 429 sets
      // localCooldownUntilMs, so counting it forever re-reset the probe
      // clean clock on noise 429s too).
      // R34: an active cooldown after a low-TPM noise 429 must not anchor
      // the window either — it pushed cleanRemainingMs back to the full
      // 30m on every periodic noise 429 (production 2027-01-01 01:50 JST:
      // cap expired, clean window still resetting, probe never fired).
      this.localCooldownUntilMs > nowMs && !this.lastRateLimitLowTpmNoise
        ? this.localCooldownUntilMs
        : 0,
    );
    const cleanElapsedMs =
      capActive && cleanAnchorMs > 0 ? Math.max(0, nowMs - cleanAnchorMs) : 0;
    const cleanRemainingMs = capActive
      ? Math.max(0, this.concurrencyCapCleanProbeMs - cleanElapsedMs)
      : 0;
    // R34: once the cap hold itself has expired, a low-TPM noise 429 at
    // conc<=2 is not evidence slot 3 is unsafe. Periodic noise 429s kept
    // borrowBlockedBy429 (15m short cooldown) and the clean window
    // permanently unsatisfied, so the probe never fired at cap expiry.
    // With the local cooldown over, rate restored, and a small clean
    // streak shown, open the single probe. Near-line/conc3 429s clear
    // the noise flag and keep the full clean-window requirement.
    // Roll back with AI_TPM_RELEARN_ANY_429_ENABLED=false.
    const noiseProbeExempt =
      this.lastRateLimitLowTpmNoise &&
      this.localCooldownUntilMs <= nowMs &&
      this.rateMultiplier >= 1 &&
      this.backgroundSlotPenalty === 0 &&
      this.post429CleanSuccessStreak >= this.idleSlotBorrow429ProbeCleanStreak;
    let learnedCapProbeState: LearnedConcurrencyCapProbeState =
      !this.concurrencyCapLearningEnabled
        ? "disabled"
        : !capActive
          ? "inactive"
          : activeProbeStillLive
            ? "probing"
            : capRemainingMs > 0
              ? "capped"
              : noiseProbeExempt
                ? "probe_ready"
                : cleanRemainingMs > 0 ||
                    this.localCooldownUntilMs > nowMs ||
                    this.rateMultiplier < 1 ||
                    this.backgroundSlotPenalty > 0 ||
                    borrowBlockedBy429
                  ? "waiting_clean_window"
                  : "probe_ready";
    // While capped, waiting_clean_window, or already probing (1 probe in flight),
    // block additional slot-3 borrowing so effBg stays steady at learnedConcurrencyCap (2).
    // Only `probe_ready` opens a single slot-3 probe attempt!
    const borrowBlockedByLearnedCap =
      capActive && learnedCapProbeState !== "probe_ready";
    const learnedCapProbeSlotOpen =
      capActive && learnedCapProbeState === "probe_ready";

    const concurrencyCap: LearnedConcurrencyCapSnapshot = {
      enabled: this.concurrencyCapLearningEnabled,
      learnedConcurrencyCap: capActive ? this.learnedConcurrencyCap : null,
      capReason: capActive ? this.learnedCapReason : null,
      capUntil:
        capActive && this.learnedCapUntilMs > 0
          ? new Date(this.learnedCapUntilMs).toISOString()
          : null,
      capUntilMs: capActive && this.learnedCapUntilMs > 0 ? this.learnedCapUntilMs : null,
      capRemainingMs,
      capPersisted: this.capPersisted,
      capRestoredAt: this.capRestoredAtMs > 0 ? new Date(this.capRestoredAtMs).toISOString() : null,
      restoredCap: this.restoredCapValue,
      probeState: learnedCapProbeState,
      cleanWindowMs: this.concurrencyCapCleanProbeMs,
      cleanElapsedMs,
      cleanRemainingMs,
      holdMs: this.concurrencyCapHoldMs,
      maxHoldMs: this.concurrencyCapMaxHoldMs,
      failureEscalations: this.learnedCapFailures,
      probeLeaseId: activeProbeStillLive ? this.learnedCapProbeLeaseId : null,
      probeStartedAt:
        activeProbeStillLive && this.learnedCapProbeStartedAtMs > 0
          ? new Date(this.learnedCapProbeStartedAtMs).toISOString()
          : null,
      lastProbeAt:
        this.learnedCapLastProbeAtMs > 0
          ? new Date(this.learnedCapLastProbeAtMs).toISOString()
          : null,
      lastProbeOutcome: this.learnedCapLastProbeOutcome,
      lastRateLimitLowTpmNoise: this.lastRateLimitLowTpmNoise,
      noiseSlotPenaltySkippedCount: this.noiseSlotPenaltySkippedCount,
      noiseRateThrottleSkippedCount: this.noiseRateThrottleSkippedCount,
    };

    let borrowBlockedReason: IdleSlotBorrowBlockedReason | null = null;
    if (!this.idleSlotBorrowEnabled) {
      borrowBlockedReason = "disabled";
    } else if (quotaState !== "normal") {
      borrowBlockedReason = "quota_not_normal";
    } else if (ramp < 1) {
      borrowBlockedReason = "recovery_ramp_active";
    } else if (this.localCooldownUntilMs > nowMs) {
      borrowBlockedReason = "cooldown_active";
    } else if (this.rateMultiplier < 1 || this.backgroundSlotPenalty > 0) {
      borrowBlockedReason = "rate_backoff_active";
    } else if (borrowBlockedByLearnedCap) {
      borrowBlockedReason = "learned_concurrency_cap";
    } else if (borrowBlockedBy429 && !noiseProbeExempt) {
      borrowBlockedReason = "recent_rate_limit_429";
    } else if (backgroundMaxConcurrency < 2) {
      borrowBlockedReason = "base_concurrency_below_2";
    } else if (backgroundMaxConcurrency >= this.maxConcurrency) {
      borrowBlockedReason = "no_spare_slot";
    } else if (activeRealtime > 0) {
      borrowBlockedReason = "realtime_in_flight";
    } else if (msSinceRealtimeOrStart < requiredIdleWarmupMs) {
      borrowBlockedReason =
        this.lastRealtimeAtMs > 0
          ? "recent_realtime_activity"
          : "startup_idle_warmup";
    }

    const borrowedSlot = borrowBlockedReason === null;
    const rawTargetBgConcurrency = borrowedSlot
      ? Math.min(this.maxConcurrency, backgroundMaxConcurrency + 1)
      : backgroundMaxConcurrency;
    const commitRamp =
      options?.commitRamp ??
      (quotaState === "normal" && nowMs >= this.rampLastObservedMs);
    const rampState = this.evaluateConcurrencyRamp({
      rawTargetBg: rawTargetBgConcurrency,
      quotaState,
      cooldownActive: this.localCooldownUntilMs > nowMs,
      borrowedSlotTarget: borrowedSlot,
      inPost429Window: withinFull429Window,
      nowMs,
      commit: commitRamp,
    });
    const effectiveBgConcurrency = rampState.rampedBgConcurrency;

    // During stepped borrow_probe OR learned-cap single probe, cap background RPM
    // & enforce probeMinSpacingMs so probing slot 3 never bursts past hardRpm10 / bgRpm8.
    const probeBgRpmCap = Math.min(
      this.baseBackgroundRpmLimit,
      this.idleSlotBorrow429ProbeBgRpm,
    );
    const anySlot3ProbeActive =
      (probeActive || learnedCapProbeSlotOpen) && borrowedSlot;
    if (anySlot3ProbeActive && backgroundRpm > 0) {
      backgroundRpm = Math.max(1, Math.min(backgroundRpm, probeBgRpmCap));
    }
    const effectiveProbeMinSpacingMs = anySlot3ProbeActive
      ? this.idleSlotBorrow429ProbeMinSpacingMs
      : 0;
    const baseDispatchMinSpacingMs = this.dispatchPacingEnabled
      ? this.dispatchMinSpacingMs
      : 0;
    const inPost429Recovery = withinFull429Window && recoveryStage !== "normal";
    const effectiveDispatchMinSpacingMs = Math.max(
      baseDispatchMinSpacingMs,
      this.dispatchPacingEnabled && (inPost429Recovery || learnedCapProbeSlotOpen)
        ? this.idleSlotBorrow429ProbeMinSpacingMs
        : effectiveProbeMinSpacingMs,
    );

    const pacing: DispatchPacingState = {
      enabled: this.dispatchPacingEnabled,
      minSpacingMs: this.dispatchMinSpacingMs,
      probeMinSpacingMs: this.idleSlotBorrow429ProbeMinSpacingMs,
      effectiveMinSpacingMs: effectiveDispatchMinSpacingMs,
      lastDispatchAtMs:
        this.lastTrackedDispatchAtMs > 0 ? this.lastTrackedDispatchAtMs : null,
    };

    const rateLimitRecovery: RateLimitRecoverySnapshot = {
      enabled: this.stepped429RecoveryEnabled,
      stage: recoveryStage,
      rateMultiplier: this.rateMultiplier,
      backgroundSlotPenalty: this.backgroundSlotPenalty,
      post429CleanSuccessStreak: this.post429CleanSuccessStreak,
      probeCleanStreakTarget: this.idleSlotBorrow429ProbeCleanStreak,
      fullCleanStreakTarget: this.idleSlotBorrow429FullCleanStreak,
      recent429CountInFullWindow,
      escalationLevel,
      activeShortCooldownMs,
      fullCooldownMs: this.idleSlotBorrow429CooldownMs,
      shortCooldownRemainingMs,
      fullCooldownRemainingMs,
      probeBgRpmCap,
      probeMinSpacingMs: this.idleSlotBorrow429ProbeMinSpacingMs,
      activeMinSpacingMs: effectiveDispatchMinSpacingMs,
      probeActive: probeActive && borrowedSlot,
    };

    return {
      hardRpmLimit: this.hardRpmLimit,
      totalRpmLimit: totalRpm,
      backgroundRpmLimit: backgroundRpm,
      maxConcurrency: this.maxConcurrency,
      backgroundMaxConcurrency,
      effectiveBgConcurrency,
      borrowedSlot,
      idleSlotBorrowEnabled: this.idleSlotBorrowEnabled,
      borrowBlockedReason,
      backgroundSlotPenalty: this.backgroundSlotPenalty,
      rateMultiplier: this.rateMultiplier,
      recoveryRampRatio: ramp,
      probeMinSpacingMs: effectiveProbeMinSpacingMs,
      effectiveDispatchMinSpacingMs,
      pacing,
      rampState,
      concurrencyCap,
      rateLimitRecovery,
    };
  }

  /**
   * Computes priority rank with anti-starvation aging for waiting queue sorting.
   * Realtime always goes first; background waiting longer than 30s gains boost
   * against freshly queued high-priority requests so it never starves forever.
   */
  effectivePriorityScore(priority: AdmissionPriority, waitedMs: number): number {
    if (priority === "realtime") return 0;
    const base = priority === "high" ? 10 : 20;
    const ageBonus = Math.min(12, Math.floor(Math.max(0, waitedMs) / (this.waitingStarvationAgeMs / 6)));
    return base - ageBonus;
  }

  async tryAcquire(params: {
    priority: AdmissionPriority;
    quotaState?: AdmissionQuotaState;
    minSpacingMs?: number;
    leaseMs?: number;
    estimatedTokens?: number;
  }): Promise<AdmissionAttemptResult> {
    const quotaState = params.quotaState ?? "normal";
    const leaseId = `${params.priority}:${randomUUID()}`;
    const leaseMs = Math.max(5_000, Math.floor(params.leaseMs ?? this.leaseMs));
    const minSpacingMs = Math.max(0, Math.floor(params.minSpacingMs ?? 0));
    const callNowMs = this.now();
    const estimatedTokens =
      typeof params.estimatedTokens === "number" &&
      Number.isFinite(params.estimatedTokens) &&
      params.estimatedTokens > 0
        ? Math.ceil(
            params.estimatedTokens *
              this.effectiveTpmEstimateSafetyFactor(callNowMs),
          )
        : undefined;

    // R12: Self-heal any prior 429 backoff on clean windows directly on acquire
    // so rateMultiplier / backgroundSlotPenalty can never lock if background timers pause.
    if (this.rateMultiplier < 1 || this.backgroundSlotPenalty > 0) {
      this.maybeRecoverOnCleanWindow(callNowMs);
    }

    // Realtime arrival immediately revokes idle slot borrowing (without killing
    // in-flight background requests).
    if (params.priority === "realtime") {
      this.recordRealtimeActivity(callNowMs);
    }

    // R16b optional TPM budget gate (default OFF; realtime bypasses)
    const tpmGateActive =
      (this.tpmPacingEnabled || this.learnedTpmBudgetPerMin !== null) &&
      params.priority !== "realtime";
    const tpmBudgetFactor = tpmGateActive ? this.tpmBudgetFactorFor(callNowMs) : 1;
    const tpmWaitMs =
      tpmGateActive
        ? this.tpmPacingWaitMs(callNowMs, estimatedTokens ?? 13_500, tpmBudgetFactor)
        : 0;
    if (tpmWaitMs > 0) {
      if (tpmBudgetFactor < 1) this.tpmConc3GateCount += 1;
      this.rpmDeniedTimestamps.push(callNowMs);
      this.recordPacingDenial(tpmWaitMs, callNowMs);
      return {
        granted: false,
        reason: "pacing_spacing",
        waitMs: tpmWaitMs,
        serverNowMs: callNowMs,
      };
    }
    const tpmSmoothSpacingMs =
      tpmGateActive
        ? Math.min(
            30_000,
            Math.round(
              ((estimatedTokens ?? 13_500) /
                ((this.learnedTpmBudgetPerMin ?? this.tpmPacingBudgetPerMin) * tpmBudgetFactor)) *
                60_000,
            ),
          )
        : 0;

    if (this.redis) {
      const limits = this.effectiveLimits(quotaState, callNowMs, {
        commitRamp: true,
      });
      const effectiveMinSpacingMs =
        params.priority === "realtime"
          ? minSpacingMs
          : Math.max(
              minSpacingMs,
              limits.effectiveDispatchMinSpacingMs,
              tpmSmoothSpacingMs,
            );
      let activeBeforeAcquire = 0;
      for (const entry of this.trackedActiveLeases.values()) {
        if (entry.expiresAtMs > callNowMs) activeBeforeAcquire += 1;
      }
      try {
        const raw = (await this.redis.eval(
          REDIS_ADMIT_LUA,
          7,
          `${this.prefix}:dispatches`,
          `${this.prefix}:bg_dispatches`,
          `${this.prefix}:active`,
          `${this.prefix}:active_bg`,
          `${this.prefix}:cooldown`,
          `${this.prefix}:gen`,
          `${this.prefix}:last_dispatch`,
          params.priority,
          leaseId,
          this.windowMs,
          limits.hardRpmLimit,
          limits.totalRpmLimit,
          limits.backgroundRpmLimit,
          limits.maxConcurrency,
          limits.effectiveBgConcurrency,
          leaseMs,
          effectiveMinSpacingMs,
          quotaState,
          limits.backgroundMaxConcurrency,
        )) as [number, string | number, number, number];

        const granted = Number(raw[0]) === 1;
        const serverNowMs = Number(raw[3] ?? callNowMs);
        if (!granted) {
          const reason = String(raw[1]) as Exclude<
            Extract<AdmissionAttemptResult, { granted: false }>["reason"],
            "redis_unavailable"
          >;
          const waitMs = Math.max(1, Number(raw[2] ?? 250));
          if (
            reason === "rpm_hard_cap" ||
            reason === "rpm_total_cap" ||
            reason === "rpm_background_cap" ||
            reason === "pacing_spacing"
          ) {
            this.rpmDeniedTimestamps.push(callNowMs);
            if (reason === "pacing_spacing") {
              this.recordPacingDenial(waitMs, callNowMs);
            }
          }
          return {
            granted: false,
            reason,
            waitMs,
            serverNowMs,
          };
        }

        const generation = Number(raw[1]);
        const expiresAtMs = Number(raw[2]);
        this.recordTrackedLeaseAcquire(leaseId, params.priority, callNowMs, leaseMs);
        if (estimatedTokens !== undefined) {
          this.recordTokenUsage(estimatedTokens, callNowMs, leaseId);
        }
        // R16b: Mark single slot-3 probe lease as in-flight so no second concurrent
        // slot-3 overlap can launch until this single probe resolves.
        if (
          params.priority === "background" &&
          limits.concurrencyCap.probeState === "probe_ready" &&
          activeBeforeAcquire >= limits.backgroundMaxConcurrency
        ) {
          this.learnedCapProbeLeaseId = leaseId;
          this.learnedCapProbeStartedAtMs = callNowMs;
          this.learnedCapLastProbeAtMs = callNowMs;
          this.learnedCapLastReleasedProbe = null;
        }
        if (params.priority === "realtime") {
          this.activeRealtimeLeases.set(leaseId, callNowMs + leaseMs);
        }
        let released = false;
        const lease: GlobalAdmissionLease = {
          leaseId,
          generation,
          priority: params.priority,
          acquiredAtMs: serverNowMs,
          expiresAtMs,
          renew: async (nextLeaseMs = leaseMs) => {
            if (released || !this.redis) return false;
            try {
              const res = await this.redis.eval(
                REDIS_RENEW_LUA,
                2,
                `${this.prefix}:active`,
                `${this.prefix}:active_bg`,
                leaseId,
                nextLeaseMs,
              );
              const ok = Number(res) === 1;
              if (ok) {
                const renewNow = this.now();
                this.recordTrackedLeaseRenew(leaseId, renewNow, nextLeaseMs);
                if (params.priority === "realtime") {
                  this.activeRealtimeLeases.set(leaseId, renewNow + nextLeaseMs);
                }
              }
              return ok;
            } catch {
              return false;
            }
          },
          release: async () => {
            if (released || !this.redis) return;
            released = true;
            const releaseNow = this.now();
            this.recordTrackedLeaseRelease(leaseId, releaseNow);
            if (params.priority === "realtime") {
              this.activeRealtimeLeases.delete(leaseId);
              this.recordRealtimeActivity(releaseNow);
            }
            await this.redis
              .eval(
                REDIS_RELEASE_LUA,
                2,
                `${this.prefix}:active`,
                `${this.prefix}:active_bg`,
                leaseId,
              )
              .catch(() => undefined);
          },
        };
        return { granted: true, lease, serverNowMs };
      } catch {
        // K05 hard requirement: Redis outage MUST fail closed, never emit unaccounted egress.
        return {
          granted: false,
          reason: "redis_unavailable",
          waitMs: 5_000,
          serverNowMs: this.now(),
        };
      }
    }

    if (this.redisRequired) {
      return {
        granted: false,
        reason: "redis_unavailable",
        waitMs: 5_000,
        serverNowMs: this.now(),
      };
    }

    // Process-local atomic path (unit tests / single-process dev without Redis).
    return this.tryAcquireLocal(
      params.priority,
      quotaState,
      leaseId,
      leaseMs,
      Math.max(minSpacingMs, tpmSmoothSpacingMs),
      estimatedTokens,
    );
  }

  private tryAcquireLocal(
    priority: AdmissionPriority,
    quotaState: AdmissionQuotaState,
    leaseId: string,
    leaseMs: number,
    minSpacingMs: number,
    estimatedTokens?: number,
  ): AdmissionAttemptResult {
    const nowMs = this.now();
    const limits = this.effectiveLimits(quotaState, nowMs, {
      commitRamp: true,
    });
    const cutoff = nowMs - this.windowMs;
    while (this.localDispatches.length > 0 && this.localDispatches[0]!.at <= cutoff) {
      this.localDispatches.shift();
    }
    for (const [id, entry] of this.localActive.entries()) {
      if (entry.expiresAtMs <= nowMs) this.localActive.delete(id);
    }

    if (priority === "background" && quotaState === "stopped") {
      return { granted: false, reason: "quota_stopped", waitMs: this.windowMs, serverNowMs: nowMs };
    }
    if (this.localCooldownUntilMs > nowMs) {
      return {
        granted: false,
        reason: "cooldown",
        waitMs: Math.max(1, this.localCooldownUntilMs - nowMs),
        serverNowMs: nowMs,
      };
    }

    if (this.localActive.size >= limits.maxConcurrency) {
      const soonest = Math.min(...[...this.localActive.values()].map((e) => e.expiresAtMs));
      return {
        granted: false,
        reason: "concurrency_full",
        waitMs: Math.max(50, Math.min(5_000, soonest - nowMs)),
        serverNowMs: nowMs,
      };
    }
    if (priority === "background") {
      const activeBg = [...this.localActive.values()].filter((e) => e.priority === "background");
      const hasNonBgActive = this.localActive.size > activeBg.length;
      const effectiveBgLimit = hasNonBgActive
        ? Math.min(limits.effectiveBgConcurrency, limits.backgroundMaxConcurrency)
        : limits.effectiveBgConcurrency;
      if (activeBg.length >= effectiveBgLimit) {
        const soonest = Math.min(...activeBg.map((e) => e.expiresAtMs));
        return {
          granted: false,
          reason: "background_concurrency_full",
          waitMs: Math.max(50, Math.min(5_000, soonest - nowMs)),
          serverNowMs: nowMs,
        };
      }
    }

    if (this.localDispatches.length >= limits.hardRpmLimit) {
      this.rpmDeniedTimestamps.push(nowMs);
      const oldest = this.localDispatches[0]!;
      return {
        granted: false,
        reason: "rpm_hard_cap",
        waitMs: Math.max(1, oldest.at + this.windowMs - nowMs),
        serverNowMs: nowMs,
      };
    }
    if (priority !== "realtime" && this.localDispatches.length >= limits.totalRpmLimit) {
      this.rpmDeniedTimestamps.push(nowMs);
      const oldest = this.localDispatches[0]!;
      return {
        granted: false,
        reason: "rpm_total_cap",
        waitMs: Math.max(1, oldest.at + this.windowMs - nowMs),
        serverNowMs: nowMs,
      };
    }
    if (priority === "background") {
      const bgDispatches = this.localDispatches.filter((d) => d.priority === "background");
      if (bgDispatches.length >= limits.backgroundRpmLimit) {
        this.rpmDeniedTimestamps.push(nowMs);
        const oldestBg = bgDispatches[0]!;
        return {
          granted: false,
          reason: "rpm_background_cap",
          waitMs: Math.max(1, oldestBg.at + this.windowMs - nowMs),
          serverNowMs: nowMs,
        };
      }
    }
    const effectiveMinSpacingMs =
      priority === "realtime"
        ? minSpacingMs
        : Math.max(minSpacingMs, limits.effectiveDispatchMinSpacingMs);
    if (
      effectiveMinSpacingMs > 0 &&
      priority !== "realtime" &&
      this.localLastDispatchMs > 0 &&
      nowMs - this.localLastDispatchMs < effectiveMinSpacingMs
    ) {
      const waitMs = effectiveMinSpacingMs - (nowMs - this.localLastDispatchMs);
      this.rpmDeniedTimestamps.push(nowMs);
      this.recordPacingDenial(waitMs, nowMs);
      return {
        granted: false,
        reason: "pacing_spacing",
        waitMs,
        serverNowMs: nowMs,
      };
    }

    const activeBeforeAcquire = this.localActive.size;
    this.localGeneration += 1;
    const generation = this.localGeneration;
    const expiresAtMs = nowMs + leaseMs;
    this.localDispatches.push({ at: nowMs, priority, leaseId });
    this.localActive.set(leaseId, { priority, expiresAtMs });
    this.recordTrackedLeaseAcquire(leaseId, priority, nowMs, leaseMs);
    if (estimatedTokens !== undefined) {
      this.recordTokenUsage(estimatedTokens, nowMs, leaseId);
    }
    if (
      priority === "background" &&
      limits.concurrencyCap.probeState === "probe_ready" &&
      activeBeforeAcquire >= limits.backgroundMaxConcurrency
    ) {
      this.learnedCapProbeLeaseId = leaseId;
      this.learnedCapProbeStartedAtMs = nowMs;
      this.learnedCapLastProbeAtMs = nowMs;
      this.learnedCapLastReleasedProbe = null;
    }
    if (priority === "realtime") {
      this.activeRealtimeLeases.set(leaseId, expiresAtMs);
    }
    this.localLastDispatchMs = nowMs;

    let released = false;
    const lease: GlobalAdmissionLease = {
      leaseId,
      generation,
      priority,
      acquiredAtMs: nowMs,
      expiresAtMs,
      renew: async (nextLeaseMs = leaseMs) => {
        if (released) return false;
        const entry = this.localActive.get(leaseId);
        if (!entry) return false;
        const renewNow = this.now();
        const nextExp = renewNow + nextLeaseMs;
        entry.expiresAtMs = nextExp;
        this.recordTrackedLeaseRenew(leaseId, renewNow, nextLeaseMs);
        if (priority === "realtime") {
          this.activeRealtimeLeases.set(leaseId, nextExp);
        }
        return true;
      },
      release: async () => {
        if (released) return;
        released = true;
        this.localActive.delete(leaseId);
        const releaseNow = this.now();
        this.recordTrackedLeaseRelease(leaseId, releaseNow);
        if (priority === "realtime") {
          this.activeRealtimeLeases.delete(leaseId);
          this.recordRealtimeActivity(releaseNow);
        }
      },
    };
    return { granted: true, lease, serverNowMs: nowMs };
  }

  localDiagnostics(
    nowMs = this.now(),
    quotaState: AdmissionQuotaState = "normal",
  ) {
    this.pruneTrackedTelemetry(nowMs);
    const cutoff = nowMs - this.windowMs;
    const recent = this.trackedDispatches.filter((d) => d.at > cutoff);
    const active = [...this.trackedActiveLeases.values()].filter(
      (e) => e.expiresAtMs > nowMs,
    );
    const slotUtilization15m = this.slotUtilizationSnapshot(nowMs, quotaState);
    const burstMetrics15m = this.burstMetricsSnapshot(nowMs);
    const tpmPacing = this.tpmPacingSnapshot(nowMs);
    const limits = this.effectiveLimits(quotaState, nowMs);
    return {
      mode: this.redis ? "redis" : this.redisRequired ? "redis_required_missing" : "local",
      recentWindowCount: recent.length,
      recentBackgroundCount: recent.filter((d) => d.priority === "background").length,
      activeCount: active.length,
      activeBackgroundCount: active.filter((e) => e.priority === "background").length,
      activeRealtimeCount: this.activeRealtimeCount(nowMs),
      lastRealtimeAtMs: this.lastRealtimeAtMs > 0 ? this.lastRealtimeAtMs : null,
      lastRateLimitAtMs: this.lastRateLimitAtMs > 0 ? this.lastRateLimitAtMs : null,
      cooldownActive: this.localCooldownUntilMs > nowMs,
      cooldownRemainingMs: Math.max(0, this.localCooldownUntilMs - nowMs),
      cleanSuccessStreak: this.cleanSuccessStreak,
      post429CleanSuccessStreak: this.post429CleanSuccessStreak,
      limits,
      pacing: limits.pacing,
      rampState: limits.rampState,
      concurrencyCap: limits.concurrencyCap,
      tpmPacing,
      rateLimitRecovery: limits.rateLimitRecovery,
      slotUtilization15m,
      burstMetrics15m,
    };
  }
}
