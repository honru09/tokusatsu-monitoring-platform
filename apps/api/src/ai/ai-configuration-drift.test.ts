import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AI_PROVIDER_IDS,
  AI_TASKS,
  DEFAULT_AI_PROVIDER,
  MEGASEEK_MODEL,
  PROVIDER_MODEL_ALLOWLIST,
  ZHIPU_MODEL,
} from "./ai-model-catalog.js";
import { AI_ROUTE_REVISION, providerRoutesForDisplay } from "./ai-router.js";

function repositoryFile(path: string) {
  return readFileSync(new URL(`../../../../${path}`, import.meta.url), "utf8");
}

function unquote(value: string) {
  const trimmed = value.trim();
  const first = trimmed[0];
  return (first === '"' || first === "'") && trimmed.at(-1) === first
    ? trimmed.slice(1, -1)
    : trimmed;
}

function dotenvAssignments(source: string) {
  const assignments = new Map<string, string>();
  for (const line of source.split(/\r?\n/)) {
    const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
    if (match?.[1] != null && match[2] != null)
      assignments.set(match[1], unquote(match[2]));
  }
  return assignments;
}

const envExample = dotenvAssignments(repositoryFile(".env.example"));
const renderYaml = repositoryFile("render.yaml");

const routingEnvironmentNames = [
  "AI_PROVIDER_ORDER",
  ...AI_TASKS.map((task) => `AI_PROVIDER_ORDER_${task.toUpperCase()}`),
  ...AI_TASKS.map((task) => `AI_ROUTE_MEGASEEK_${task.toUpperCase()}`),
  ...AI_TASKS.map((task) => `AI_ROUTE_ZHIPU_${task.toUpperCase()}`),
  "AI_ALLOW_PAID_MODELS",
  "AI_PAID_PROVIDER_ALLOWLIST",
  "AI_EXTENDED_SCOPES_ENABLED",
];

function withoutConfiguredRouting<T>(run: () => T) {
  const previous = new Map(
    routingEnvironmentNames.map((name) => [name, process.env[name]]),
  );
  try {
    for (const name of routingEnvironmentNames) delete process.env[name];
    return run();
  } finally {
    for (const [name, value] of previous) {
      if (value == null) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe("AI configuration drift", () => {
  it("uses MegaSeek primary route revision and keeps every router route in the model catalog", () => {
    expect(AI_ROUTE_REVISION).toBe("megaseek-primary-20261223-v1");
    expect(DEFAULT_AI_PROVIDER).toBe("megaseek");
    expect(AI_PROVIDER_IDS).toEqual(["megaseek", "zhipu"]);
    const routes = withoutConfiguredRouting(() => providerRoutesForDisplay());

    for (const provider of AI_PROVIDER_IDS) {
      const allowlist = PROVIDER_MODEL_ALLOWLIST[provider];
      expect(allowlist.size).toBeGreaterThan(0);
      for (const task of AI_TASKS) {
        const configured = routes[provider][task];
        expect(configured.filter((model) => !allowlist.has(model))).toEqual([]);
      }
    }

    for (const task of AI_TASKS) {
      if (task === "image_analysis") {
        expect(routes.megaseek[task]).toEqual([]);
      } else {
        expect(routes.megaseek[task]).toEqual([MEGASEEK_MODEL]);
      }
      expect(routes.zhipu[task]).toEqual([ZHIPU_MODEL]);
    }
  });

  it(".env.example matches MegaSeek primary + Zhipu fallback free-only configuration", () => {
    expect(envExample.get("AI_PROVIDER_ORDER")).toBe("megaseek,zhipu");
    expect(envExample.get("AI_EXTENDED_SCOPES_ENABLED")).toBe("true");
    expect(envExample.get("AI_COST_POLICY")).toBe("free_only");
    expect(envExample.get("AI_PUBLIC_COST_POLICY")).toBe("free_only");
    expect(envExample.get("AI_ALLOW_PAID_MODELS")).toBe("false");
    expect(envExample.get("AI_PUBLIC_ALLOW_PAID_MODELS")).toBe("false");
    expect(envExample.get("MEGASEEK_API_URL")).toBe(
      "https://api.megaseek.dev/v1",
    );
    expect(envExample.get("MEGASEEK_PRIVATE_DATA_AUTHORIZED")).toBe("false");
    expect(envExample.get("MEGASEEK_DAILY_TOKEN_LIMIT")).toBe("100000000");
    expect(envExample.get("ZHIPU_API_URL")).toBe(
      "https://open.bigmodel.cn/api/paas/v4",
    );
    expect(envExample.get("TITLE_TRANSLATION_BATCH_SIZE")).toBe("60");
    expect(envExample.get("DETAIL_TRANSLATION_BATCH_SIZE")).toBe("8");
    expect(envExample.get("AI_BACKGROUND_MODEL_TIMEOUT_MS")).toBe("120000");
    expect(envExample.get("AI_BACKGROUND_MODEL_TIMEOUT_CEILING_MS")).toBe("180000");
    expect(envExample.get("AI_UNCERTAIN_SETTLE_AFTER_MS")).toBe("600000");
    expect(envExample.get("AI_UNCERTAIN_TIMEOUT_SETTLE_RATIO")).toBe("0.35");
    expect(envExample.get("AI_FILLER_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_BACKFILL_BATCH_SIZE")).toBe("14");
    expect(envExample.get("AI_FILLER_DEEP_ANALYSIS_BATCH_SIZE")).toBe("16");
    expect(envExample.get("AI_FILLER_DUPLICATE_GROUP_BATCH_SIZE")).toBe("12");
    expect(envExample.get("AI_FILLER_ROTATION_WEIGHTS")).toBe(
      "backfill:3,deep_analysis:3,duplicate_detection:2,market_content:1",
    );
    expect(envExample.get("AI_FILLER_ADAPTIVE_HEALTHY_FLOOR")).toBe("10");
    expect(envExample.get("AI_FILLER_ADAPTIVE_DEGRADED_FLOOR")).toBe("4");
    expect(envExample.get("AI_FILLER_MARKET_SEGMENTS_PER_CYCLE")).toBe("2");
    expect(envExample.get("AI_FILLER_BATCH_CHAR_BUDGET")).toBe("120000");
    expect(envExample.get("AI_FILLER_MAX_BATCHES_PER_CYCLE")).toBe("6");
    expect(envExample.get("AI_FILLER_BATCH_CONCURRENCY")).toBe("3");
    expect(envExample.get("AI_FILLER_CYCLE_TIME_BUDGET_MS")).toBe("180000");
    expect(envExample.get("AI_FILLER_FAILURE_COOLDOWN_MS")).toBe("21600000");
    expect(envExample.get("AI_FILLER_MARKET_RETRY_COOLDOWN_MS")).toBe("900000");
    expect(envExample.get("AI_FILLER_INTERVAL_MS")).toBe("6000");
    expect(envExample.get("AI_FILLER_TRANSPORT_RETRY_BASE_MS")).toBe("5000");
    expect(envExample.get("AI_FILLER_TRANSPORT_RETRY_MAX_MS")).toBe("60000");
    expect(envExample.get("AI_FILLER_STARTUP_IMMEDIATE_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_RPM")).toBe("9");
    expect(envExample.get("AI_FILLER_CONCURRENCY")).toBe("3");
    expect(envExample.get("AI_FILLER_PREFETCH_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_PREFETCH_TTL_MS")).toBe("180000");
    expect(envExample.get("AI_FILLER_PREFETCH_QUEUE_DEPTH")).toBe("3");
    expect(envExample.get("AI_FILLER_PREFETCH_ADVANCE_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_PIPELINE_MULTI_KIND")).toBe("true");
    expect(envExample.get("AI_FILLER_SIZE_BUCKETING_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_OUTPUT_BUDGET_SIZING_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_OUTPUT_TOKEN_BUDGET")).toBe("16384");
    expect(envExample.get("AI_FILLER_SHORT_BATCH_MAX")).toBe("14");
    expect(envExample.get("AI_FILLER_MEDIUM_BATCH_MAX")).toBe("12");
    expect(envExample.get("AI_FILLER_LONG_BATCH_MAX")).toBe("8");
    expect(envExample.get("AI_FILLER_DEEP_SHORT_BATCH_MAX")).toBe("16");
    expect(envExample.get("AI_FILLER_DEEP_MEDIUM_BATCH_MAX")).toBe("12");
    expect(envExample.get("AI_FILLER_DEEP_LONG_BATCH_MAX")).toBe("8");
    expect(envExample.get("AI_FILLER_HIGH_RISK_BATCH_MAX")).toBe("10");
    expect(envExample.get("AI_FILLER_DEEP_HIGH_RISK_BATCH_MAX")).toBe("10");
    expect(envExample.get("AI_FILLER_BATCH_OUTPUT_WEIGHT_BUDGET")).toBe("12800");
    expect(envExample.get("AI_FILLER_DESC_MAX_CHARS")).toBe("900");
    expect(envExample.get("AI_FILLER_DUP_MAX_ITEMS_PER_BATCH")).toBe("48");
    expect(envExample.get("AI_FILLER_TIMEOUT_SHORT_MS")).toBe("120000");
    expect(envExample.get("AI_FILLER_TIMEOUT_MEDIUM_MS")).toBe("150000");
    expect(envExample.get("AI_FILLER_TIMEOUT_HEAVY_MS")).toBe("180000");
    expect(envExample.get("AI_FILLER_TIMEOUT_DUP_MS")).toBe("150000");
    expect(envExample.get("AI_FILLER_OUTPUT_RICHNESS")).toBe("balanced");
    expect(envExample.get("AI_FILLER_EMPTY_RETRY_ONCE_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_EMPTY_RETRY_DELAY_MS")).toBe("300");
    expect(envExample.get("AI_FILLER_TRUNCATION_HALF_BATCH_DIRECT")).toBe("true");
    expect(envExample.get("AI_FILLER_RICH_INPUT_CONTEXT_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_LONG_TAIL_GOVERNOR_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_LONG_TAIL_PRE_SPLIT_TARGET_MS")).toBe("95000");
    expect(envExample.get("AI_FILLER_LONG_TAIL_SLOW_THRESHOLD_MS")).toBe("110000");
    expect(envExample.get("AI_FILLER_BACKFILL_TAIL_GOVERNOR_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_BACKFILL_PRE_SPLIT_TARGET_MS")).toBe("82000");
    expect(envExample.get("AI_FILLER_BACKFILL_PREDICTED_OUTPUT_TOKEN_TARGET")).toBe("7800");
    expect(envExample.get("AI_FILLER_DISPATCH_GATE_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_DISPATCH_QUEUE_BUFFER")).toBe("1");
    expect(envExample.get("AI_FILLER_DISPATCH_MAX_EST_QUEUE_WAIT_MS")).toBe("60000");
    expect(envExample.get("AI_FILLER_DISPATCH_PACING_AWARE_GATE_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_STARTUP_WARMUP_PREFETCH_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_DEFER_ALIGN_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_DEFER_ALIGN_WAIT_MS")).toBe("5000");
    expect(envExample.get("AI_FILLER_DEFER_ALIGN_MAX_WAITERS")).toBe("2");
    expect(envExample.get("AI_FILLER_SUSTAINED_GUARD_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_SUSTAINED_MIN_RATE_PER_DAY")).toBe("55000000");
    expect(envExample.get("AI_FILLER_SUSTAINED_MIN_UTIL_RATIO")).toBe("0.78");
    expect(envExample.get("AI_FILLER_SUSTAINED_MIN_TOK_PER_REQ")).toBe("13000");
    expect(envExample.get("AI_FILLER_SUSTAINED_DEGRADE_DURATION_MS")).toBe("1800000");
    expect(envExample.get("AI_IDLE_SLOT_BORROW_STARTUP_WARMUP_MS")).toBe("10000");
    expect(envExample.get("AI_DEADLINE_BUDGET_SPLIT_ENABLED")).toBe("true");
    expect(envExample.get("AI_GATEWAY_QUEUE_BUDGET_MS")).toBe("210000");
    expect(envExample.get("AI_GATEWAY_REALTIME_QUEUE_BUDGET_MS")).toBe("15000");
    expect(envExample.get("AI_GATEWAY_EXECUTION_HEADROOM_MS")).toBe("15000");
    expect(envExample.get("AI_GATEWAY_TOTAL_DEADLINE_CEILING_MS")).toBe("330000");
    expect(envExample.get("AI_429_STEPPED_RECOVERY_ENABLED")).toBe("true");
    expect(envExample.get("AI_IDLE_SLOT_BORROW_429_SHORT_COOLDOWN_MS")).toBe("120000");
    expect(envExample.get("AI_IDLE_SLOT_BORROW_429_PROBE_CLEAN_STREAK")).toBe("3");
    expect(envExample.get("AI_IDLE_SLOT_BORROW_429_FULL_CLEAN_STREAK")).toBe("6");
    expect(envExample.get("AI_IDLE_SLOT_BORROW_429_PROBE_BG_RPM")).toBe("7");
    expect(envExample.get("AI_IDLE_SLOT_BORROW_429_PROBE_MIN_SPACING_MS")).toBe("8000");
    expect(envExample.get("AI_DISPATCH_PACING_ENABLED")).toBe("true");
    expect(envExample.get("AI_DISPATCH_MIN_SPACING_MS")).toBe("4500");
    expect(envExample.get("AI_CONCURRENCY_RAMP_ENABLED")).toBe("true");
    expect(envExample.get("AI_CONCURRENCY_RAMP_STAGGER_MS")).toBe("10000");
    expect(envExample.get("AI_FILLER_BATCH_STAGGER_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_BATCH_STAGGER_SIZE_DELTA")).toBe("2");
    expect(envExample.get("AI_FILLER_BATCH_STAGGER_TARGET_JITTER_MS")).toBe("6000");
    expect(envExample.get("AI_CONCURRENCY_CAP_LEARNING_ENABLED")).toBe("true");
    expect(envExample.get("AI_CONCURRENCY_CAP_HOLD_MS")).toBe("5400000");
    expect(envExample.get("AI_CONCURRENCY_CAP_MAX_HOLD_MS")).toBe("8100000");
    expect(envExample.get("AI_CONCURRENCY_CAP_CLEAN_PROBE_MS")).toBe("1800000");
    expect(envExample.get("AI_TPM_PACING_ENABLED")).toBe("false");
    expect(envExample.get("AI_TPM_PACING_BUDGET_PER_MIN")).toBe("50000");
    expect(envExample.get("AI_FILLER_CONC_CAP_BATCH_BOOST_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_CONC_CAP_BACKFILL_BOOST_ITEMS")).toBe("2");
    expect(envExample.get("AI_FILLER_CONC_CAP_DEEP_BOOST_ITEMS")).toBe("3");
    expect(envExample.get("AI_FILLER_CONC_CAP_DUP_BOOST_GROUPS")).toBe("4");
    expect(envExample.get("AI_FILLER_CONC_CAP_DESC_MAX_CHARS")).toBe("1350");
    expect(envExample.get("AI_FILLER_DEEP_RECHECK_ENABLED")).toBe("false");
    expect(envExample.get("AI_FILLER_DEEP_RECHECK_MIN_AGE_MS")).toBe("604800000");
    expect(envExample.get("AI_FILLER_POISON_TAIL_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_POISON_TAIL_TIER1_COOLDOWN_MS")).toBe("86400000");
    expect(envExample.get("AI_FILLER_POISON_TAIL_TIER2_COOLDOWN_MS")).toBe("604800000");
    expect(envExample.get("AI_FILLER_POISON_RETRY_LOAD_SHED_ENABLED")).toBe("true");
    expect(envExample.get("AI_FILLER_POISON_RETRY_BATCH_MAX")).toBe("1");
    expect(envExample.get("AI_FILLER_POISON_RETRY_DESC_MAX_CHARS")).toBe("400");
    expect(envExample.get("AI_ADMISSION_CLEAN_WINDOW_MS")).toBe("30000");
    expect(envExample.get("AI_ADMISSION_CLEAN_SUCCESSES_PER_STEP")).toBe("2");
    expect(envExample.get("AI_GATEWAY_CLIENT_TIMEOUT_MS")).toBe("360000");
    expect(envExample.get("BACKGROUND_AI_MAX_CONCURRENCY")).toBe("2");
    expect(envExample.get("AI_IDLE_SLOT_BORROW_ENABLED")).toBe("true");
    expect(envExample.get("AI_BACKGROUND_RPM_LIMIT")).toBe("8");
    expect(envExample.get("AI_EGRESS_DISABLED")).toBe("false");
    expect(envExample.get("AI_BACKGROUND_DISABLED")).toBe("false");
    expect(envExample.get("AI_ADOPT_DISABLED")).toBe("false");
    expect(envExample.get("AI_SPRINT_DISABLED")).toBe("true");
    expect(envExample.get("AI_PUBLISH_DISABLED")).toBe("true");
  });

  it("docker-compose.yml aligns worker defaults with .env.example, strips AI keys from worker, and drops dead NVIDIA config (K01)", () => {
    const compose = repositoryFile("infrastructure/docker-compose.yml");
    expect(compose).toContain('MEGASEEK_API_KEY: ""');
    expect(compose).toContain('ZHIPU_API_KEY: ""');
    expect(compose).not.toContain("NVIDIA_INTERNAL_EVALUATION");
    expect(compose).toContain("TITLE_TRANSLATION_BATCH_SIZE: ${TITLE_TRANSLATION_BATCH_SIZE:-60}");
    expect(compose).toContain("DETAIL_TRANSLATION_BATCH_SIZE: ${DETAIL_TRANSLATION_BATCH_SIZE:-8}");
    expect(compose).toContain("TITLE_TRANSLATION_RPM: ${TITLE_TRANSLATION_RPM:-3}");
    expect(compose).toContain("DETAIL_TRANSLATION_RPM: ${DETAIL_TRANSLATION_RPM:-2}");
    expect(compose).toContain("BACKGROUND_AI_MAX_CONCURRENCY: ${BACKGROUND_AI_MAX_CONCURRENCY:-2}");
    expect(compose).toContain("AI_IDLE_SLOT_BORROW_ENABLED: ${AI_IDLE_SLOT_BORROW_ENABLED:-true}");
    expect(compose).toContain("AI_IDLE_SLOT_BORROW_STARTUP_WARMUP_MS: ${AI_IDLE_SLOT_BORROW_STARTUP_WARMUP_MS:-10000}");
    expect(compose).toContain("AI_BACKGROUND_RPM_LIMIT: ${AI_BACKGROUND_RPM_LIMIT:-8}");
    expect(compose).toContain("AI_FILLER_INTERVAL_MS: ${AI_FILLER_INTERVAL_MS:-6000}");
    expect(compose).toContain("AI_FILLER_TRANSPORT_RETRY_BASE_MS: ${AI_FILLER_TRANSPORT_RETRY_BASE_MS:-5000}");
    expect(compose).toContain("AI_FILLER_TRANSPORT_RETRY_MAX_MS: ${AI_FILLER_TRANSPORT_RETRY_MAX_MS:-60000}");
    expect(compose).toContain("AI_FILLER_STARTUP_IMMEDIATE_ENABLED: ${AI_FILLER_STARTUP_IMMEDIATE_ENABLED:-true}");
    expect(compose).toContain("AI_FILLER_MAX_BATCHES_PER_CYCLE: ${AI_FILLER_MAX_BATCHES_PER_CYCLE:-6}");
    expect(compose).toContain("AI_FILLER_BATCH_CONCURRENCY: ${AI_FILLER_BATCH_CONCURRENCY:-3}");
    expect(compose).toContain("AI_FILLER_CONCURRENCY: ${AI_FILLER_CONCURRENCY:-3}");
    expect(compose).toContain("AI_FILLER_BACKFILL_BATCH_SIZE: ${AI_FILLER_BACKFILL_BATCH_SIZE:-14}");
    expect(compose).toContain("AI_FILLER_DEEP_ANALYSIS_BATCH_SIZE: ${AI_FILLER_DEEP_ANALYSIS_BATCH_SIZE:-16}");
    expect(compose).toContain("AI_FILLER_DUPLICATE_GROUP_BATCH_SIZE: ${AI_FILLER_DUPLICATE_GROUP_BATCH_SIZE:-12}");
    expect(compose).toContain("AI_FILLER_ROTATION_WEIGHTS: ${AI_FILLER_ROTATION_WEIGHTS:-backfill:3,deep_analysis:3,duplicate_detection:2,market_content:1}");
    expect(compose).toContain("AI_FILLER_ADAPTIVE_HEALTHY_FLOOR: ${AI_FILLER_ADAPTIVE_HEALTHY_FLOOR:-10}");
    expect(compose).toContain("AI_FILLER_ADAPTIVE_DEGRADED_FLOOR: ${AI_FILLER_ADAPTIVE_DEGRADED_FLOOR:-4}");
    expect(compose).toContain("AI_BACKGROUND_MODEL_TIMEOUT_MS: ${AI_BACKGROUND_MODEL_TIMEOUT_MS:-120000}");
    expect(compose).toContain("AI_BACKGROUND_MODEL_TIMEOUT_CEILING_MS: ${AI_BACKGROUND_MODEL_TIMEOUT_CEILING_MS:-180000}");
    expect(compose).toContain("AI_FILLER_RPM: ${AI_FILLER_RPM:-9}");
    expect(compose).toContain("AI_FILLER_PREFETCH_ENABLED: ${AI_FILLER_PREFETCH_ENABLED:-true}");
    expect(compose).toContain("AI_FILLER_PREFETCH_TTL_MS: ${AI_FILLER_PREFETCH_TTL_MS:-180000}");
    expect(compose).toContain("AI_FILLER_PREFETCH_QUEUE_DEPTH: ${AI_FILLER_PREFETCH_QUEUE_DEPTH:-3}");
    expect(compose).toContain("AI_FILLER_PREFETCH_ADVANCE_ENABLED: ${AI_FILLER_PREFETCH_ADVANCE_ENABLED:-true}");
    expect(compose).toContain("AI_FILLER_PIPELINE_MULTI_KIND: ${AI_FILLER_PIPELINE_MULTI_KIND:-true}");
    expect(compose).toContain("AI_FILLER_SIZE_BUCKETING_ENABLED: ${AI_FILLER_SIZE_BUCKETING_ENABLED:-true}");
    expect(compose).toContain("AI_FILLER_OUTPUT_BUDGET_SIZING_ENABLED: ${AI_FILLER_OUTPUT_BUDGET_SIZING_ENABLED:-true}");
    expect(compose).toContain("AI_FILLER_OUTPUT_TOKEN_BUDGET: ${AI_FILLER_OUTPUT_TOKEN_BUDGET:-16384}");
    expect(compose).toContain("AI_FILLER_SHORT_BATCH_MAX: ${AI_FILLER_SHORT_BATCH_MAX:-14}");
    expect(compose).toContain("AI_FILLER_MEDIUM_BATCH_MAX: ${AI_FILLER_MEDIUM_BATCH_MAX:-12}");
    expect(compose).toContain("AI_FILLER_LONG_BATCH_MAX: ${AI_FILLER_LONG_BATCH_MAX:-8}");
    expect(compose).toContain("AI_FILLER_DEEP_SHORT_BATCH_MAX: ${AI_FILLER_DEEP_SHORT_BATCH_MAX:-16}");
    expect(compose).toContain("AI_FILLER_DEEP_MEDIUM_BATCH_MAX: ${AI_FILLER_DEEP_MEDIUM_BATCH_MAX:-12}");
    expect(compose).toContain("AI_FILLER_DEEP_LONG_BATCH_MAX: ${AI_FILLER_DEEP_LONG_BATCH_MAX:-8}");
    expect(compose).toContain("AI_FILLER_HIGH_RISK_BATCH_MAX: ${AI_FILLER_HIGH_RISK_BATCH_MAX:-10}");
    expect(compose).toContain("AI_FILLER_DEEP_HIGH_RISK_BATCH_MAX: ${AI_FILLER_DEEP_HIGH_RISK_BATCH_MAX:-10}");
    expect(compose).toContain("AI_FILLER_BATCH_OUTPUT_WEIGHT_BUDGET: ${AI_FILLER_BATCH_OUTPUT_WEIGHT_BUDGET:-12800}");
    expect(compose).toContain("AI_FILLER_DESC_MAX_CHARS: ${AI_FILLER_DESC_MAX_CHARS:-900}");
    expect(compose).toContain("AI_FILLER_DUP_MAX_ITEMS_PER_BATCH: ${AI_FILLER_DUP_MAX_ITEMS_PER_BATCH:-48}");
    expect(compose).toContain("AI_FILLER_TIMEOUT_SHORT_MS: ${AI_FILLER_TIMEOUT_SHORT_MS:-120000}");
    expect(compose).toContain("AI_FILLER_TIMEOUT_MEDIUM_MS: ${AI_FILLER_TIMEOUT_MEDIUM_MS:-150000}");
    expect(compose).toContain("AI_FILLER_TIMEOUT_HEAVY_MS: ${AI_FILLER_TIMEOUT_HEAVY_MS:-180000}");
    expect(compose).toContain("AI_FILLER_TIMEOUT_DUP_MS: ${AI_FILLER_TIMEOUT_DUP_MS:-150000}");
    expect(compose).toContain("AI_FILLER_OUTPUT_RICHNESS: ${AI_FILLER_OUTPUT_RICHNESS:-balanced}");
    expect(compose).toContain("AI_FILLER_EMPTY_RETRY_ONCE_ENABLED: ${AI_FILLER_EMPTY_RETRY_ONCE_ENABLED:-true}");
    expect(compose).toContain("AI_FILLER_EMPTY_RETRY_DELAY_MS: ${AI_FILLER_EMPTY_RETRY_DELAY_MS:-300}");
    expect(compose).toContain("AI_FILLER_TRUNCATION_HALF_BATCH_DIRECT: ${AI_FILLER_TRUNCATION_HALF_BATCH_DIRECT:-true}");
    expect(compose).toContain("AI_FILLER_RICH_INPUT_CONTEXT_ENABLED: ${AI_FILLER_RICH_INPUT_CONTEXT_ENABLED:-true}");
    expect(compose).toContain("AI_FILLER_LONG_TAIL_GOVERNOR_ENABLED: ${AI_FILLER_LONG_TAIL_GOVERNOR_ENABLED:-true}");
    expect(compose).toContain("AI_FILLER_LONG_TAIL_PRE_SPLIT_TARGET_MS: ${AI_FILLER_LONG_TAIL_PRE_SPLIT_TARGET_MS:-95000}");
    expect(compose).toContain("AI_FILLER_LONG_TAIL_SLOW_THRESHOLD_MS: ${AI_FILLER_LONG_TAIL_SLOW_THRESHOLD_MS:-110000}");
    expect(compose).toContain("AI_FILLER_BACKFILL_TAIL_GOVERNOR_ENABLED: ${AI_FILLER_BACKFILL_TAIL_GOVERNOR_ENABLED:-true}");
    expect(compose).toContain("AI_FILLER_BACKFILL_PRE_SPLIT_TARGET_MS: ${AI_FILLER_BACKFILL_PRE_SPLIT_TARGET_MS:-82000}");
    expect(compose).toContain("AI_FILLER_BACKFILL_PREDICTED_OUTPUT_TOKEN_TARGET: ${AI_FILLER_BACKFILL_PREDICTED_OUTPUT_TOKEN_TARGET:-7800}");
    expect(compose).toContain("AI_FILLER_DISPATCH_GATE_ENABLED: ${AI_FILLER_DISPATCH_GATE_ENABLED:-true}");
    expect(compose).toContain("AI_FILLER_DISPATCH_QUEUE_BUFFER: ${AI_FILLER_DISPATCH_QUEUE_BUFFER:-1}");
    expect(compose).toContain("AI_FILLER_DISPATCH_MAX_EST_QUEUE_WAIT_MS: ${AI_FILLER_DISPATCH_MAX_EST_QUEUE_WAIT_MS:-60000}");
    expect(compose).toContain("AI_FILLER_DISPATCH_PACING_AWARE_GATE_ENABLED: ${AI_FILLER_DISPATCH_PACING_AWARE_GATE_ENABLED:-true}");
    expect(compose).toContain("AI_FILLER_STARTUP_WARMUP_PREFETCH_ENABLED: ${AI_FILLER_STARTUP_WARMUP_PREFETCH_ENABLED:-true}");
    expect(compose).toContain("AI_FILLER_DEFER_ALIGN_ENABLED: ${AI_FILLER_DEFER_ALIGN_ENABLED:-true}");
    expect(compose).toContain("AI_FILLER_DEFER_ALIGN_WAIT_MS: ${AI_FILLER_DEFER_ALIGN_WAIT_MS:-5000}");
    expect(compose).toContain("AI_FILLER_DEFER_ALIGN_MAX_WAITERS: ${AI_FILLER_DEFER_ALIGN_MAX_WAITERS:-2}");
    expect(compose).toContain("AI_FILLER_SUSTAINED_GUARD_ENABLED: ${AI_FILLER_SUSTAINED_GUARD_ENABLED:-true}");
    expect(compose).toContain("AI_FILLER_SUSTAINED_MIN_RATE_PER_DAY: ${AI_FILLER_SUSTAINED_MIN_RATE_PER_DAY:-55000000}");
    expect(compose).toContain("AI_FILLER_SUSTAINED_MIN_UTIL_RATIO: ${AI_FILLER_SUSTAINED_MIN_UTIL_RATIO:-0.78}");
    expect(compose).toContain("AI_FILLER_SUSTAINED_MIN_TOK_PER_REQ: ${AI_FILLER_SUSTAINED_MIN_TOK_PER_REQ:-13000}");
    expect(compose).toContain("AI_FILLER_SUSTAINED_DEGRADE_DURATION_MS: ${AI_FILLER_SUSTAINED_DEGRADE_DURATION_MS:-1800000}");
    expect(compose).toContain("AI_DEADLINE_BUDGET_SPLIT_ENABLED: ${AI_DEADLINE_BUDGET_SPLIT_ENABLED:-true}");
    expect(compose).toContain("AI_GATEWAY_QUEUE_BUDGET_MS: ${AI_GATEWAY_QUEUE_BUDGET_MS:-210000}");
    expect(compose).toContain("AI_GATEWAY_REALTIME_QUEUE_BUDGET_MS: ${AI_GATEWAY_REALTIME_QUEUE_BUDGET_MS:-15000}");
    expect(compose).toContain("AI_GATEWAY_EXECUTION_HEADROOM_MS: ${AI_GATEWAY_EXECUTION_HEADROOM_MS:-15000}");
    expect(compose).toContain("AI_GATEWAY_TOTAL_DEADLINE_CEILING_MS: ${AI_GATEWAY_TOTAL_DEADLINE_CEILING_MS:-330000}");
    expect(compose).toContain("AI_429_STEPPED_RECOVERY_ENABLED: ${AI_429_STEPPED_RECOVERY_ENABLED:-true}");
    expect(compose).toContain("AI_IDLE_SLOT_BORROW_429_SHORT_COOLDOWN_MS: ${AI_IDLE_SLOT_BORROW_429_SHORT_COOLDOWN_MS:-120000}");
    expect(compose).toContain("AI_IDLE_SLOT_BORROW_429_PROBE_CLEAN_STREAK: ${AI_IDLE_SLOT_BORROW_429_PROBE_CLEAN_STREAK:-3}");
    expect(compose).toContain("AI_IDLE_SLOT_BORROW_429_FULL_CLEAN_STREAK: ${AI_IDLE_SLOT_BORROW_429_FULL_CLEAN_STREAK:-6}");
    expect(compose).toContain("AI_IDLE_SLOT_BORROW_429_PROBE_BG_RPM: ${AI_IDLE_SLOT_BORROW_429_PROBE_BG_RPM:-7}");
    expect(compose).toContain("AI_IDLE_SLOT_BORROW_429_PROBE_MIN_SPACING_MS: ${AI_IDLE_SLOT_BORROW_429_PROBE_MIN_SPACING_MS:-8000}");
    expect(compose).toContain("AI_DISPATCH_PACING_ENABLED: ${AI_DISPATCH_PACING_ENABLED:-true}");
    expect(compose).toContain("AI_DISPATCH_MIN_SPACING_MS: ${AI_DISPATCH_MIN_SPACING_MS:-4500}");
    expect(compose).toContain("AI_CONCURRENCY_RAMP_ENABLED: ${AI_CONCURRENCY_RAMP_ENABLED:-true}");
    expect(compose).toContain("AI_CONCURRENCY_RAMP_STAGGER_MS: ${AI_CONCURRENCY_RAMP_STAGGER_MS:-10000}");
    expect(compose).toContain("AI_FILLER_BATCH_STAGGER_ENABLED: ${AI_FILLER_BATCH_STAGGER_ENABLED:-true}");
    expect(compose).toContain("AI_FILLER_BATCH_STAGGER_SIZE_DELTA: ${AI_FILLER_BATCH_STAGGER_SIZE_DELTA:-2}");
    expect(compose).toContain("AI_FILLER_BATCH_STAGGER_TARGET_JITTER_MS: ${AI_FILLER_BATCH_STAGGER_TARGET_JITTER_MS:-6000}");
    expect(compose).toContain("AI_CONCURRENCY_CAP_LEARNING_ENABLED: ${AI_CONCURRENCY_CAP_LEARNING_ENABLED:-true}");
    expect(compose).toContain("AI_CONCURRENCY_CAP_HOLD_MS: ${AI_CONCURRENCY_CAP_HOLD_MS:-5400000}");
    expect(compose).toContain("AI_CONCURRENCY_CAP_MAX_HOLD_MS: ${AI_CONCURRENCY_CAP_MAX_HOLD_MS:-8100000}");
    expect(compose).toContain("AI_CONCURRENCY_CAP_CLEAN_PROBE_MS: ${AI_CONCURRENCY_CAP_CLEAN_PROBE_MS:-1800000}");
    expect(compose).toContain("AI_TPM_PACING_ENABLED: ${AI_TPM_PACING_ENABLED:-false}");
    expect(compose).toContain("AI_TPM_PACING_BUDGET_PER_MIN: ${AI_TPM_PACING_BUDGET_PER_MIN:-50000}");
    expect(compose).toContain("AI_FILLER_CONC_CAP_BATCH_BOOST_ENABLED: ${AI_FILLER_CONC_CAP_BATCH_BOOST_ENABLED:-true}");
    expect(compose).toContain("AI_FILLER_CONC_CAP_BACKFILL_BOOST_ITEMS: ${AI_FILLER_CONC_CAP_BACKFILL_BOOST_ITEMS:-2}");
    expect(compose).toContain("AI_FILLER_CONC_CAP_DEEP_BOOST_ITEMS: ${AI_FILLER_CONC_CAP_DEEP_BOOST_ITEMS:-3}");
    expect(compose).toContain("AI_FILLER_CONC_CAP_DUP_BOOST_GROUPS: ${AI_FILLER_CONC_CAP_DUP_BOOST_GROUPS:-4}");
    expect(compose).toContain("AI_FILLER_CONC_CAP_DESC_MAX_CHARS: ${AI_FILLER_CONC_CAP_DESC_MAX_CHARS:-1350}");
    expect(compose).toContain("AI_FILLER_DEEP_RECHECK_ENABLED: ${AI_FILLER_DEEP_RECHECK_ENABLED:-false}");
    expect(compose).toContain("AI_FILLER_DEEP_RECHECK_MIN_AGE_MS: ${AI_FILLER_DEEP_RECHECK_MIN_AGE_MS:-604800000}");
    expect(compose).toContain("AI_FILLER_POISON_TAIL_ENABLED: ${AI_FILLER_POISON_TAIL_ENABLED:-true}");
    expect(compose).toContain("AI_FILLER_POISON_TAIL_TIER1_COOLDOWN_MS: ${AI_FILLER_POISON_TAIL_TIER1_COOLDOWN_MS:-86400000}");
    expect(compose).toContain("AI_FILLER_POISON_TAIL_TIER2_COOLDOWN_MS: ${AI_FILLER_POISON_TAIL_TIER2_COOLDOWN_MS:-604800000}");
    expect(compose).toContain("AI_FILLER_POISON_RETRY_LOAD_SHED_ENABLED: ${AI_FILLER_POISON_RETRY_LOAD_SHED_ENABLED:-true}");
    expect(compose).toContain("AI_FILLER_POISON_RETRY_BATCH_MAX: ${AI_FILLER_POISON_RETRY_BATCH_MAX:-1}");
    expect(compose).toContain("AI_FILLER_POISON_RETRY_DESC_MAX_CHARS: ${AI_FILLER_POISON_RETRY_DESC_MAX_CHARS:-400}");
    expect(compose).toContain("AI_ADMISSION_CLEAN_WINDOW_MS: ${AI_ADMISSION_CLEAN_WINDOW_MS:-30000}");
    expect(compose).toContain("AI_ADMISSION_CLEAN_SUCCESSES_PER_STEP: ${AI_ADMISSION_CLEAN_SUCCESSES_PER_STEP:-2}");
    expect(compose).toContain("AI_GATEWAY_CLIENT_TIMEOUT_MS: ${AI_GATEWAY_CLIENT_TIMEOUT_MS:-360000}");
    expect(compose).toContain("AI_GLOBAL_ADMISSION_REDIS_REQUIRED: ${AI_GLOBAL_ADMISSION_REDIS_REQUIRED:-true}");
    expect(compose).toContain("AI_EGRESS_DISABLED:");
    expect(compose).toContain("AI_BACKGROUND_DISABLED:");
    expect(compose).toContain("AI_ADOPT_DISABLED:");
    expect(compose).toContain("AI_SPRINT_DISABLED:");
    expect(compose).toContain("AI_PUBLISH_DISABLED:");
  });

  it("render.yaml configures MegaSeek primary, idle filler switches, and drops retired multi-provider variables", () => {
    expect(renderYaml).toContain("MEGASEEK_API_KEY");
    expect(renderYaml).toContain("https://api.megaseek.dev/v1");
    expect(renderYaml).toContain("megaseek,zhipu");
    expect(renderYaml).toContain("AI_FILLER_ENABLED");
    for (const retired of [
      "BAI_API_KEY",
      "OVO_API_KEY",
      "GEMINI_API_KEY",
      "CLOUDFLARE_AI_API_TOKEN",
    ]) {
      expect(renderYaml).not.toContain(retired);
    }
  });
});
