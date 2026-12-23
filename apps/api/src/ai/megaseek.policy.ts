import { BadRequestException, ServiceUnavailableException } from "@nestjs/common";
import {
  AI_EXTENDED_TASKS,
  AI_SCOPED_TASKS,
  MEGASEEK_BACKGROUND_DEGRADE_RATIO,
  MEGASEEK_BACKGROUND_RPM_LIMIT,
  MEGASEEK_DAILY_GROUP,
  MEGASEEK_DAILY_TOKEN_LIMIT,
  MEGASEEK_MAX_CONCURRENCY,
  MEGASEEK_MAX_OUTPUT_TOKENS,
  MEGASEEK_MODEL,
  MEGASEEK_RPM_LIMIT,
  ZHIPU_MAX_IMAGES_PER_REQUEST,
  extendedAiScopesEnabled,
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
    rpmLimit: MEGASEEK_RPM_LIMIT,
    backgroundRpmLimit: MEGASEEK_BACKGROUND_RPM_LIMIT,
    maxConcurrency: MEGASEEK_MAX_CONCURRENCY,
    backgroundDegradeThresholdRatio: MEGASEEK_BACKGROUND_DEGRADE_RATIO,
    maxOutputTokens: MEGASEEK_MAX_OUTPUT_TOKENS,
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
 */
export function normalizeAiRequest<
  T extends {
    task: AiTask;
    messages: { role: "system" | "user" | "assistant"; content: string }[];
    maxTokens: number;
    imageUrls?: string[];
    purpose?: AiPurpose;
  },
>(request: T): T {
  assertAiScope(request.task, request.purpose);
  if ((request.imageUrls?.length ?? 0) > ZHIPU_MAX_IMAGES_PER_REQUEST)
    throw new BadRequestException("一次最多读取两张商品图片");
  const contextChars = request.messages.reduce(
    (n, m) => n + m.content.length,
    0,
  );
  if (request.messages.length > 24 || contextChars > 60_000)
    throw new BadRequestException("上下文过长，请缩短问题或重新开启聊天");

  // Reasoning tokens share max_tokens on deepseek-v4.1-flash; keep generous
  // floors so content is never truncated with finish_reason=length.
  const translationFloor = contextChars <= 1_500 ? 4_096 : 8_192;
  const floor =
    request.task === "translation"
      ? translationFloor
      : request.task === "assistant_chat"
        ? 4_096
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

export function conservativeTextTokenReservation(
  messages: { content: string }[],
  maxTokens: number,
) {
  return Buffer.byteLength(JSON.stringify(messages), "utf8") + maxTokens + 1024;
}
