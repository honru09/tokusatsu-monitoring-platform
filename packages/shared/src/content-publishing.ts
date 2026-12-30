// K18: Snapshot-Bound Content Drafts, Multi-Gate Publication Control,
// Separate Human Approvals (Site Publish vs External Push), Retraction +
// Cache Invalidation, and Sitemap / Indexing Visibility Policy.
//
// Strict invariants:
// - All numbers, dates, sample counts, medians, and trend directions come 100%
//   from a frozen local MarketSnapshot (never LLM-invented).
// - Unapproved / retracted drafts require authentication AND are non-indexable
//   (noindex, nofollow, noarchive) AND excluded from sitemap.
// - Site publish and external push require SEPARATE explicit human approvals.
// - Default K19 posture: AI_PUBLISH_DISABLED=true, CONTENT_PUBLISHING_SHADOW=true.

import { createHash } from "node:crypto";

export type ContentGuideKind =
  | "price_guide"
  | "category_market"
  | "series_wiki"
  | "weekly_report";

export type ContentLifecycleStatus =
  | "draft"
  | "fact_checked"
  | "approved_site"
  | "published"
  | "retracted";

export type SourceRightsEntry = {
  sourceKey: string;
  derivedPublishAllowed: boolean;
  rightsExpiresAt: string;
};

export type FrozenMarketSnapshot = {
  snapshotId: string;
  canonicalSlug: string;
  kind: ContentGuideKind;
  frozenAt: string;
  currency: "JPY";
  feeBasis: "seller_included" | "fixed_known" | "mixed_explicit";
  currentPeriodSampleCount: number;
  priorPeriodSampleCount: number | null;
  medianJpy: number;
  p25Jpy: number;
  p75Jpy: number;
  priorMedianJpy: number | null;
  trendPct: number | null;
  trendDirection: "up" | "down" | "flat" | "insufficient_prior";
  sourceCoverageStable: boolean;
  singleSourceOnly: boolean;
  sources: readonly SourceRightsEntry[];
  snapshotHash: string;
};

export type ContentBoundMetrics = {
  currentPeriodSampleCount: number;
  priorPeriodSampleCount: number | null;
  medianJpy: number;
  p25Jpy: number;
  p75Jpy: number;
  trendPct: number | null;
  trendDirection: FrozenMarketSnapshot["trendDirection"];
};

export type ContentApprovalRecord = {
  approvalId: string;
  scope: "site_publish" | "external_push";
  approvedBy: string;
  approvedAt: string;
  snapshotHash: string;
  note?: string;
};

export type ContentVersionAuditEntry = {
  version: number;
  action:
    | "created_draft"
    | "fact_checked"
    | "approved_site"
    | "published"
    | "approved_external_push"
    | "retracted";
  actor: string;
  at: string;
  reason?: string;
  snapshotHash: string;
};

export type ContentGuideRecord = {
  id: string;
  canonicalSlug: string;
  kind: ContentGuideKind;
  titleZh: string;
  summaryZh: string;
  bodyZh: string;
  status: ContentLifecycleStatus;
  version: number;
  snapshot: FrozenMarketSnapshot;
  boundMetrics: ContentBoundMetrics;
  evidenceCitations: readonly string[];
  containsPrivateOrSellerAssets: boolean;
  sitePublishApproval: ContentApprovalRecord | null;
  externalPushApproval: ContentApprovalRecord | null;
  publishedAt: string | null;
  retractedAt: string | null;
  retractReason: string | null;
  auditTrail: ContentVersionAuditEntry[];
};

export type ContentPublishingConfig = {
  enabled: boolean;
  shadow: boolean;
  publishDisabled: boolean;
  minSampleCount: number;
  maxSnapshotAgeHours: number;
  nearDuplicateThreshold: number;
  weeklyPublishCap: number;
  baseSiteUrl: string;
};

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

export function contentPublishingConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): ContentPublishingConfig {
  return {
    enabled: envBool(env, "CONTENT_PUBLISHING_ENABLED", true),
    shadow: envBool(env, "CONTENT_PUBLISHING_SHADOW", false),
    publishDisabled: envBool(env, "AI_PUBLISH_DISABLED", true),
    minSampleCount: Math.floor(
      envNum(env, "CONTENT_MIN_PUBLIC_SAMPLES", 20, 5, 500),
    ),
    maxSnapshotAgeHours: Math.floor(
      envNum(env, "CONTENT_MAX_SNAPSHOT_AGE_HOURS", 72, 1, 720),
    ),
    nearDuplicateThreshold: envNum(
      env,
      "CONTENT_NEAR_DUPLICATE_THRESHOLD",
      0.8,
      0.5,
      0.99,
    ),
    weeklyPublishCap: Math.floor(
      envNum(env, "CONTENT_WEEKLY_PUBLISH_CAP", 2, 1, 50),
    ),
    baseSiteUrl: (
      env.CONTENT_CANONICAL_BASE_URL?.trim() || "https://tokusatsu.local"
    ).replace(/\/+$/, ""),
  };
}

export function computeSnapshotHash(
  snapshot: Omit<FrozenMarketSnapshot, "snapshotHash">,
): string {
  const canonical = JSON.stringify({
    snapshotId: snapshot.snapshotId,
    canonicalSlug: snapshot.canonicalSlug,
    kind: snapshot.kind,
    frozenAt: snapshot.frozenAt,
    currency: snapshot.currency,
    feeBasis: snapshot.feeBasis,
    currentPeriodSampleCount: snapshot.currentPeriodSampleCount,
    priorPeriodSampleCount: snapshot.priorPeriodSampleCount,
    medianJpy: snapshot.medianJpy,
    p25Jpy: snapshot.p25Jpy,
    p75Jpy: snapshot.p75Jpy,
    priorMedianJpy: snapshot.priorMedianJpy,
    trendPct: snapshot.trendPct,
    trendDirection: snapshot.trendDirection,
    sourceCoverageStable: snapshot.sourceCoverageStable,
    singleSourceOnly: snapshot.singleSourceOnly,
    sources: [...snapshot.sources].sort((a, b) =>
      a.sourceKey.localeCompare(b.sourceKey),
    ),
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 24);
}

export function createFrozenMarketSnapshot(
  input: Omit<
    FrozenMarketSnapshot,
    "snapshotHash" | "trendPct" | "trendDirection"
  >,
): FrozenMarketSnapshot {
  let trendPct: number | null = null;
  let trendDirection: FrozenMarketSnapshot["trendDirection"] =
    "insufficient_prior";
  if (
    input.priorMedianJpy != null &&
    input.priorMedianJpy > 0 &&
    input.priorPeriodSampleCount != null &&
    input.priorPeriodSampleCount > 0
  ) {
    trendPct = Number(
      (
        ((input.medianJpy - input.priorMedianJpy) / input.priorMedianJpy) *
        100
      ).toFixed(1),
    );
    if (Math.abs(trendPct) < 1) trendDirection = "flat";
    else trendDirection = trendPct > 0 ? "up" : "down";
  }

  const base: Omit<FrozenMarketSnapshot, "snapshotHash"> = {
    ...input,
    trendPct,
    trendDirection,
  };
  return {
    ...base,
    snapshotHash: computeSnapshotHash(base),
  };
}

export function createContentDraftFromSnapshot(params: {
  id: string;
  actor: string;
  titleZh: string;
  summaryZh: string;
  bodyZh: string;
  snapshot: FrozenMarketSnapshot;
  evidenceCitations: readonly string[];
  containsPrivateOrSellerAssets?: boolean;
  now?: Date;
}): ContentGuideRecord {
  const nowIso = (params.now ?? new Date()).toISOString();
  const s = params.snapshot;
  const boundMetrics: ContentBoundMetrics = {
    currentPeriodSampleCount: s.currentPeriodSampleCount,
    priorPeriodSampleCount: s.priorPeriodSampleCount,
    medianJpy: s.medianJpy,
    p25Jpy: s.p25Jpy,
    p75Jpy: s.p75Jpy,
    trendPct: s.trendPct,
    trendDirection: s.trendDirection,
  };
  return {
    id: params.id,
    canonicalSlug: s.canonicalSlug,
    kind: s.kind,
    titleZh: params.titleZh.trim(),
    summaryZh: params.summaryZh.trim(),
    bodyZh: params.bodyZh.trim(),
    status: "draft",
    version: 1,
    snapshot: s,
    boundMetrics,
    evidenceCitations: [...params.evidenceCitations],
    containsPrivateOrSellerAssets: Boolean(params.containsPrivateOrSellerAssets),
    sitePublishApproval: null,
    externalPushApproval: null,
    publishedAt: null,
    retractedAt: null,
    retractReason: null,
    auditTrail: [
      {
        version: 1,
        action: "created_draft",
        actor: params.actor,
        at: nowIso,
        snapshotHash: s.snapshotHash,
      },
    ],
  };
}

export function verifyDraftMatchesSnapshot(
  draft: ContentGuideRecord,
  latestSnapshot?: FrozenMarketSnapshot,
): {
  matches: boolean;
  mismatches: string[];
} {
  const mismatches: string[] = [];
  const ref = latestSnapshot ?? draft.snapshot;
  const recomputedHash = computeSnapshotHash({
    snapshotId: ref.snapshotId,
    canonicalSlug: ref.canonicalSlug,
    kind: ref.kind,
    frozenAt: ref.frozenAt,
    currency: ref.currency,
    feeBasis: ref.feeBasis,
    currentPeriodSampleCount: ref.currentPeriodSampleCount,
    priorPeriodSampleCount: ref.priorPeriodSampleCount,
    medianJpy: ref.medianJpy,
    p25Jpy: ref.p25Jpy,
    p75Jpy: ref.p75Jpy,
    priorMedianJpy: ref.priorMedianJpy,
    trendPct: ref.trendPct,
    trendDirection: ref.trendDirection,
    sourceCoverageStable: ref.sourceCoverageStable,
    singleSourceOnly: ref.singleSourceOnly,
    sources: ref.sources,
  });

  if (recomputedHash !== draft.snapshot.snapshotHash) {
    mismatches.push("snapshot_hash_mismatch");
  }
  const m = draft.boundMetrics;
  if (m.currentPeriodSampleCount !== ref.currentPeriodSampleCount) {
    mismatches.push("current_sample_count_drift");
  }
  if (m.priorPeriodSampleCount !== ref.priorPeriodSampleCount) {
    mismatches.push("prior_sample_count_drift");
  }
  if (m.medianJpy !== ref.medianJpy) mismatches.push("median_jpy_drift");
  if (m.p25Jpy !== ref.p25Jpy) mismatches.push("p25_jpy_drift");
  if (m.p75Jpy !== ref.p75Jpy) mismatches.push("p75_jpy_drift");
  if (m.trendPct !== ref.trendPct) mismatches.push("trend_pct_drift");
  if (m.trendDirection !== ref.trendDirection) {
    mismatches.push("trend_direction_mismatch");
  }
  return {
    matches: mismatches.length === 0,
    mismatches,
  };
}

function textShingles(text: string): Set<string> {
  const compact = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
  const set = new Set<string>();
  if (compact.length < 3) {
    if (compact) set.add(compact);
    return set;
  }
  for (let i = 0; i <= compact.length - 3; i += 1) {
    set.add(compact.slice(i, i + 3));
  }
  return set;
}

export function computeGuideTextSimilarity(left: string, right: string): number {
  const a = textShingles(left);
  const b = textShingles(right);
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const g of a) if (b.has(g)) inter += 1;
  const union = a.size + b.size - inter;
  return union > 0 ? Number((inter / union).toFixed(4)) : 0;
}

export type ContentPublishGateBlocker =
  | "publish_disabled_switch"
  | "shadow_mode_only"
  | "low_sample_current"
  | "low_sample_prior"
  | "source_coverage_unstable"
  | "source_rights_unverified"
  | "source_rights_expired"
  | "snapshot_stale"
  | "number_or_direction_drift"
  | "missing_evidence_citations"
  | "contains_private_or_seller_assets"
  | "near_duplicate_merge_required"
  | "weekly_publish_cap_reached";

export type ContentPublishGateReport = {
  allowedForSiteApproval: boolean;
  allowedForLivePublish: boolean;
  blockers: ContentPublishGateBlocker[];
  reasons: string[];
  nearDuplicateSlug?: string;
  nearDuplicateSimilarity?: number;
};

/**
 * Evaluates all K18 publication gates against a draft, optional refreshed snapshot,
 * existing published guides, and weekly pilot cap.
 */
export function evaluateContentPublishGates(params: {
  draft: ContentGuideRecord;
  latestSnapshot?: FrozenMarketSnapshot;
  existingPublishedGuides: readonly ContentGuideRecord[];
  publishedCountLast7Days: number;
  now?: Date;
  config?: ContentPublishingConfig;
}): ContentPublishGateReport {
  const now = params.now ?? new Date();
  const cfg = params.config ?? contentPublishingConfigFromEnv();
  const draft = params.draft;
  const ref = params.latestSnapshot ?? draft.snapshot;
  const blockers: ContentPublishGateBlocker[] = [];
  const reasons: string[] = [];

  // 1. Sample threshold (>=20 current; and >=20 prior when trend is published)
  if (ref.currentPeriodSampleCount < cfg.minSampleCount) {
    blockers.push("low_sample_current");
    reasons.push(
      `当期独立样本 ${ref.currentPeriodSampleCount} 低于公开门槛 ${cfg.minSampleCount}，仅限站内个案展示`,
    );
  }
  if (
    ref.priorPeriodSampleCount !== null &&
    ref.priorPeriodSampleCount < cfg.minSampleCount
  ) {
    blockers.push("low_sample_prior");
    reasons.push(
      `前期对比样本 ${ref.priorPeriodSampleCount} 低于公开趋势门槛 ${cfg.minSampleCount}`,
    );
  }
  if (!ref.sourceCoverageStable) {
    blockers.push("source_coverage_unstable");
    reasons.push("采集覆盖率不稳定，禁止将来源故障发布为市场涨跌");
  }

  // 2. Source rights & expiry + snapshot freshness
  if (ref.sources.length === 0) {
    blockers.push("source_rights_unverified");
    reasons.push("缺少来源权限记录，禁止公开衍生发布");
  } else {
    for (const src of ref.sources) {
      if (!src.derivedPublishAllowed) {
        blockers.push("source_rights_unverified");
        reasons.push(`来源 ${src.sourceKey} 未授权衍生公开`);
      }
      const expiresMs = Date.parse(src.rightsExpiresAt);
      if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {
        blockers.push("source_rights_expired");
        reasons.push(`来源 ${src.sourceKey} 授权已过期 (${src.rightsExpiresAt})`);
      }
    }
  }

  const frozenMs = Date.parse(ref.frozenAt);
  const ageHours = Number.isFinite(frozenMs)
    ? (now.getTime() - frozenMs) / 3_600_000
    : Number.POSITIVE_INFINITY;
  if (ageHours > cfg.maxSnapshotAgeHours) {
    blockers.push("snapshot_stale");
    reasons.push(
      `快照已过期 (${ageHours.toFixed(1)} 小时 > ${cfg.maxSnapshotAgeHours} 小时上限)`,
    );
  }

  // 3. Number & direction consistency against snapshot
  const consistency = verifyDraftMatchesSnapshot(draft, params.latestSnapshot);
  if (!consistency.matches) {
    blockers.push("number_or_direction_drift");
    reasons.push(`草稿数字/方向与快照不一致: ${consistency.mismatches.join(", ")}`);
  }

  // 4. Evidence citations & zero private/seller asset leak
  if (draft.evidenceCitations.length === 0) {
    blockers.push("missing_evidence_citations");
    reasons.push("事实句缺少对应公开证据引用");
  }
  if (draft.containsPrivateOrSellerAssets) {
    blockers.push("contains_private_or_seller_assets");
    reasons.push("草稿包含卖家照片/长描述/联系方式或私有账本数据，严禁公开");
  }

  // 5. Near-duplicate check against existing active published guides
  let nearDuplicateSlug: string | undefined;
  let nearDuplicateSimilarity: number | undefined;
  const draftText = `${draft.titleZh}\n${draft.summaryZh}\n${draft.bodyZh}`;
  for (const existing of params.existingPublishedGuides) {
    if (existing.id === draft.id || existing.status !== "published") continue;
    const sim = computeGuideTextSimilarity(
      draftText,
      `${existing.titleZh}\n${existing.summaryZh}\n${existing.bodyZh}`,
    );
    if (sim >= cfg.nearDuplicateThreshold) {
      nearDuplicateSlug = existing.canonicalSlug;
      nearDuplicateSimilarity = sim;
      blockers.push("near_duplicate_merge_required");
      reasons.push(
        `与已发布指南 ${existing.canonicalSlug} 近重复 (相似度 ${(sim * 100).toFixed(1)}%)，请合并更新而非新建重复页`,
      );
      break;
    }
  }

  // 6. Weekly pilot cap
  if (params.publishedCountLast7Days >= cfg.weeklyPublishCap) {
    blockers.push("weekly_publish_cap_reached");
    reasons.push(
      `近 7 天已发布 ${params.publishedCountLast7Days} 页，达到首批试点上限 ${cfg.weeklyPublishCap} 页/周`,
    );
  }

  const contentQualityBlockers = [...new Set(blockers)];
  const liveBlockers = [...contentQualityBlockers];
  if (cfg.publishDisabled) {
    liveBlockers.push("publish_disabled_switch");
    reasons.push("AI_PUBLISH_DISABLED=true，受控发布开关当前关闭");
  }
  if (cfg.shadow) {
    liveBlockers.push("shadow_mode_only");
    reasons.push("CONTENT_PUBLISHING_SHADOW=true，当前为影子草稿模式");
  }

  return {
    allowedForSiteApproval: contentQualityBlockers.length === 0,
    allowedForLivePublish: liveBlockers.length === 0,
    blockers: [...new Set(liveBlockers)],
    reasons,
    ...(nearDuplicateSlug ? { nearDuplicateSlug, nearDuplicateSimilarity } : {}),
  };
}

export type GuideVisibilityDecision = {
  accessible: boolean;
  httpStatus: 200 | 401 | 404;
  requiresAuth: boolean;
  indexable: boolean;
  robotsHeader: string;
  canonicalUrl: string;
  inSitemap: boolean;
  reason?: string;
};

/**
 * Enforces K18 draft authorization & SEO indexing visibility rules:
 * - Unapproved or retracted drafts ALWAYS require auth (401 if unauthenticated),
 *   carry `noindex, nofollow, noarchive`, and are excluded from sitemap.
 * - Published canonical URLs are public & indexable; filtered query variants
 *   carry `noindex` and never enter sitemap.
 */
export function resolveGuideVisibility(params: {
  guide: Pick<ContentGuideRecord, "canonicalSlug" | "status">;
  isAuthenticated: boolean;
  hasFilterQueryParams?: boolean;
  baseSiteUrl?: string;
}): GuideVisibilityDecision {
  const base = (params.baseSiteUrl ?? "https://tokusatsu.local").replace(
    /\/+$/,
    "",
  );
  const canonicalUrl = `${base}/guides/${params.guide.canonicalSlug}`;

  if (params.guide.status !== "published") {
    return {
      accessible: params.isAuthenticated,
      httpStatus: params.isAuthenticated ? 200 : 401,
      requiresAuth: true,
      indexable: false,
      robotsHeader: "noindex, nofollow, noarchive",
      canonicalUrl,
      inSitemap: false,
      reason: params.isAuthenticated
        ? "authorized_draft_preview_noindex"
        : "unauthorized_draft_access_blocked",
    };
  }

  const isFilteredVariant = Boolean(params.hasFilterQueryParams);
  return {
    accessible: true,
    httpStatus: 200,
    requiresAuth: false,
    indexable: !isFilteredVariant,
    robotsHeader: isFilteredVariant
      ? "noindex, follow"
      : "index, follow",
    canonicalUrl,
    inSitemap: !isFilteredVariant,
  };
}

export function buildPublishedSitemapXml(
  guides: readonly ContentGuideRecord[],
  baseSiteUrl = "https://tokusatsu.local",
): { xml: string; urls: string[] } {
  const base = baseSiteUrl.replace(/\/+$/, "");
  const publishedCanonical = guides
    .filter((g) => g.status === "published" && !g.retractedAt)
    .sort((a, b) => a.canonicalSlug.localeCompare(b.canonicalSlug));

  const seen = new Set<string>();
  const urls: string[] = [];
  const entries: string[] = [];

  for (const guide of publishedCanonical) {
    const loc = `${base}/guides/${guide.canonicalSlug}`;
    if (seen.has(loc)) continue;
    seen.add(loc);
    urls.push(loc);
    const lastmod = (guide.publishedAt ?? guide.snapshot.frozenAt).slice(0, 10);
    entries.push(
      `  <url>\n    <loc>${loc}</loc>\n    <lastmod>${lastmod}</lastmod>\n  </url>`,
    );
  }

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...entries,
    "</urlset>",
    "",
  ].join("\n");

  return { xml, urls };
}
