// K08: Unified Micro-Batch (Fresh Arrivals) & Stock Batch Planner,
// Trailing-Negation / Model-Code Protection, Surge/Preemption Policy & Per-Group Telemetry.
//
// Shared across workers/crawlers and apps/api so title translation, detail translation,
// idle filler, and backfill follow one deterministic batching contract and K19 rollout switches.

export type UnifiedBatchTaskKind =
  | "title"
  | "detail"
  | "enrichment"
  | "duplicate"
  | "matching";

export type BatchLanguageBucket = "ja" | "zh" | "en" | "mixed";
export type BatchLengthTier = "short" | "medium" | "long" | "ultra_long";
export type BatchRiskTier = "high" | "normal";
export type BatchDeadlineBucket = "immediate" | "fresh_micro" | "backlog";

export type BatchTierSpec = {
  realtimeTiers: readonly number[];
  backlogTiers: readonly number[];
  defaultRealtime: number;
  defaultBacklog: number;
  sealWindowMs: number;
  shortMaxChars: number;
  mediumMaxChars: number;
  longMaxChars: number;
  defaultMaxBatchChars: number;
};

export const UNIFIED_BATCH_TIER_SPECS: Record<
  UnifiedBatchTaskKind,
  BatchTierSpec
> = {
  title: {
    realtimeTiers: [1, 3, 8],
    backlogTiers: [15, 30, 50],
    defaultRealtime: 3,
    defaultBacklog: 30,
    sealWindowMs: 120_000,
    shortMaxChars: 60,
    mediumMaxChars: 160,
    longMaxChars: 320,
    defaultMaxBatchChars: 12_000,
  },
  detail: {
    realtimeTiers: [1, 3, 4],
    backlogTiers: [1, 3, 4, 8, 12],
    defaultRealtime: 3,
    defaultBacklog: 8,
    sealWindowMs: 180_000,
    shortMaxChars: 600,
    mediumMaxChars: 2_200,
    longMaxChars: 4_500,
    defaultMaxBatchChars: 16_000,
  },
  enrichment: {
    realtimeTiers: [1, 3, 4],
    backlogTiers: [4, 8, 12, 24, 30],
    defaultRealtime: 3,
    defaultBacklog: 8,
    sealWindowMs: 180_000,
    shortMaxChars: 600,
    mediumMaxChars: 2_200,
    longMaxChars: 4_500,
    defaultMaxBatchChars: 32_000,
  },
  duplicate: {
    realtimeTiers: [1, 2],
    backlogTiers: [2, 4, 6],
    defaultRealtime: 2,
    defaultBacklog: 6,
    sealWindowMs: 180_000,
    shortMaxChars: 800,
    mediumMaxChars: 2_400,
    longMaxChars: 6_000,
    defaultMaxBatchChars: 24_000,
  },
  matching: {
    realtimeTiers: [1, 2],
    backlogTiers: [2, 4, 6],
    defaultRealtime: 2,
    defaultBacklog: 6,
    sealWindowMs: 180_000,
    shortMaxChars: 800,
    mediumMaxChars: 2_400,
    longMaxChars: 6_000,
    defaultMaxBatchChars: 24_000,
  },
};

export type UnifiedBatcherConfig = {
  enabled: boolean;
  shadowMode: boolean;
  titleRealtimeBatchSize: number;
  titleBacklogBatchSize: number;
  detailRealtimeBatchSize: number;
  detailBacklogBatchSize: number;
  freshWindowMs: number;
  urgentAuctionWindowMs: number;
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

function parseTierEnv(
  env: Record<string, string | undefined>,
  name: string,
  allowed: readonly number[],
  fallback: number,
): number {
  const parsed = Number(env[name]);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  const rounded = Math.floor(parsed);
  if (allowed.includes(rounded)) return rounded;
  // Clamp to valid [min, max] range if operator passed a custom bounded size.
  const min = Math.min(...allowed);
  const max = Math.max(...allowed);
  return Math.max(min, Math.min(max, rounded));
}

export function unifiedBatcherConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): UnifiedBatcherConfig {
  return {
    enabled: parseBoolEnv(env, "AI_UNIFIED_BATCHER_ENABLED", true),
    shadowMode: parseBoolEnv(env, "AI_UNIFIED_BATCHER_SHADOW", false),
    titleRealtimeBatchSize: parseTierEnv(
      env,
      "TITLE_TRANSLATION_REALTIME_BATCH_SIZE",
      UNIFIED_BATCH_TIER_SPECS.title.realtimeTiers,
      UNIFIED_BATCH_TIER_SPECS.title.defaultRealtime,
    ),
    titleBacklogBatchSize: parseTierEnv(
      env,
      "TITLE_TRANSLATION_BACKLOG_BATCH_SIZE",
      UNIFIED_BATCH_TIER_SPECS.title.backlogTiers,
      UNIFIED_BATCH_TIER_SPECS.title.defaultBacklog,
    ),
    detailRealtimeBatchSize: parseTierEnv(
      env,
      "DETAIL_TRANSLATION_REALTIME_BATCH_SIZE",
      UNIFIED_BATCH_TIER_SPECS.detail.realtimeTiers,
      UNIFIED_BATCH_TIER_SPECS.detail.defaultRealtime,
    ),
    detailBacklogBatchSize: parseTierEnv(
      env,
      "DETAIL_TRANSLATION_BACKLOG_BATCH_SIZE",
      UNIFIED_BATCH_TIER_SPECS.detail.backlogTiers,
      UNIFIED_BATCH_TIER_SPECS.detail.defaultBacklog,
    ),
    freshWindowMs: Math.max(
      60_000,
      Number.isFinite(Number(env.AI_FRESH_ARRIVAL_WINDOW_MS))
        ? Math.floor(Number(env.AI_FRESH_ARRIVAL_WINDOW_MS))
        : 15 * 60_000,
    ),
    urgentAuctionWindowMs: Math.max(
      60_000,
      Number.isFinite(Number(env.AI_URGENT_AUCTION_WINDOW_MS))
        ? Math.floor(Number(env.AI_URGENT_AUCTION_WINDOW_MS))
        : 30 * 60_000,
    ),
  };
}

export function detectTextLanguage(text: string): BatchLanguageBucket {
  const normalized = text.normalize("NFKC").trim();
  if (!normalized) return "mixed";
  const hasKana = /[\u3040-\u30ff\u31f0-\u31ff]/u.test(normalized);
  const hasCjk = /[\u4e00-\u9fff]/u.test(normalized);
  const hasLatin = /[A-Za-z]{2,}/.test(normalized);
  if (hasKana) return "ja";
  if (hasCjk && !hasLatin) return "zh";
  if (hasLatin && !hasCjk) return "en";
  return "mixed";
}

export function classifyLengthTier(
  task: UnifiedBatchTaskKind,
  charLength: number,
): BatchLengthTier {
  const spec = UNIFIED_BATCH_TIER_SPECS[task];
  if (charLength <= spec.shortMaxChars) return "short";
  if (charLength <= spec.mediumMaxChars) return "medium";
  if (charLength <= spec.longMaxChars) return "long";
  return "ultra_long";
}

const HIGH_RISK_PATTERNS: ReadonlyArray<{ code: string; pattern: RegExp }> = [
  { code: "box_only", pattern: /(?:外箱のみ|空箱|箱のみ(?!\s*(?:傷|キズ|スレ|破れ|痛み|イタミ|汚れ|凹み|ダメージ)))/u },
  { code: "main_body_missing", pattern: /(?:本体なし|本体無し|中身なし|中身無し|ベルト本体なし)/u },
  { code: "parts_only", pattern: /(?:パーツのみ|部品のみ|説明書のみ|取説のみ|ベルト帯のみ|台座のみ)/u },
  { code: "junk", pattern: /(?:ジャンク|故障|動作不良|不動|破損)/u },
  { code: "untested", pattern: /(?:動作未確認|通電未確認|作動未確認|未チェック)/u },
  { code: "no_split_sale", pattern: /(?:バラ売り不可|ばら売り不可|バラ不可|単品不可)/u },
  { code: "select_one", pattern: /(?:どれか\s*[1１]\s*[点個つ]|お好きな\s*[1１]\s*[点個つ]|ランダム\s*[1１]\s*[点個]|任选其一|任选[1一][个件]|選べる)/u },
  { code: "pickup_only", pattern: /(?:引取限定|引き取り限定|直接引取|直接引き取り限定|手渡し限定|発送不可)/u },
  { code: "cod_shipping", pattern: /(?:着払い|送料別|購入者負担)/u },
  { code: "trailing_negation", pattern: /(?:のみ|だけ|なし|無し|欠品|不可|以外|ではありません)\s*[）)】』」!！。.\s]*$/u },
];

export function detectRiskTier(text: string): {
  tier: BatchRiskTier;
  signals: string[];
  hasTrailingNegation: boolean;
} {
  const normalized = text.normalize("NFKC").trim();
  const signals: string[] = [];
  for (const rule of HIGH_RISK_PATTERNS) {
    if (rule.pattern.test(normalized)) signals.push(rule.code);
  }
  const hasTrailingNegation = signals.includes("trailing_negation");
  return {
    tier: signals.length > 0 ? "high" : "normal",
    signals,
    hasTrailingNegation,
  };
}

export type ProtectedTokens = {
  modelCodes: string[];
  trailingNegations: string[];
  quantities: string[];
};

const MODEL_CODE_RE =
  /\b(?:CSM|DX|CSG|SHF|S\.?H\.?\s*Figuarts|S\.?I\.?C\.?|ver\.?\s*\d+(?:\.\d+)?|JAN[:：\s]*\d{8,13}|\d{13})\b|真骨[彫雕](?:製法)?/giu;

const NEGATION_CLAUSE_CHECKS: ReadonlyArray<{
  code: string;
  sourceRe: RegExp;
  zhEquivalentRe: RegExp;
}> = [
  {
    code: "box_only",
    sourceRe: /(?:外箱のみ|空箱|箱のみ(?!\s*(?:傷|キズ|スレ|破れ|痛み|イタミ|汚れ|凹み|ダメージ)))/u,
    zhEquivalentRe: /(?:仅(?:售|含)?(?:外)?盒|只有(?:外)?盒|空盒|仅箱|空箱|箱のみ)/u,
  },
  {
    code: "main_body_missing",
    sourceRe: /(?:本体なし|本体無し|中身なし|中身無し)/u,
    zhEquivalentRe: /(?:无本体|不含本体|没有本体|缺本体|无主体|不含主体|本体なし)/u,
  },
  {
    code: "parts_only",
    sourceRe: /(?:パーツのみ|部品のみ|説明書のみ|取説のみ)/u,
    zhEquivalentRe: /(?:仅(?:含|售)?(?:配件|零件|部件|说明书)|只有(?:配件|零件|说明书)|パーツのみ|部品のみ)/u,
  },
  {
    code: "no_split_sale",
    sourceRe: /(?:バラ売り不可|ばら売り不可|バラ不可)/u,
    zhEquivalentRe: /(?:不可拆卖|不拆卖|不单卖|不可单卖|不拆分|不可散卖|バラ売り不可)/u,
  },
  {
    code: "untested",
    sourceRe: /(?:動作未確認|通電未確認|作動未確認)/u,
    zhEquivalentRe: /(?:未(?:确认|测试|验证)(?:功能|通电|运作|动作|工作)|未测|動作未確認)/u,
  },
  {
    code: "junk",
    sourceRe: /(?:ジャンク(?!\s*(?:では|じゃ)(?:ありません|ない)))/u,
    zhEquivalentRe: /(?:垃圾|报废|故障|残次|坏件|废品|junk|ジャンク)/iu,
  },
  {
    code: "pickup_only",
    sourceRe: /(?:引取限定|直接引き取り限定|直接引取|手渡し限定|発送不可)/u,
    zhEquivalentRe: /(?:仅限自提|限自提|仅自取|当面交易|面交|不发货|无法发货|引取限定)/u,
  },
  {
    code: "trailing_only",
    sourceRe: /(?:のみ|だけ)\s*[）)】』」!！。.\s]*$/u,
    zhEquivalentRe: /(?:仅|只有|单卖|单独|只含|仅售|のみ)/u,
  },
  {
    code: "trailing_missing",
    sourceRe: /(?:なし|無し|欠品)\s*[）)】』」!！。.\s]*$/u,
    zhEquivalentRe: /(?:无|没有|不含|缺|缺失|欠品|なし)/u,
  },
];

export function extractProtectedCriticalTokens(text: string): ProtectedTokens {
  const normalized = text.normalize("NFKC");
  const modelCodes = [
    ...new Set(
      [...normalized.matchAll(MODEL_CODE_RE)].map((m) => m[0].trim()),
    ),
  ];
  const trailingNegations = NEGATION_CLAUSE_CHECKS.filter((check) =>
    check.sourceRe.test(normalized),
  ).map((check) => check.code);
  const quantities = [
    ...new Set(
      [
        ...normalized.matchAll(
          /\d{1,4}\s*(?:点|個|个|体|枚|本|箱|セット|台|種)/gu,
        ),
      ].map((m) => m[0].replace(/\s+/g, "")),
    ),
  ];
  return { modelCodes, trailingNegations, quantities };
}

export function verifyProtectedTokensPreserved(
  source: string,
  translated: string,
): {
  ok: boolean;
  missingModelCodes: string[];
  missingTrailingNegations: string[];
  missingQuantities: string[];
} {
  const srcNorm = source.normalize("NFKC");
  const dstNorm = translated.normalize("NFKC");
  const dstLower = dstNorm.toLowerCase();
  const tokens = extractProtectedCriticalTokens(srcNorm);

  const missingModelCodes = tokens.modelCodes.filter((code) => {
    const lc = code.toLowerCase().replace(/\s+/g, "");
    if (lc.includes("真骨")) {
      return !/真骨[彫雕]|shinkocchou/i.test(dstNorm);
    }
    if (lc.startsWith("s.h.") || lc === "shfiguarts") {
      return !/(?:s\.?\s*h\.?\s*figuarts|\bshf\b)/i.test(dstNorm);
    }
    if (lc.startsWith("s.i.c")) {
      return !/s\.?\s*i\.?\s*c/i.test(dstNorm);
    }
    if (lc.startsWith("jan")) {
      const digits = code.replace(/\D+/g, "");
      return digits.length > 0 && !dstNorm.includes(digits);
    }
    return !dstLower.replace(/\s+/g, "").includes(lc);
  });

  const missingTrailingNegations: string[] = [];
  for (const check of NEGATION_CLAUSE_CHECKS) {
    if (check.sourceRe.test(srcNorm) && !check.zhEquivalentRe.test(dstNorm)) {
      missingTrailingNegations.push(check.code);
    }
  }

  const dstDigits = new Set(
    (dstNorm.match(/\d+/g) ?? []).map((entry) => entry),
  );
  const missingQuantities = tokens.quantities.filter((qty) => {
    const num = qty.match(/\d+/)?.[0];
    return Boolean(num && !dstDigits.has(num));
  });

  return {
    ok:
      missingModelCodes.length === 0 &&
      missingTrailingNegations.length === 0 &&
      missingQuantities.length === 0,
    missingModelCodes,
    missingTrailingNegations,
    missingQuantities,
  };
}

const BOILERPLATE_LINE_PATTERNS: readonly RegExp[] = [
  /^[=＝\-ー_~〜★☆◆◇■□●○※・\s]{4,}$/u,
  /^(?:ご覧いただき(?:誠に)?ありがとうございます|閲覧いただきありがとうございます|プロフィール(?:を)?(?:必ず)?(?:お読み|ご確認|必読)|即購入\s*(?:OK|可|大歓迎)|コメントなし(?:で)?即購入|値下げ交渉(?:は)?ご遠慮|神経質な方(?:は)?ご遠慮|ノークレーム[・\s]*ノーリターン|NC\s*\/?\s*NR|3Nでお願い|ペット(?:はおりません|なし)|喫煙者(?:はおりません|なし)|タバコ(?:は吸いません|なし)|他にも(?:多数)?出品|よろしくお願(?:い)?(?:いたします|します)|検索用[:：]?)/iu,
];

const RISK_SENTENCE_RE =
  /(?:箱のみ|空箱|本体なし|本体無し|パーツのみ|部品のみ|説明書のみ|欠品|なし|無し|ジャンク|故障|破損|動作未確認|動作確認|通電|傷|キズ|汚れ|剥がれ|ヤケ|バラ売り|どれか|ランダム|選べ|着払い|送料|引取|引き取り|手渡し|発送不可|初版|再販|再版|真骨|CSM|DX|画像|写真)/u;

export type PrunedDetailText = {
  text: string;
  originalChars: number;
  prunedChars: number;
  strippedBoilerplate: boolean;
  truncated: boolean;
  preservedTrailingNegation: boolean;
  incompleteRiskEvidence: boolean;
};

/**
 * Strips marketplace boilerplate / promotional ads first. If the remaining
 * description still exceeds `maxChars`, retains:
 *   1) Head segment
 *   2) Risk/negation sentences WITH surrounding context (never cutting off the
 *      object of a negation!)
 *   3) Tail segment (so trailing "※箱のみ／本体なし" is preserved)
 * Marks `incompleteRiskEvidence: true` whenever any risk-bearing text had to
 * be dropped, per §6.3.
 */
export function pruneDetailTextForBatch(
  rawText: string,
  maxChars = 1_800,
): PrunedDetailText {
  const original = rawText.normalize("NFKC").trim();
  if (!original) {
    return {
      text: "",
      originalChars: 0,
      prunedChars: 0,
      strippedBoilerplate: false,
      truncated: false,
      preservedTrailingNegation: true,
      incompleteRiskEvidence: false,
    };
  }

  const lines = original
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const keptLines: string[] = [];
  let strippedBoilerplate = false;
  for (const line of lines) {
    if (
      !RISK_SENTENCE_RE.test(line) &&
      BOILERPLATE_LINE_PATTERNS.some((pattern) => pattern.test(line))
    ) {
      strippedBoilerplate = true;
      continue;
    }
    keptLines.push(line);
  }

  const cleaned = (keptLines.length > 0 ? keptLines : lines).join("\n");
  const safeMax = Math.max(240, Math.floor(maxChars));
  if (cleaned.length <= safeMax) {
    return {
      text: cleaned,
      originalChars: original.length,
      prunedChars: cleaned.length,
      strippedBoilerplate,
      truncated: false,
      preservedTrailingNegation: true,
      incompleteRiskEvidence: false,
    };
  }

  const headBudget = Math.floor(safeMax * 0.36);
  const tailBudget = Math.floor(safeMax * 0.28);
  const middleBudget = Math.max(0, safeMax - headBudget - tailBudget - 16);

  const head = cleaned.slice(0, headBudget).trimEnd();
  const tail = cleaned.slice(cleaned.length - tailBudget).trimStart();
  const middleSource = cleaned.slice(headBudget, cleaned.length - tailBudget);

  // Split middle into clauses/sentences and retain risk-bearing ones with their
  // immediately preceding clause so negation objects are preserved intact.
  const segments = middleSource
    .split(/(?<=[。！？\n])/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  const riskBlocks: string[] = [];
  let usedMiddle = 0;
  let droppedRiskSegment = false;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (!RISK_SENTENCE_RE.test(seg)) continue;
    const prev =
      i > 0 && !RISK_SENTENCE_RE.test(segments[i - 1]!)
        ? segments[i - 1]!.slice(-60)
        : "";
    const block = prev ? `${prev}${seg}` : seg;
    if (usedMiddle + block.length + 1 <= middleBudget) {
      riskBlocks.push(block);
      usedMiddle += block.length + 1;
    } else {
      droppedRiskSegment = true;
    }
  }

  const assembledParts = [head];
  if (riskBlocks.length > 0) {
    assembledParts.push(riskBlocks.join("\n"));
  }
  assembledParts.push(tail);
  const assembled = assembledParts.join("\n...\n");

  const sourceTokens = extractProtectedCriticalTokens(original);
  const preservedTrailingNegation = sourceTokens.trailingNegations.every(
    (code) => {
      const check = NEGATION_CLAUSE_CHECKS.find((c) => c.code === code);
      return check ? check.sourceRe.test(assembled) : true;
    },
  );

  return {
    text: assembled,
    originalChars: original.length,
    prunedChars: assembled.length,
    strippedBoilerplate,
    truncated: true,
    preservedTrailingNegation,
    incompleteRiskEvidence: droppedRiskSegment || !preservedTrailingNegation,
  };
}

export function classifyDeadlineBucket(input: {
  detectedAt?: Date | string | null;
  auctionEndAt?: Date | string | null;
  priorityHint?: "realtime" | "high" | "background";
  riskTier?: BatchRiskTier;
  nowMs?: number;
  config?: UnifiedBatcherConfig;
}): BatchDeadlineBucket {
  if (input.priorityHint === "realtime") return "immediate";
  const nowMs = input.nowMs ?? Date.now();
  const cfg = input.config ?? unifiedBatcherConfigFromEnv();

  const endMs =
    input.auctionEndAt instanceof Date
      ? input.auctionEndAt.getTime()
      : typeof input.auctionEndAt === "string"
        ? Date.parse(input.auctionEndAt)
        : Number.NaN;
  if (
    Number.isFinite(endMs) &&
    endMs > nowMs &&
    endMs - nowMs <= cfg.urgentAuctionWindowMs
  ) {
    return "immediate";
  }

  const detectedMs =
    input.detectedAt instanceof Date
      ? input.detectedAt.getTime()
      : typeof input.detectedAt === "string"
        ? Date.parse(input.detectedAt)
        : Number.NaN;
  const isFresh =
    input.priorityHint === "high" ||
    (Number.isFinite(detectedMs) &&
      nowMs - detectedMs <= cfg.freshWindowMs);

  if (isFresh) {
    return input.riskTier === "high" ? "immediate" : "fresh_micro";
  }
  return "backlog";
}

export type SurgeState = "normal" | "elevated_wave" | "spike_surge";

export type SurgePolicyDecision = {
  state: SurgeState;
  foregroundPreempted: boolean;
  pauseBacklog: boolean;
  pauseDeepAnalysis: boolean;
  freshTitleMaxBatch: number;
  freshDetailMaxBatch: number;
  estimatedTitleRequests: number;
  estimatedDetailRequests: number;
  estimatedDelaySeconds: number;
  publicDelayNoticeZh: string | null;
  reason: string;
};

/**
 * Models §2 surge & foreground-preemption rules:
 * - Foreground active -> immediately yield/pause background backlog.
 * - 90-item wave (50..199 fresh items) -> pack safe short fresh titles up to 30
 *   (3 reqs) and details up to 8 (12 reqs), pause backlog & defer deep analysis.
 * - 300-item spike (>=200 fresh items) -> pause backlog immediately, publish
 *   explicit queue delay (e.g. 48 reqs / 7 RPM ≈ 6.9 min, never falsely promise 5 min).
 */
export function evaluateSurgeAndPreemption(input: {
  freshPendingCount: number;
  foregroundActive?: boolean;
  foregroundPendingCount?: number;
  backgroundRpm?: number;
  config?: UnifiedBatcherConfig;
}): SurgePolicyDecision {
  const cfg = input.config ?? unifiedBatcherConfigFromEnv();
  const fresh = Math.max(0, Math.floor(input.freshPendingCount));
  const bgRpm = Math.max(1, input.backgroundRpm ?? 7);
  const foregroundPreempted =
    Boolean(input.foregroundActive) ||
    (input.foregroundPendingCount ?? 0) > 0;

  if (fresh >= 200) {
    const titleReqs = Math.ceil(fresh / 30);
    const detailReqs = Math.ceil(fresh / 8);
    const totalReqs = titleReqs + detailReqs;
    const estimatedDelaySeconds = Math.ceil((totalReqs / bgRpm) * 60);
    const minutes = (estimatedDelaySeconds / 60).toFixed(1);
    return {
      state: "spike_surge",
      foregroundPreempted,
      pauseBacklog: true,
      pauseDeepAnalysis: true,
      freshTitleMaxBatch: 30,
      freshDetailMaxBatch: 8,
      estimatedTitleRequests: titleReqs,
      estimatedDetailRequests: detailReqs,
      estimatedDelaySeconds,
      publicDelayNoticeZh: `新货波峰（${fresh} 件）排队中，已暂停存量回填，预计基础翻译队列约需 ${minutes} 分钟（不含模型耗时）`,
      reason: foregroundPreempted
        ? "spike_surge_and_foreground_preempted"
        : "spike_surge_pause_backlog",
    };
  }

  if (fresh >= 50) {
    const titleReqs = Math.ceil(fresh / 30);
    const detailReqs = Math.ceil(fresh / 8);
    const totalReqs = titleReqs + detailReqs;
    const estimatedDelaySeconds = Math.ceil((totalReqs / bgRpm) * 60);
    const minutes = (estimatedDelaySeconds / 60).toFixed(1);
    return {
      state: "elevated_wave",
      foregroundPreempted,
      pauseBacklog: true,
      pauseDeepAnalysis: true,
      freshTitleMaxBatch: 30,
      freshDetailMaxBatch: 8,
      estimatedTitleRequests: titleReqs,
      estimatedDetailRequests: detailReqs,
      estimatedDelaySeconds,
      publicDelayNoticeZh: `新货波次（${fresh} 件）优先处理中，已暂缓存量与深读，预计约 ${minutes} 分钟消化`,
      reason: foregroundPreempted
        ? "elevated_wave_and_foreground_preempted"
        : "elevated_wave_defer_deep_and_backlog",
    };
  }

  const titleReqs = fresh > 0 ? Math.ceil(fresh / cfg.titleRealtimeBatchSize) : 0;
  const detailReqs =
    fresh > 0 ? Math.ceil(fresh / cfg.detailRealtimeBatchSize) : 0;
  return {
    state: "normal",
    foregroundPreempted,
    pauseBacklog: foregroundPreempted,
    pauseDeepAnalysis: foregroundPreempted,
    freshTitleMaxBatch: cfg.titleRealtimeBatchSize,
    freshDetailMaxBatch: cfg.detailRealtimeBatchSize,
    estimatedTitleRequests: titleReqs,
    estimatedDetailRequests: detailReqs,
    estimatedDelaySeconds: 0,
    publicDelayNoticeZh: foregroundPreempted
      ? "前台实时请求优先执行中，存量批处理已自动让道"
      : null,
    reason: foregroundPreempted ? "foreground_preempted" : "normal",
  };
}

export type BatchableItem<T> = {
  id: string;
  text: string;
  payload: T;
  detectedAt?: Date | string | null;
  auctionEndAt?: Date | string | null;
  priorityHint?: "realtime" | "high" | "background";
  sourceKey?: string;
  alreadyCached?: boolean;
};

export type PlannedBatch<T> = {
  batchId: string;
  groupKey: string;
  task: UnifiedBatchTaskKind;
  deadlineBucket: BatchDeadlineBucket;
  language: BatchLanguageBucket;
  lengthTier: BatchLengthTier;
  riskTier: BatchRiskTier;
  priority: "realtime" | "high" | "background";
  targetBatchSize: number;
  estimatedChars: number;
  isolatedUltraLong: boolean;
  items: Array<
    BatchableItem<T> & {
      riskSignals: string[];
      hasTrailingNegation: boolean;
      pruned?: PrunedDetailText;
    }
  >;
};

export type UnifiedBatchPlanOptions = {
  task: UnifiedBatchTaskKind;
  nowMs?: number;
  foregroundActive?: boolean;
  foregroundPendingCount?: number;
  freshPendingCountOverride?: number;
  maxBatchChars?: number;
  realtimeBatchSizeOverride?: number;
  backlogBatchSizeOverride?: number;
  pruneDetailMaxChars?: number;
  config?: UnifiedBatcherConfig;
};

export type UnifiedBatchPlan<T> = {
  batches: PlannedBatch<T>[];
  cachedItems: BatchableItem<T>[];
  deferredBacklogItems: BatchableItem<T>[];
  surgePolicy: SurgePolicyDecision;
  config: UnifiedBatcherConfig;
  summary: {
    totalInput: number;
    cachedSkipped: number;
    plannedItems: number;
    deferredBacklogCount: number;
    batchCount: number;
    isolatedUltraLongCount: number;
  };
};

const DEADLINE_ORDER: Record<BatchDeadlineBucket, number> = {
  immediate: 0,
  fresh_micro: 1,
  backlog: 2,
};

export function planUnifiedBatches<T>(
  items: readonly BatchableItem<T>[],
  options: UnifiedBatchPlanOptions,
): UnifiedBatchPlan<T> {
  const cfg = options.config ?? unifiedBatcherConfigFromEnv();
  const spec = UNIFIED_BATCH_TIER_SPECS[options.task];
  const maxBatchChars = Math.max(
    1_000,
    options.maxBatchChars ?? spec.defaultMaxBatchChars,
  );
  const nowMs = options.nowMs ?? Date.now();

  const cachedItems: BatchableItem<T>[] = [];
  const activeItems: Array<{
    item: BatchableItem<T>;
    language: BatchLanguageBucket;
    lengthTier: BatchLengthTier;
    riskTier: BatchRiskTier;
    riskSignals: string[];
    hasTrailingNegation: boolean;
    deadlineBucket: BatchDeadlineBucket;
    pruned?: PrunedDetailText;
    effectiveChars: number;
  }> = [];

  for (const item of items) {
    if (item.alreadyCached) {
      cachedItems.push(item);
      continue;
    }
    const language = detectTextLanguage(item.text);
    const lengthTier = classifyLengthTier(options.task, item.text.length);
    const risk = detectRiskTier(item.text);
    const deadlineBucket = classifyDeadlineBucket({
      detectedAt: item.detectedAt,
      auctionEndAt: item.auctionEndAt,
      priorityHint: item.priorityHint,
      riskTier: risk.tier,
      nowMs,
      config: cfg,
    });
    const pruned =
      (options.task === "detail" || options.task === "enrichment") &&
      options.pruneDetailMaxChars != null
        ? pruneDetailTextForBatch(item.text, options.pruneDetailMaxChars)
        : undefined;
    activeItems.push({
      item,
      language,
      lengthTier,
      riskTier: risk.tier,
      riskSignals: risk.signals,
      hasTrailingNegation: risk.hasTrailingNegation,
      deadlineBucket,
      pruned,
      effectiveChars: pruned ? pruned.prunedChars : item.text.length,
    });
  }

  const freshCount =
    options.freshPendingCountOverride ??
    activeItems.filter((entry) => entry.deadlineBucket !== "backlog").length;

  const surgePolicy = evaluateSurgeAndPreemption({
    freshPendingCount: freshCount,
    foregroundActive: options.foregroundActive,
    foregroundPendingCount: options.foregroundPendingCount,
    config: cfg,
  });

  const deferredBacklogItems: BatchableItem<T>[] = [];
  const dispatchable: typeof activeItems = [];
  for (const entry of activeItems) {
    if (entry.deadlineBucket === "backlog" && surgePolicy.pauseBacklog) {
      deferredBacklogItems.push(entry.item);
      continue;
    }
    dispatchable.push(entry);
  }

  // Group into homogeneous buckets: deadline x language x lengthTier x riskTier x sourceKey.
  const buckets = new Map<string, typeof dispatchable>();
  for (const entry of dispatchable) {
    const groupKey = [
      options.task,
      entry.deadlineBucket,
      entry.language,
      entry.lengthTier,
      entry.riskTier,
      entry.item.sourceKey ?? "any",
    ].join(":");
    const list = buckets.get(groupKey) ?? [];
    list.push(entry);
    buckets.set(groupKey, list);
  }

  const sortedBucketEntries = [...buckets.entries()].sort(([, a], [, b]) => {
    const headA = a[0]!;
    const headB = b[0]!;
    const deadlineDiff =
      DEADLINE_ORDER[headA.deadlineBucket] -
      DEADLINE_ORDER[headB.deadlineBucket];
    if (deadlineDiff !== 0) return deadlineDiff;
    if (headA.riskTier !== headB.riskTier) {
      return headA.riskTier === "high" ? -1 : 1;
    }
    return b.length - a.length;
  });

  const realtimeCapBase =
    options.realtimeBatchSizeOverride ??
    (options.task === "title"
      ? surgePolicy.freshTitleMaxBatch
      : options.task === "detail"
        ? surgePolicy.freshDetailMaxBatch
        : spec.defaultRealtime);

  const backlogCapBase =
    options.backlogBatchSizeOverride ??
    (options.task === "title"
      ? cfg.titleBacklogBatchSize
      : options.task === "detail"
        ? cfg.detailBacklogBatchSize
        : spec.defaultBacklog);

  const batches: PlannedBatch<T>[] = [];
  let isolatedUltraLongCount = 0;

  for (const [groupKey, groupEntries] of sortedBucketEntries) {
    const sample = groupEntries[0]!;
    const isUltraLong = sample.lengthTier === "ultra_long";

    let targetBatchSize: number;
    if (isUltraLong) {
      // Ultra-long Japanese/detail items are ALWAYS isolated as single-item batches.
      targetBatchSize = 1;
    } else if (sample.deadlineBucket === "immediate") {
      targetBatchSize = 1;
    } else if (sample.deadlineBucket === "fresh_micro") {
      // Realtime / fresh micro-batch: NEVER waits for 30 in normal traffic;
      // only expands during 90/300-item surge waves for normal-risk short items.
      if (
        surgePolicy.state !== "normal" &&
        sample.riskTier === "normal" &&
        sample.lengthTier === "short"
      ) {
        targetBatchSize = realtimeCapBase;
      } else {
        targetBatchSize = Math.min(
          realtimeCapBase,
          options.task === "title" ? 8 : 4,
        );
      }
      if (sample.riskTier === "high") {
        targetBatchSize = Math.min(targetBatchSize, 3);
      }
    } else {
      // Backlog / stock batch: 30/15/50 for title, 8/12 for detail; tighten for high-risk/long.
      targetBatchSize = backlogCapBase;
      if (sample.lengthTier === "long") {
        targetBatchSize = Math.min(
          targetBatchSize,
          options.task === "title" ? 15 : 4,
        );
      }
      if (sample.riskTier === "high") {
        targetBatchSize = Math.min(
          targetBatchSize,
          options.task === "title" ? 15 : 4,
        );
      }
    }

    const priority: "realtime" | "high" | "background" =
      sample.deadlineBucket === "immediate"
        ? "realtime"
        : sample.deadlineBucket === "fresh_micro"
          ? "high"
          : "background";

    let current: typeof groupEntries = [];
    let currentChars = 0;

    const flush = () => {
      if (current.length === 0) return;
      if (isUltraLong) isolatedUltraLongCount += current.length;
      batches.push({
        batchId: `${groupKey}#${batches.length + 1}`,
        groupKey,
        task: options.task,
        deadlineBucket: sample.deadlineBucket,
        language: sample.language,
        lengthTier: sample.lengthTier,
        riskTier: sample.riskTier,
        priority,
        targetBatchSize,
        estimatedChars: currentChars,
        isolatedUltraLong: isUltraLong,
        items: current.map((entry) => ({
          ...entry.item,
          riskSignals: entry.riskSignals,
          hasTrailingNegation: entry.hasTrailingNegation,
          ...(entry.pruned ? { pruned: entry.pruned } : {}),
        })),
      });
      current = [];
      currentChars = 0;
    };

    for (const entry of groupEntries) {
      const itemSize = Math.max(1, entry.effectiveChars);
      if (
        current.length > 0 &&
        (current.length >= targetBatchSize ||
          currentChars + itemSize > maxBatchChars)
      ) {
        flush();
      }
      current.push(entry);
      currentChars += itemSize;
      if (isUltraLong) flush();
    }
    flush();
  }

  return {
    batches,
    cachedItems,
    deferredBacklogItems,
    surgePolicy,
    config: cfg,
    summary: {
      totalInput: items.length,
      cachedSkipped: cachedItems.length,
      plannedItems: dispatchable.length,
      deferredBacklogCount: deferredBacklogItems.length,
      batchCount: batches.length,
      isolatedUltraLongCount,
    },
  };
}

export type BatchGroupObservation = {
  groupKey: string;
  task: UnifiedBatchTaskKind;
  deadlineBucket: BatchDeadlineBucket;
  language: BatchLanguageBucket;
  lengthTier: BatchLengthTier;
  riskTier: BatchRiskTier;
  plannedItems: number;
  sentItems: number;
  passedItems: number;
  failedItems: number;
  retriedBadItems: number;
  cacheHits: number;
  truncatedItems?: number;
  estimatedTokens?: number;
  actualTokens?: number;
  durationMs: number;
};

export type BatchGroupMetrics = {
  groupKey: string;
  task: UnifiedBatchTaskKind;
  deadlineBucket: BatchDeadlineBucket;
  language: BatchLanguageBucket;
  lengthTier: BatchLengthTier;
  riskTier: BatchRiskTier;
  batches: number;
  plannedItems: number;
  sentItems: number;
  passedItems: number;
  failedItems: number;
  retriedBadItems: number;
  cacheHits: number;
  truncatedItems: number;
  estimatedTokens: number;
  actualTokens: number;
  totalDurationMs: number;
  avgDurationMs: number;
  passRate: number;
};

export class BatchTelemetryRecorder {
  private readonly groups = new Map<string, BatchGroupMetrics>();

  record(obs: BatchGroupObservation): BatchGroupMetrics {
    const existing = this.groups.get(obs.groupKey);
    const batches = (existing?.batches ?? 0) + 1;
    const plannedItems = (existing?.plannedItems ?? 0) + obs.plannedItems;
    const sentItems = (existing?.sentItems ?? 0) + obs.sentItems;
    const passedItems = (existing?.passedItems ?? 0) + obs.passedItems;
    const failedItems = (existing?.failedItems ?? 0) + obs.failedItems;
    const retriedBadItems =
      (existing?.retriedBadItems ?? 0) + obs.retriedBadItems;
    const cacheHits = (existing?.cacheHits ?? 0) + obs.cacheHits;
    const truncatedItems =
      (existing?.truncatedItems ?? 0) + (obs.truncatedItems ?? 0);
    const estimatedTokens =
      (existing?.estimatedTokens ?? 0) + (obs.estimatedTokens ?? 0);
    const actualTokens = (existing?.actualTokens ?? 0) + (obs.actualTokens ?? 0);
    const totalDurationMs =
      (existing?.totalDurationMs ?? 0) + Math.max(0, obs.durationMs);
    const denominator = sentItems + cacheHits;
    const passRate =
      denominator > 0
        ? Number(((passedItems + cacheHits) / denominator).toFixed(4))
        : 1;

    const updated: BatchGroupMetrics = {
      groupKey: obs.groupKey,
      task: obs.task,
      deadlineBucket: obs.deadlineBucket,
      language: obs.language,
      lengthTier: obs.lengthTier,
      riskTier: obs.riskTier,
      batches,
      plannedItems,
      sentItems,
      passedItems,
      failedItems,
      retriedBadItems,
      cacheHits,
      truncatedItems,
      estimatedTokens,
      actualTokens,
      totalDurationMs,
      avgDurationMs: Math.round(totalDurationMs / batches),
      passRate,
    };
    this.groups.set(obs.groupKey, updated);
    return updated;
  }

  snapshot(): BatchGroupMetrics[] {
    return [...this.groups.values()];
  }

  reset() {
    this.groups.clear();
  }
}
