// AI configuration, single source of truth.
//
// Every AI constant that more than one module needs lives here: the active
// provider ids, the per-provider model definitions, the task lists,
// extended scopes, MegaSeek daily quota/rate limits, and the Zhipu gift
// resource package fallback limits. The catalog, provider registry, router
// and provider policies all read from this file instead of restating their
// own copies.
//
// To add a provider or a model: add the provider id to AI_PROVIDER_IDS and
// its models to AI_MODELS here, then add the provider's runtime spec
// (endpoint, credential env names, request shaping) in
// ai-provider-registry.ts. Nothing else should need a new copy of the
// provider or model names.

// Audit rows store the provider as a plain string; this type only names
// the providers the code can still run.
export type AiProvider = "megaseek" | "zhipu";
export const AI_PROVIDER_IDS: readonly AiProvider[] = ["megaseek", "zhipu"];
export const DEFAULT_AI_PROVIDER: AiProvider = "megaseek";
export type AiDataClass = "public_market" | "user_private" | "sensitive_image";
export type AiCostPolicy = "free_only" | "free_first" | "paid_allowed";
export type AiModelCostTier = "free" | "promotion" | "unknown" | "paid";
export type AiInputModality = "text" | "image";
export type AiModelDefinition = {
  provider: AiProvider;
  id: string;
  role: string;
  costTier: AiModelCostTier;
  inputModalities: readonly AiInputModality[];
  pricingVerifiedAt?: string;
};

export const MEGASEEK_MODEL = "deepseek-v4.1-flash";
export const ZHIPU_MODEL = "glm-5.3-flash";

export const AI_MODELS: readonly AiModelDefinition[] = [
  {
    provider: "megaseek",
    id: MEGASEEK_MODEL,
    role: "商品分析、日中翻译与聊天",
    costTier: "free",
    inputModalities: ["text"],
  },
  {
    provider: "zhipu",
    id: ZHIPU_MODEL,
    role: "商品读取、日中翻译与聊天（回退/视觉）",
    costTier: "promotion",
    inputModalities: ["text", "image"],
  },
];

export type AiTask =
  | "bulk_filter"
  | "translation"
  | "classification"
  | "image_analysis"
  | "seller_analysis"
  | "bundle_negotiation"
  | "complex_analysis"
  | "cross_validation"
  | "market_analysis"
  | "crawler_diagnosis"
  | "logistics_analysis"
  | "assistant_chat";

export const AI_TASKS: readonly AiTask[] = [
  "bulk_filter",
  "translation",
  "classification",
  "image_analysis",
  "seller_analysis",
  "bundle_negotiation",
  "complex_analysis",
  "cross_validation",
  "market_analysis",
  "crawler_diagnosis",
  "logistics_analysis",
  "assistant_chat",
];

export const AI_ROUTE_REVISION = "megaseek-primary-20261223-v1";

// Bulk / standard tasks served by default on MegaSeek (and Zhipu fallback).
export const AI_SCOPED_TASKS: readonly AiTask[] = [
  "bulk_filter",
  "translation",
  "classification",
  "image_analysis",
  "complex_analysis",
  "cross_validation",
  "market_analysis",
  "crawler_diagnosis",
  "logistics_analysis",
  "assistant_chat",
];
// Scoped tasks that additionally participate in product_reading / product AI.
export const AI_PRODUCT_READING_TASKS: readonly AiTask[] = [
  "bulk_filter",
  "complex_analysis",
  "image_analysis",
  "classification",
  "market_analysis",
  "cross_validation",
  "logistics_analysis",
];
// Extended high-value scopes (seller analysis, bundle negotiation). Enabled
// by default under MegaSeek; operators may set AI_EXTENDED_SCOPES_ENABLED=false
// to disable them (for example when falling back to a constrained Zhipu quota).
export const AI_EXTENDED_TASKS: readonly AiTask[] = [
  "seller_analysis",
  "bundle_negotiation",
];

// Routing tiers. Bulk work is the standard scoped set above; high-value work
// is the extended scopes (kept disjoint from bulk).
export type AiTaskTier = "bulk" | "high_value";
export const AI_BULK_TASKS: readonly AiTask[] = AI_SCOPED_TASKS;
export const AI_HIGH_VALUE_TASKS: readonly AiTask[] = AI_EXTENDED_TASKS;

export function extendedAiScopesEnabled() {
  const value = process.env.AI_EXTENDED_SCOPES_ENABLED?.trim().toLowerCase();
  if (value === "false" || value === "0") return false;
  return true;
}

// MegaSeek free tier limits (verified: 10 RPM, 3 concurrency, 100M tokens/day UTC reset).
export const MEGASEEK_DAILY_GROUP = "megaseek-daily";
export const MEGASEEK_DAILY_TOKEN_LIMIT = 100_000_000;
export const MEGASEEK_HARD_RPM_LIMIT = 10;
export const MEGASEEK_RPM_LIMIT = 9;
export const MEGASEEK_IDLE_TOTAL_RPM_LIMIT = 9.5;
export const MEGASEEK_BACKGROUND_RPM_LIMIT = 8;
export const MEGASEEK_DEGRADED_BACKGROUND_RPM_LIMIT = 3;
export const MEGASEEK_IDLE_REALTIME_RESERVE = 1;
export const MEGASEEK_REALTIME_IDLE_WINDOW_MS = 30_000;
export const MEGASEEK_MAX_CONCURRENCY = 3;
export const MEGASEEK_BACKGROUND_MAX_CONCURRENCY = 2;
export const MEGASEEK_IDLE_SLOT_BORROW_IDLE_MS = 60_000;
export const MEGASEEK_IDLE_SLOT_BORROW_STARTUP_WARMUP_MS = 10_000;
export const MEGASEEK_IDLE_SLOT_BORROW_429_COOLDOWN_MS = 15 * 60_000;
export const MEGASEEK_IDLE_SLOT_BORROW_429_SHORT_COOLDOWN_MS = 2 * 60_000;
export const MEGASEEK_IDLE_SLOT_BORROW_429_PROBE_CLEAN_STREAK = 3;
export const MEGASEEK_IDLE_SLOT_BORROW_429_FULL_CLEAN_STREAK = 6;
export const MEGASEEK_IDLE_SLOT_BORROW_429_PROBE_BG_RPM = 7;
export const MEGASEEK_IDLE_SLOT_BORROW_429_PROBE_MIN_SPACING_MS = 8_000;
export const MEGASEEK_DISPATCH_MIN_SPACING_MS = 4_500;
export const MEGASEEK_CONCURRENCY_RAMP_STAGGER_MS = 10_000;
export const MEGASEEK_CONCURRENCY_CAP_HOLD_MS = 90 * 60_000;
// R30: cap escalated hold at 135m (1.5x base). Provider state changes fast;
// a 240m lock at conc2 after one probe 429 costs far more than the probe
// risk, and re-probing is already gated by the 30m clean window.
// Roll back via AI_CONCURRENCY_CAP_MAX_HOLD_MS=14400000.
export const MEGASEEK_CONCURRENCY_CAP_MAX_HOLD_MS = 135 * 60_000;
export const MEGASEEK_CONCURRENCY_CAP_CLEAN_PROBE_MS = 30 * 60_000;
export const MEGASEEK_TPM_PACING_BUDGET_PER_MIN = 85_000;
export const MEGASEEK_ADMISSION_CLEAN_WINDOW_MS = 30_000;
export const MEGASEEK_ADMISSION_CLEAN_SUCCESSES_PER_STEP = 2;
export const MEGASEEK_DEGRADED_BACKGROUND_MAX_CONCURRENCY = 1;
export const MEGASEEK_BACKGROUND_DEGRADE_RATIO = 0.8;
export const MEGASEEK_BACKGROUND_STOP_RATIO = 0.95;
export const MEGASEEK_MAX_OUTPUT_TOKENS = 16_384;
export const MEGASEEK_MAX_CONTEXT_CHARS = 180_000;
// R41: provider TPM line fell to ~31k, pacing admits ~1.6 req/min, queue
// wait p95 hit the old 90s budget cap and batches split before dispatch
// (split15m 0.26, queueDeadlineTimeouts 6/28). 150s lets the pacing queue
// drain without split waste; total ceiling 330s still bounds queue+exec.
// Roll back via AI_GATEWAY_QUEUE_BUDGET_MS=90000.
// R44: budget recovering (36.4k) but pacing interval still ~26s; deep
// queue wait p95 145s sat on the 150s cap with queueDeadlineTimeouts
// 4/15m splitting batches pre-dispatch. 180s clears the pacing queue;
// 180s queue + ~119s avg execution budget stays under the 330s ceiling.
// Roll back via AI_GATEWAY_QUEUE_BUDGET_MS=150000.
// R45: budget recovering (41.8k->55.3k probe steps) but queue wait p95
// 174s still sat on the 180s cap; queue-deadline splits (3/15m) counted
// their items as failed, pinning window sr ~0.993 under the tier2 0.997
// gate. 210s queue + ~116s avg execution budget fits the 330s ceiling
// (queue is still clamped to ceiling-execution per batch).
// Roll back via AI_GATEWAY_QUEUE_BUDGET_MS=180000.
export const MEGASEEK_GATEWAY_QUEUE_BUDGET_MS = 210_000;
export const MEGASEEK_GATEWAY_REALTIME_QUEUE_BUDGET_MS = 15_000;
export const MEGASEEK_GATEWAY_EXECUTION_HEADROOM_MS = 15_000;
export const MEGASEEK_GATEWAY_TOTAL_DEADLINE_CEILING_MS = 330_000;

/**
 * Resolves the configured MegaSeek background RPM cap (default 8, bounded to
 * [1, MEGASEEK_RPM_LIMIT - 1] so realtime always retains >=1 RPM inside total 9
 * and >=2 RPM below the provider's 10 RPM hard ceiling). Roll back via
 * AI_BACKGROUND_RPM_LIMIT=7.
 */
export function megaseekBackgroundRpmLimit(
  env: Record<string, string | undefined> = process.env,
): number {
  const ceiling = Math.max(1, MEGASEEK_RPM_LIMIT - 1);
  const parsed = Number(env.AI_BACKGROUND_RPM_LIMIT);
  if (!Number.isFinite(parsed)) return Math.min(MEGASEEK_BACKGROUND_RPM_LIMIT, ceiling);
  return Math.max(1, Math.min(ceiling, Math.floor(parsed)));
}

// Zhipu gift resource package (zhipu-gift-20261009, kept for switchable fallback).
// The code clamps operator settings to these ceilings; the package expiry can
// only move earlier.
export const ZHIPU_GIFT_GROUP = "zhipu-gift-20261009";
export const ZHIPU_GIFT_TOKEN_LIMIT = 14_000_000;
export const ZHIPU_GIFT_DAILY_TOKEN_LIMIT = 200_000;
export const ZHIPU_GIFT_EXPIRES_AT = "2026-11-09T14:35:56+08:00";
export const ZHIPU_GIFT_ALLOWED_USES: readonly string[] = [
  "商品读取",
  "商品翻译",
  "AI 聊天",
];
export const ZHIPU_MAX_IMAGES_PER_REQUEST = 2;
