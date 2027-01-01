// Independent operational kill switches and adoption controls (K01 / K05 / K06 / K07).
//
// Each switch controls a distinct blast radius:
// - egressDisabled:     stops ALL outbound calls to external AI providers
// - backgroundDisabled: stops ALL scheduled/background AI (filler, batch translation, auto-classification)
// - adoptDisabled:      keeps AI in shadow/candidate-only mode without mutating derived Item fields
// - sprintDisabled:     stops idle borrowing & >80% sprint acceleration (default: true = sprint OFF)
// - publishDisabled:    stops any external publishing / guide push (default: true = publish OFF)

import {
  MEGASEEK_BACKGROUND_MAX_CONCURRENCY,
  MEGASEEK_CONCURRENCY_CAP_CLEAN_PROBE_MS,
  MEGASEEK_CONCURRENCY_CAP_HOLD_MS,
  MEGASEEK_CONCURRENCY_CAP_MAX_HOLD_MS,
  MEGASEEK_CONCURRENCY_RAMP_STAGGER_MS,
  MEGASEEK_DISPATCH_MIN_SPACING_MS,
  MEGASEEK_IDLE_SLOT_BORROW_429_COOLDOWN_MS,
  MEGASEEK_IDLE_SLOT_BORROW_429_FULL_CLEAN_STREAK,
  MEGASEEK_IDLE_SLOT_BORROW_429_PROBE_BG_RPM,
  MEGASEEK_IDLE_SLOT_BORROW_429_PROBE_CLEAN_STREAK,
  MEGASEEK_IDLE_SLOT_BORROW_429_PROBE_MIN_SPACING_MS,
  MEGASEEK_IDLE_SLOT_BORROW_429_SHORT_COOLDOWN_MS,
  MEGASEEK_IDLE_SLOT_BORROW_IDLE_MS,
  MEGASEEK_IDLE_SLOT_BORROW_STARTUP_WARMUP_MS,
  MEGASEEK_MAX_CONCURRENCY,
  MEGASEEK_TPM_PACING_BUDGET_PER_MIN,
  megaseekBackgroundRpmLimit,
} from "./ai-config.js";

export const AI_ADOPTABLE_FIELDS = [
  "titleZh",
  "descriptionZh",
  "conditionZh",
  "shippingZh",
  "categoryIp",
  "categoryToyType",
  "manufacturer",
  "conditionGrade",
  "quantityEst",
  "normalizedTitle",
  "detailsZh",
] as const;

export type AiAdoptableField = (typeof AI_ADOPTABLE_FIELDS)[number];

export type AiFieldAdoptionMap = Record<AiAdoptableField, boolean>;

export type AiOpsSwitches = {
  egressDisabled: boolean;
  backgroundDisabled: boolean;
  adoptDisabled: boolean;
  sprintDisabled: boolean;
  publishDisabled: boolean;
  backgroundMaxConcurrency: number;
  backgroundRpmLimit: number;
  idleSlotBorrowEnabled: boolean;
  idleSlotBorrowIdleMs: number;
  idleSlotBorrowStartupWarmupMs: number;
  idleSlotBorrow429CooldownMs: number;
  stepped429RecoveryEnabled: boolean;
  idleSlotBorrow429ShortCooldownMs: number;
  idleSlotBorrow429ProbeCleanStreak: number;
  idleSlotBorrow429FullCleanStreak: number;
  idleSlotBorrow429ProbeBgRpm: number;
  idleSlotBorrow429ProbeMinSpacingMs: number;
  dispatchPacingEnabled: boolean;
  dispatchMinSpacingMs: number;
  concurrencyRampEnabled: boolean;
  concurrencyRampStaggerMs: number;
  concurrencyCapLearningEnabled: boolean;
  concurrencyCapHoldMs: number;
  concurrencyCapMaxHoldMs: number;
  concurrencyCapCleanProbeMs: number;
  tpmPacingEnabled: boolean;
  tpmPacingBudgetPerMin: number;
  tpmBudgetProbeUpEnabled: boolean;
  tpmEstimateSafetyFactor: number;
  // R29 partial snapback credit after a long-clean 429
  tpmSafetySnapbackCreditMs: number;
  tpmConc3BudgetFactor: number;
  // R48 clean-window step-up of the conc3 factor (rollback =false)
  tpmConc3FactorStepUpEnabled: boolean;
  // R49 step-up cap delta over base (default 0.05 -> 0.90)
  tpmConc3FactorStepUpCapDelta: number;
  tpmRelearnAny429Enabled: boolean;
  tpmLineHoldMs: number;
  // R40 learned-budget floor (rollback AI_TPM_LEARNED_BUDGET_FLOOR_PER_MIN=45000)
  tpmLearnedBudgetFloorPerMin: number;
  deadlineBudgetSplitEnabled: boolean;
  globalAdmissionRedisRequired: boolean;
  fieldAdoption: AiFieldAdoptionMap;
};

function parseBoolEnv(
  env: Record<string, string | undefined>,
  name: string,
  defaultValue: boolean,
): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === "true" || raw === "1" || raw === "on") return true;
  if (raw === "false" || raw === "0" || raw === "off") return false;
  return defaultValue;
}

function parseBoundedInt(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number(env[name]);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

function fieldEnvName(field: AiAdoptableField): string {
  const snake = field
    .replace(/([A-Z])/g, "_$1")
    .toUpperCase();
  return `AI_ADOPT_FIELD_${snake}`;
}

export function resolveFieldAdoptionSwitches(
  env: Record<string, string | undefined> = process.env,
): AiFieldAdoptionMap {
  const adoptDisabled = parseBoolEnv(env, "AI_ADOPT_DISABLED", false);
  const disabledCsv = new Set(
    (env.AI_ADOPT_DISABLED_FIELDS ?? "")
      .split(/[,|]/)
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
  const enabledCsvRaw = env.AI_ADOPT_ENABLED_FIELDS?.trim();
  const enabledCsv = enabledCsvRaw
    ? new Set(
        enabledCsvRaw
          .split(/[,|]/)
          .map((entry) => entry.trim())
          .filter(Boolean),
      )
    : undefined;

  const map = {} as AiFieldAdoptionMap;
  for (const field of AI_ADOPTABLE_FIELDS) {
    if (adoptDisabled) {
      map[field] = false;
      continue;
    }
    if (disabledCsv.has(field)) {
      map[field] = false;
      continue;
    }
    if (enabledCsv && !enabledCsv.has(field)) {
      map[field] = false;
      continue;
    }
    map[field] = parseBoolEnv(env, fieldEnvName(field), true);
  }
  return map;
}

export function readAiOpsSwitches(
  env: Record<string, string | undefined> = process.env,
): AiOpsSwitches {
  const egressDisabled = parseBoolEnv(env, "AI_EGRESS_DISABLED", false);
  const backgroundDisabled = parseBoolEnv(env, "AI_BACKGROUND_DISABLED", false);
  const adoptDisabled = parseBoolEnv(env, "AI_ADOPT_DISABLED", false);
  // Per K07 / plan: sprint & external publishing default to disabled unless explicitly opened.
  const sprintDisabled = parseBoolEnv(env, "AI_SPRINT_DISABLED", true);
  const publishDisabled = parseBoolEnv(env, "AI_PUBLISH_DISABLED", true);
  // Unified background concurrency default (2 of 3 MegaSeek slots, always reserving
  // >= 1 slot for realtime via maxConcurrency - 1 ceiling). Operator may roll back to 1
  // via BACKGROUND_AI_MAX_CONCURRENCY=1.
  const backgroundMaxConcurrencyCeiling = Math.max(
    1,
    MEGASEEK_MAX_CONCURRENCY - 1,
  );
  const backgroundMaxConcurrency = parseBoundedInt(
    env,
    "BACKGROUND_AI_MAX_CONCURRENCY",
    Math.min(MEGASEEK_BACKGROUND_MAX_CONCURRENCY, backgroundMaxConcurrencyCeiling),
    1,
    backgroundMaxConcurrencyCeiling,
  );
  const backgroundRpmLimit = megaseekBackgroundRpmLimit(env);
  // R9 idle slot borrowing: defaults ON so background may borrow slot 3 only when
  // no realtime is in-flight, >=60s without realtime activity, no rate-limit 429 in
  // the last 15m, and quotaState === "normal". Roll back via AI_IDLE_SLOT_BORROW_ENABLED=false.
  const idleSlotBorrowEnabled = parseBoolEnv(
    env,
    "AI_IDLE_SLOT_BORROW_ENABLED",
    true,
  );
  const idleSlotBorrowIdleMs = parseBoundedInt(
    env,
    "AI_IDLE_SLOT_BORROW_IDLE_MS",
    MEGASEEK_IDLE_SLOT_BORROW_IDLE_MS,
    5_000,
    600_000,
  );
  // R15 fast cold-boot warmup: when zero realtime traffic has been seen since
  // process start, allow slot 3 borrowing after 10s (rollback to 60000 via
  // AI_IDLE_SLOT_BORROW_STARTUP_WARMUP_MS=60000). Real realtime traffic always
  // enforces the full idleSlotBorrowIdleMs (60s) protection window.
  const idleSlotBorrowStartupWarmupMs = parseBoundedInt(
    env,
    "AI_IDLE_SLOT_BORROW_STARTUP_WARMUP_MS",
    Math.min(MEGASEEK_IDLE_SLOT_BORROW_STARTUP_WARMUP_MS, idleSlotBorrowIdleMs),
    0,
    idleSlotBorrowIdleMs,
  );
  const idleSlotBorrow429CooldownMs = parseBoundedInt(
    env,
    "AI_IDLE_SLOT_BORROW_429_COOLDOWN_MS",
    MEGASEEK_IDLE_SLOT_BORROW_429_COOLDOWN_MS,
    60_000,
    3_600_000,
  );
  // R13 stepped 429 borrow recovery: short cooldown + clean-streak probe 2->3
  // under conservative RPM/spacing guardrails instead of a full 15m lock.
  // Roll back via AI_429_STEPPED_RECOVERY_ENABLED=false.
  const stepped429RecoveryEnabled = parseBoolEnv(
    env,
    "AI_429_STEPPED_RECOVERY_ENABLED",
    true,
  );
  const idleSlotBorrow429ShortCooldownMs = parseBoundedInt(
    env,
    "AI_IDLE_SLOT_BORROW_429_SHORT_COOLDOWN_MS",
    MEGASEEK_IDLE_SLOT_BORROW_429_SHORT_COOLDOWN_MS,
    15_000,
    idleSlotBorrow429CooldownMs,
  );
  const idleSlotBorrow429ProbeCleanStreak = parseBoundedInt(
    env,
    "AI_IDLE_SLOT_BORROW_429_PROBE_CLEAN_STREAK",
    MEGASEEK_IDLE_SLOT_BORROW_429_PROBE_CLEAN_STREAK,
    1,
    20,
  );
  const idleSlotBorrow429FullCleanStreak = Math.max(
    idleSlotBorrow429ProbeCleanStreak + 1,
    parseBoundedInt(
      env,
      "AI_IDLE_SLOT_BORROW_429_FULL_CLEAN_STREAK",
      MEGASEEK_IDLE_SLOT_BORROW_429_FULL_CLEAN_STREAK,
      2,
      40,
    ),
  );
  const idleSlotBorrow429ProbeBgRpm = parseBoundedInt(
    env,
    "AI_IDLE_SLOT_BORROW_429_PROBE_BG_RPM",
    MEGASEEK_IDLE_SLOT_BORROW_429_PROBE_BG_RPM,
    1,
    backgroundRpmLimit,
  );
  const idleSlotBorrow429ProbeMinSpacingMs = parseBoundedInt(
    env,
    "AI_IDLE_SLOT_BORROW_429_PROBE_MIN_SPACING_MS",
    MEGASEEK_IDLE_SLOT_BORROW_429_PROBE_MIN_SPACING_MS,
    0,
    30_000,
  );
  // R16 global dispatch pacing & concurrency ramp stagger: smooths upstream
  // launch intervals and staggers effBg slot increases to prevent same-second
  // burst 429s without lowering hardRpm10/bgRpm8 ceilings.
  // Roll back via AI_DISPATCH_PACING_ENABLED=false / AI_CONCURRENCY_RAMP_ENABLED=false.
  const dispatchPacingEnabled = parseBoolEnv(
    env,
    "AI_DISPATCH_PACING_ENABLED",
    true,
  );
  const dispatchMinSpacingMs = parseBoundedInt(
    env,
    "AI_DISPATCH_MIN_SPACING_MS",
    MEGASEEK_DISPATCH_MIN_SPACING_MS,
    0,
    30_000,
  );
  const concurrencyRampEnabled = parseBoolEnv(
    env,
    "AI_CONCURRENCY_RAMP_ENABLED",
    true,
  );
  const concurrencyRampStaggerMs = parseBoundedInt(
    env,
    "AI_CONCURRENCY_RAMP_STAGGER_MS",
    MEGASEEK_CONCURRENCY_RAMP_STAGGER_MS,
    0,
    60_000,
  );
  // R16b learned concurrency cap & clean-window single-probe recovery:
  // when 429 hits at peakConcurrency=3, caps background concurrency at 2 for
  // a long hold window (default 90m) and only runs a single slot-3 probe after
  // >=30m clean zero-429 window. Roll back via AI_CONCURRENCY_CAP_LEARNING_ENABLED=false.
  const concurrencyCapLearningEnabled = parseBoolEnv(
    env,
    "AI_CONCURRENCY_CAP_LEARNING_ENABLED",
    true,
  );
  const concurrencyCapHoldMs = parseBoundedInt(
    env,
    "AI_CONCURRENCY_CAP_HOLD_MS",
    MEGASEEK_CONCURRENCY_CAP_HOLD_MS,
    5 * 60_000,
    6 * 60 * 60_000,
  );
  const concurrencyCapMaxHoldMs = Math.max(
    concurrencyCapHoldMs,
    parseBoundedInt(
      env,
      "AI_CONCURRENCY_CAP_MAX_HOLD_MS",
      MEGASEEK_CONCURRENCY_CAP_MAX_HOLD_MS,
      concurrencyCapHoldMs,
      12 * 60 * 60_000,
    ),
  );
  const concurrencyCapCleanProbeMs = parseBoundedInt(
    env,
    "AI_CONCURRENCY_CAP_CLEAN_PROBE_MS",
    MEGASEEK_CONCURRENCY_CAP_CLEAN_PROBE_MS,
    60_000,
    2 * 60 * 60_000,
  );
  // R16b optional token-budget (TPM) pacing: default OFF; enable if production
  // evidence confirms upstream TPM ceiling even at concurrency=2.
  const tpmPacingEnabled = parseBoolEnv(env, "AI_TPM_PACING_ENABLED", false);
  const tpmPacingBudgetPerMin = parseBoundedInt(
    env,
    "AI_TPM_PACING_BUDGET_PER_MIN",
    MEGASEEK_TPM_PACING_BUDGET_PER_MIN,
    10_000,
    200_000,
  );
  // R13 deadline budget split: separates queue wait budget from execution budget
  // and refreshes execution deadline on upstream dispatch. Roll back via
  // AI_DEADLINE_BUDGET_SPLIT_ENABLED=false.
  // R21 learned TPM budget probe-up: clean windows slowly raise the learned
  // budget toward the env ceiling; roll back via AI_TPM_BUDGET_PROBE_UP_ENABLED=false.
  const tpmBudgetProbeUpEnabled = parseBoolEnv(
    env,
    "AI_TPM_BUDGET_PROBE_UP_ENABLED",
    true,
  );
  // R23: dispatch estimates undercount settled tokens (peakTPM exceeded the
  // learned budget in production), so the TPM gate reserves estimate*factor.
  // Roll back via AI_TPM_ESTIMATE_SAFETY_FACTOR=1.
  const tpmEstimateSafetyFactor = (() => {
    const raw = Number(env["AI_TPM_ESTIMATE_SAFETY_FACTOR"]);
    return Number.isFinite(raw) && raw >= 1 && raw <= 2 ? raw : 1.3;
  })();
  // R29: a 429 after >=2h clean (production 2026-12-31: 7.8h clean, peakTPM
  // 70k < budget 85k) snapped the safety factor 1.15 -> 1.3 and util fell to
  // ~0.64 during cap-2 recovery. Grant decay credit so it snaps to 1.2 only.
  // Roll back via AI_TPM_SAFETY_SNAPBACK_CREDIT_MIN=0.
  const tpmSafetySnapbackCreditMs = (() => {
    const raw = Number(env["AI_TPM_SAFETY_SNAPBACK_CREDIT_MIN"]);
    return Number.isFinite(raw) && raw >= 0 && raw <= 240
      ? Math.floor(raw * 60_000)
      : 60 * 60_000;
  })();
  // R24: 429-cycle breakers. Roll back with AI_TPM_CONC3_BUDGET_FACTOR=1 and
  // AI_TPM_RELEARN_ANY_429_ENABLED=false.
  const tpmConc3BudgetFactor = (() => {
    const raw = Number(env["AI_TPM_CONC3_BUDGET_FACTOR"]);
    return Number.isFinite(raw) && raw >= 0.5 && raw <= 1 ? raw : 0.85;
  })();
  // R48: conc3 steady state at budget ceiling 85k still eats pacing denials
  // (76/15m, avg wait ~8s, util 0.76) because the 0.85 factor caps the gate
  // at 72.25k reserved TPM while settled peak TPM 82k ran 429-free for 6h+.
  // Step the factor up with clean time (see admission); roll back via
  // AI_TPM_CONC3_FACTOR_STEP_UP_ENABLED=false.
  const tpmConc3FactorStepUpEnabled = parseBoolEnv(
    env,
    "AI_TPM_CONC3_FACTOR_STEP_UP_ENABLED",
    true,
  );
  // R49: conc3@0.92 tolerated ~69m then 429 (peakTPM 86,175 > 85k budget)
  // and the cap-2 hold cost more than the +0.02 gate bought. R51:
  // conc3@0.90 tolerated ~102m then 429 (peakTPM 83,156); the full
  // 0.90 segment averaged ~78.1M/day plus a cap-2 hold at ~60.5M/day,
  // worse than 0.85's 429-free 79.91M/day long window (R47). Cap the
  // step-up at base+0.025 (0.875) by default; restore 0.90 via
  // AI_TPM_CONC3_FACTOR_STEP_UP_CAP_DELTA=0.05.
  const tpmConc3FactorStepUpCapDelta = (() => {
    const raw = Number(env["AI_TPM_CONC3_FACTOR_STEP_UP_CAP_DELTA"]);
    return Number.isFinite(raw) && raw >= 0 && raw <= 0.15 ? raw : 0.025;
  })();
  const tpmRelearnAny429Enabled = parseBoolEnv(
    env,
    "AI_TPM_RELEARN_ANY_429_ENABLED",
    true,
  );
  const tpmLineHoldMs = (() => {
    const raw = Number(env["AI_TPM_LINE_HOLD_MIN"]);
    return Number.isFinite(raw) && raw >= 0 && raw <= 1440 ? Math.floor(raw * 60_000) : 180 * 60_000;
  })();
  // R40: provider degraded below the old 45k learned floor (2027-01-01
  // line 40,369, budget pinned at floor 45,000 above the line, repeat 429s).
  // Floor 30k lets the budget learn under the line; probe-up recovers it.
  const tpmLearnedBudgetFloorPerMin = parseBoundedInt(
    env,
    "AI_TPM_LEARNED_BUDGET_FLOOR_PER_MIN",
    30_000,
    10_000,
    85_000,
  );
  const deadlineBudgetSplitEnabled = parseBoolEnv(
    env,
    "AI_DEADLINE_BUDGET_SPLIT_ENABLED",
    true,
  );
  const globalAdmissionRedisRequired = parseBoolEnv(
    env,
    "AI_GLOBAL_ADMISSION_REDIS_REQUIRED",
    false,
  );
  return {
    egressDisabled,
    backgroundDisabled,
    adoptDisabled,
    sprintDisabled,
    publishDisabled,
    backgroundMaxConcurrency,
    backgroundRpmLimit,
    idleSlotBorrowEnabled,
    idleSlotBorrowIdleMs,
    idleSlotBorrowStartupWarmupMs,
    idleSlotBorrow429CooldownMs,
    stepped429RecoveryEnabled,
    idleSlotBorrow429ShortCooldownMs,
    idleSlotBorrow429ProbeCleanStreak,
    idleSlotBorrow429FullCleanStreak,
    idleSlotBorrow429ProbeBgRpm,
    idleSlotBorrow429ProbeMinSpacingMs,
    dispatchPacingEnabled,
    dispatchMinSpacingMs,
    concurrencyRampEnabled,
    concurrencyRampStaggerMs,
    concurrencyCapLearningEnabled,
    concurrencyCapHoldMs,
    concurrencyCapMaxHoldMs,
    concurrencyCapCleanProbeMs,
    tpmPacingEnabled,
    tpmPacingBudgetPerMin,
    tpmBudgetProbeUpEnabled,
    tpmEstimateSafetyFactor,
    tpmSafetySnapbackCreditMs,
    tpmConc3BudgetFactor,
    tpmConc3FactorStepUpEnabled,
    tpmConc3FactorStepUpCapDelta,
    tpmRelearnAny429Enabled,
    tpmLineHoldMs,
    tpmLearnedBudgetFloorPerMin,
    deadlineBudgetSplitEnabled,
    globalAdmissionRedisRequired,
    fieldAdoption: resolveFieldAdoptionSwitches(env),
  };
}

export function isFieldAdoptionAllowed(
  field: AiAdoptableField,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return resolveFieldAdoptionSwitches(env)[field];
}
