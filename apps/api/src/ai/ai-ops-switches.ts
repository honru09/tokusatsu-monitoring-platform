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
  MEGASEEK_IDLE_SLOT_BORROW_429_COOLDOWN_MS,
  MEGASEEK_IDLE_SLOT_BORROW_IDLE_MS,
  MEGASEEK_MAX_CONCURRENCY,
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
  idleSlotBorrow429CooldownMs: number;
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
  const idleSlotBorrow429CooldownMs = parseBoundedInt(
    env,
    "AI_IDLE_SLOT_BORROW_429_COOLDOWN_MS",
    MEGASEEK_IDLE_SLOT_BORROW_429_COOLDOWN_MS,
    60_000,
    3_600_000,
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
    idleSlotBorrow429CooldownMs,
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
