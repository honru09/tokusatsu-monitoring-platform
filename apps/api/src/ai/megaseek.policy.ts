import { BadRequestException, ServiceUnavailableException } from "@nestjs/common";
import { readAiOpsSwitches } from "./ai-ops-switches.js";
import {
  AI_EXTENDED_TASKS,
  AI_SCOPED_TASKS,
  MEGASEEK_BACKGROUND_DEGRADE_RATIO,
  MEGASEEK_BACKGROUND_RPM_LIMIT,
  MEGASEEK_BACKGROUND_STOP_RATIO,
  MEGASEEK_DAILY_GROUP,
  MEGASEEK_DAILY_TOKEN_LIMIT,
  MEGASEEK_DEGRADED_BACKGROUND_RPM_LIMIT,
  MEGASEEK_HARD_RPM_LIMIT,
  MEGASEEK_IDLE_TOTAL_RPM_LIMIT,
  MEGASEEK_MAX_CONCURRENCY,
  MEGASEEK_MAX_CONTEXT_CHARS,
  MEGASEEK_MAX_OUTPUT_TOKENS,
  MEGASEEK_MODEL,
  MEGASEEK_RPM_LIMIT,
  ZHIPU_MAX_IMAGES_PER_REQUEST,
  extendedAiScopesEnabled,
  megaseekBackgroundRpmLimit,
  type AiDataClass,
  type AiTask,
} from "./ai-config.js";

export { extendedAiScopesEnabled };
export type AiPurpose = "product_reading" | "translation" | "assistant_chat";

export function assertAiScope(task: AiTask, _purpose?: AiPurpose) {
  if ((AI_SCOPED_TASKS as readonly string[]).includes(task)) return;
  if (
    extendedAiScopesEnabled() &&
    (AI_EXTENDED_TASKS as readonly string[]).includes(task)
  )
    return;
  throw new ServiceUnavailableException({
    code: "AI_SCOPE_DISABLED",
    message: "当前 AI 扩展任务范围已关闭",
    retryable: false,
  });
}

export function megaseekResourcePolicy() {
  const configuredDaily = Number(
    process.env.MEGASEEK_DAILY_TOKEN_LIMIT ?? MEGASEEK_DAILY_TOKEN_LIMIT,
  );
  const dailyTokenLimit =
    Number.isFinite(configuredDaily) && configuredDaily > 0
      ? Math.min(Math.floor(configuredDaily), MEGASEEK_DAILY_TOKEN_LIMIT)
      : MEGASEEK_DAILY_TOKEN_LIMIT;
  return {
    provider: "megaseek" as const,
    group: MEGASEEK_DAILY_GROUP,
    tokenLimit: null as number | null,
    dailyTokenLimit,
    expiresAt: null as Date | null,
    resetBoundary: "utc_midnight" as const,
    model: MEGASEEK_MODEL,
    hardRpmLimit: MEGASEEK_HARD_RPM_LIMIT,
    rpmLimit: MEGASEEK_RPM_LIMIT,
    idleTotalRpmLimit: MEGASEEK_IDLE_TOTAL_RPM_LIMIT,
    backgroundRpmLimit: megaseekBackgroundRpmLimit(),
    degradedBackgroundRpmLimit: MEGASEEK_DEGRADED_BACKGROUND_RPM_LIMIT,
    maxConcurrency: MEGASEEK_MAX_CONCURRENCY,
    backgroundMaxConcurrency: readAiOpsSwitches().backgroundMaxConcurrency,
    backgroundDegradeThresholdRatio: MEGASEEK_BACKGROUND_DEGRADE_RATIO,
    backgroundStopThresholdRatio: MEGASEEK_BACKGROUND_STOP_RATIO,
    maxOutputTokens: MEGASEEK_MAX_OUTPUT_TOKENS,
    maxContextChars: MEGASEEK_MAX_CONTEXT_CHARS,
    accounting: "local_reservation" as const,
    paidFallback: false,
    backgroundAi: true,
  };
}

function redactSecretLiterals(content: string) {
  return content
    .replace(/\b[a-f\d]{32}\.[A-Za-z\d]{16,}\b/gi, "[已隐藏密钥]")
    .replace(/\b(?:sk|ms)-[A-Za-z\d_-]{16,}\b/g, "[已隐藏密钥]");
}

/**
 * Normalizes and bounds AI requests across MegaSeek (primary) and Zhipu
 * (fallback). Because DeepSeek reasoning consumes `max_tokens`, output floors
 * are kept generous enough that reasoning does not starve final JSON content,
 * while the ceiling is widened to MEGASEEK_MAX_OUTPUT_TOKENS (16,384).
 * Public-market batch workloads may use up to MEGASEEK_MAX_CONTEXT_CHARS
 * (180,000 chars, well within DeepSeek's 200K token context window).
 */
export function normalizeAiRequest<
  T extends {
    task: AiTask;
    messages: { role: "system" | "user" | "assistant"; content: string }[];
    maxTokens: number;
    imageUrls?: string[];
    purpose?: AiPurpose;
    dataClass?: AiDataClass;
  },
>(request: T): T {
  assertAiScope(request.task, request.purpose);
  if ((request.imageUrls?.length ?? 0) > ZHIPU_MAX_IMAGES_PER_REQUEST)
    throw new BadRequestException("一次最多读取两张商品图片");
  const contextChars = request.messages.reduce(
    (n, m) => n + m.content.length,
    0,
  );
  const maxContextChars =
    request.task !== "assistant_chat" &&
    (request.dataClass === "public_market" ||
      request.task === "translation" ||
      request.task === "classification" ||
      request.task === "bulk_filter" ||
      request.task === "market_analysis" ||
      request.task === "cross_validation")
      ? MEGASEEK_MAX_CONTEXT_CHARS
      : 60_000;
  if (request.messages.length > 24 || contextChars > maxContextChars)
    throw new BadRequestException("上下文过长，请缩短问题或重新开启聊天");

  // Reasoning tokens share max_tokens on deepseek-v4.1-flash; keep generous
  // floors so content is never truncated with finish_reason=length.
  const translationFloor =
    contextChars <= 1_500 ? 4_096 : contextChars <= 12_000 ? 8_192 : 12_288;
  const floor =
    request.task === "translation"
      ? translationFloor
      : request.task === "assistant_chat"
        ? 4_096
        : contextChars >= 12_000
          ? 12_288
          : 6_144;
  const requested = Number.isFinite(request.maxTokens)
    ? Math.floor(request.maxTokens)
    : floor;
  const maxTokens = Math.min(
    MEGASEEK_MAX_OUTPUT_TOKENS,
    Math.max(floor, requested),
  );
  const messages = request.messages.map((m) => ({
    ...m,
    content: redactSecretLiterals(m.content),
  }));
  return { ...request, messages, maxTokens };
}

import {
  UNIFIED_BATCH_TIER_SPECS,
  evaluateConditionalSprintGate,
  forecastSprintCapacity,
  sprintPolicyConfigFromEnv,
  unifiedBatcherConfigFromEnv,
  type ConditionalSprintGateInput,
  type SprintCapacityForecastInput,
  type UnifiedBatchTaskKind,
} from "@tokusatsu/shared";

export function megaseekSprintPolicy(
  env: Record<string, string | undefined> = process.env,
) {
  return sprintPolicyConfigFromEnv(env);
}

export function evaluateMegaseekSprintAllowance(
  input: Omit<ConditionalSprintGateInput, "sprintDisabled" | "sprintShadow"> & {
    sprintDisabled?: boolean;
    sprintShadow?: boolean;
  },
  env: Record<string, string | undefined> = process.env,
) {
  const cfg = sprintPolicyConfigFromEnv(env);
  return evaluateConditionalSprintGate(
    {
      ...input,
      sprintDisabled: input.sprintDisabled ?? cfg.sprintDisabled,
      sprintShadow: input.sprintShadow ?? cfg.sprintShadow,
    },
    cfg,
  );
}

export function forecastMegaseekCapacity(
  input: Omit<SprintCapacityForecastInput, "slotSafetyHeadroomRatio"> & {
    slotSafetyHeadroomRatio?: number;
  },
  env: Record<string, string | undefined> = process.env,
) {
  const cfg = sprintPolicyConfigFromEnv(env);
  return forecastSprintCapacity({
    ...input,
    slotSafetyHeadroomRatio:
      input.slotSafetyHeadroomRatio ?? cfg.slotSafetyHeadroomRatio,
  });
}

export function megaseekBatchPolicy(
  env: Record<string, string | undefined> = process.env,
) {
  const config = unifiedBatcherConfigFromEnv(env);
  return {
    config,
    tiers: UNIFIED_BATCH_TIER_SPECS,
    maxOutputTokens: MEGASEEK_MAX_OUTPUT_TOKENS,
    maxContextChars: MEGASEEK_MAX_CONTEXT_CHARS,
  };
}

/**
 * Estimates output token budget for a batch task accounting for reasoning
 * overhead, per-item output size, and the 16,384 MegaSeek output ceiling.
 */
export function estimateBatchOutputBudget(input: {
  task: UnifiedBatchTaskKind;
  itemCount: number;
  totalInputChars: number;
  riskTier?: "high" | "normal";
}) {
  const count = Math.max(1, Math.floor(input.itemCount));
  const chars = Math.max(1, Math.floor(input.totalInputChars));
  const perItemBase =
    input.task === "title"
      ? 220
      : input.task === "detail"
        ? 1_100
        : input.task === "enrichment"
          ? 700
          : 900;
  const riskMultiplier = input.riskTier === "high" ? 1.25 : 1;
  const reasoningReserve =
    chars <= 1_500 ? 2_048 : chars <= 12_000 ? 4_096 : 6_144;
  const estimated = Math.ceil(
    reasoningReserve + count * perItemBase * riskMultiplier,
  );
  return Math.min(MEGASEEK_MAX_OUTPUT_TOKENS, Math.max(4_096, estimated));
}

export function conservativeTextTokenReservation(
  messages: { content: string }[],
  maxTokens: number,
) {
  return Buffer.byteLength(JSON.stringify(messages), "utf8") + maxTokens + 1024;
}
