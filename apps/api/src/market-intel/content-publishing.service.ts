// K18: Controlled Content Draft, Approval, Site Publish, External Push Approval,
// Retraction + Render/Derived-Summary Cache Invalidation & Sitemap Service.
// Zero schema migration required; uses in-process registry + explicit cache maps
// while enforcing AccountSessionGuard on all draft/admin endpoints.

import { randomUUID } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import {
  buildPublishedSitemapXml,
  contentPublishingConfigFromEnv,
  createContentDraftFromSnapshot,
  createFrozenMarketSnapshot,
  evaluateContentPublishGates,
  resolveGuideVisibility,
  verifyDraftMatchesSnapshot,
  type ContentGuideKind,
  type ContentGuideRecord,
  type FrozenMarketSnapshot,
  type SourceRightsEntry,
} from "@tokusatsu/shared";

export type CreateContentDraftInput = {
  accountId?: string;
  canonicalSlug: string;
  kind: ContentGuideKind;
  titleZh: string;
  summaryZh: string;
  bodyZh: string;
  evidenceCitations: string[];
  containsPrivateOrSellerAssets?: boolean;
  snapshot: {
    snapshotId: string;
    frozenAt: string;
    feeBasis: FrozenMarketSnapshot["feeBasis"];
    currentPeriodSampleCount: number;
    priorPeriodSampleCount: number | null;
    medianJpy: number;
    p25Jpy: number;
    p75Jpy: number;
    priorMedianJpy: number | null;
    sourceCoverageStable: boolean;
    singleSourceOnly: boolean;
    sources: SourceRightsEntry[];
  };
};

@Injectable()
export class ContentPublishingService {
  private readonly guides = new Map<string, ContentGuideRecord>();
  private readonly slugToId = new Map<string, string>();
  /** Public page render cache keyed by canonicalSlug (purged immediately on retract). */
  private readonly publicRenderCache = new Map<
    string,
    { guideId: string; renderedAt: string; payload: Record<string, unknown> }
  >();
  /** Derived summary cache keyed by guideId (purged immediately on retract). */
  private readonly derivedSummaryCache = new Map<
    string,
    { guideId: string; canonicalSlug: string; summaryZh: string; medianJpy: number }
  >();
  private sitemapCache: { xml: string; urls: string[]; builtAt: string } | null =
    null;

  private config() {
    return contentPublishingConfigFromEnv();
  }

  private assertAuthorizedActor(accountId?: string): string {
    const clean = accountId?.trim();
    if (!clean) {
      throw new UnauthorizedException("访问草稿或内容审批需要已授权账号");
    }
    return clean;
  }

  private publishedCountLast7Days(now: Date): number {
    const cutoff = now.getTime() - 7 * 86_400_000;
    let count = 0;
    for (const guide of this.guides.values()) {
      if (guide.status !== "published" || !guide.publishedAt) continue;
      const ts = Date.parse(guide.publishedAt);
      if (Number.isFinite(ts) && ts >= cutoff) count += 1;
    }
    return count;
  }

  createDraft(input: CreateContentDraftInput, now = new Date()) {
    const actor = this.assertAuthorizedActor(input.accountId);
    const frozen = createFrozenMarketSnapshot({
      snapshotId: input.snapshot.snapshotId,
      canonicalSlug: input.canonicalSlug.trim().replace(/^\/+|\/+$/g, ""),
      kind: input.kind,
      frozenAt: input.snapshot.frozenAt,
      currency: "JPY",
      feeBasis: input.snapshot.feeBasis,
      currentPeriodSampleCount: input.snapshot.currentPeriodSampleCount,
      priorPeriodSampleCount: input.snapshot.priorPeriodSampleCount,
      medianJpy: input.snapshot.medianJpy,
      p25Jpy: input.snapshot.p25Jpy,
      p75Jpy: input.snapshot.p75Jpy,
      priorMedianJpy: input.snapshot.priorMedianJpy,
      sourceCoverageStable: input.snapshot.sourceCoverageStable,
      singleSourceOnly: input.snapshot.singleSourceOnly,
      sources: input.snapshot.sources,
    });
    const id = `guide-${randomUUID().slice(0, 12)}`;
    const draft = createContentDraftFromSnapshot({
      id,
      actor,
      titleZh: input.titleZh,
      summaryZh: input.summaryZh,
      bodyZh: input.bodyZh,
      snapshot: frozen,
      evidenceCitations: input.evidenceCitations,
      containsPrivateOrSellerAssets: input.containsPrivateOrSellerAssets,
      now,
    });
    this.guides.set(id, draft);
    this.slugToId.set(draft.canonicalSlug, id);
    const visibility = resolveGuideVisibility({
      guide: draft,
      isAuthenticated: true,
      baseSiteUrl: this.config().baseSiteUrl,
    });
    return { draft, visibility };
  }

  listDrafts(accountId?: string) {
    this.assertAuthorizedActor(accountId);
    return {
      config: this.config(),
      robotsHeader: "noindex, nofollow, noarchive",
      items: [...this.guides.values()],
    };
  }

  getDraft(id: string, accountId?: string) {
    this.assertAuthorizedActor(accountId);
    const guide = this.guides.get(id);
    if (!guide) throw new NotFoundException("内容草稿不存在");
    const visibility = resolveGuideVisibility({
      guide,
      isAuthenticated: true,
      baseSiteUrl: this.config().baseSiteUrl,
    });
    return { guide, visibility };
  }

  /**
   * Separate explicit human approval for SITE publication.
   * Approving for site publish NEVER implicitly approves external push!
   */
  approveForSitePublish(
    id: string,
    params: {
      accountId?: string;
      note?: string;
      latestSnapshot?: FrozenMarketSnapshot;
      now?: Date;
    },
  ) {
    const actor = this.assertAuthorizedActor(params.accountId);
    const now = params.now ?? new Date();
    const guide = this.guides.get(id);
    if (!guide) throw new NotFoundException("内容草稿不存在");
    if (guide.status === "retracted") {
      throw new ConflictException("已撤稿记录不能直接批准，请重新生成草稿");
    }

    const gate = evaluateContentPublishGates({
      draft: guide,
      latestSnapshot: params.latestSnapshot,
      existingPublishedGuides: [...this.guides.values()],
      publishedCountLast7Days: this.publishedCountLast7Days(now),
      now,
      config: this.config(),
    });
    if (!gate.allowedForSiteApproval) {
      throw new BadRequestException({
        code: "CONTENT_PUBLISH_GATE_BLOCKED",
        message: `内容未通过发布门禁: ${gate.reasons.join("；")}`,
        blockers: gate.blockers,
        reasons: gate.reasons,
        nearDuplicateSlug: gate.nearDuplicateSlug,
      });
    }

    const approvalId = `site-appr-${randomUUID().slice(0, 10)}`;
    const updated: ContentGuideRecord = {
      ...guide,
      status: "approved_site",
      version: guide.version + 1,
      sitePublishApproval: {
        approvalId,
        scope: "site_publish",
        approvedBy: actor,
        approvedAt: now.toISOString(),
        snapshotHash: guide.snapshot.snapshotHash,
        note: params.note,
      },
      auditTrail: [
        ...guide.auditTrail,
        {
          version: guide.version + 1,
          action: "approved_site",
          actor,
          at: now.toISOString(),
          reason: params.note ?? "人工批准站内发布（不含外部推送）",
          snapshotHash: guide.snapshot.snapshotHash,
        },
      ],
    };
    this.guides.set(id, updated);
    return { guide: updated, gate };
  }

  publishToSite(
    id: string,
    params: {
      accountId?: string;
      latestSnapshot?: FrozenMarketSnapshot;
      now?: Date;
    },
  ) {
    const actor = this.assertAuthorizedActor(params.accountId);
    const now = params.now ?? new Date();
    const cfg = this.config();
    const guide = this.guides.get(id);
    if (!guide) throw new NotFoundException("内容草稿不存在");
    if (guide.status === "retracted") {
      throw new ConflictException("已撤稿记录不能直接重新发布，请重新生成草稿并审批");
    }
    if (guide.status !== "approved_site" || !guide.sitePublishApproval) {
      throw new ForbiddenException("必须先获得站内发布人工批准后方可发布");
    }

    const consistency = verifyDraftMatchesSnapshot(guide, params.latestSnapshot);
    if (!consistency.matches) {
      throw new ConflictException({
        code: "SNAPSHOT_DRIFT_REAPPROVAL_REQUIRED",
        message: `发布前检测到快照数字或方向变化 (${consistency.mismatches.join(", ")})，已阻断发布`,
        mismatches: consistency.mismatches,
      });
    }

    const gate = evaluateContentPublishGates({
      draft: guide,
      latestSnapshot: params.latestSnapshot,
      existingPublishedGuides: [...this.guides.values()],
      publishedCountLast7Days: this.publishedCountLast7Days(now),
      now,
      config: cfg,
    });
    if (!gate.allowedForLivePublish) {
      throw new ForbiddenException({
        code: "CONTENT_LIVE_PUBLISH_BLOCKED",
        message: `受控发布开关或门禁未放行: ${gate.reasons.join("；")}`,
        blockers: gate.blockers,
        reasons: gate.reasons,
      });
    }

    const published: ContentGuideRecord = {
      ...guide,
      status: "published",
      version: guide.version + 1,
      publishedAt: now.toISOString(),
      auditTrail: [
        ...guide.auditTrail,
        {
          version: guide.version + 1,
          action: "published",
          actor,
          at: now.toISOString(),
          snapshotHash: guide.snapshot.snapshotHash,
        },
      ],
    };
    this.guides.set(id, published);
    this.slugToId.set(published.canonicalSlug, id);

    // Populate render cache & derived summary cache, rebuild sitemap
    this.publicRenderCache.set(published.canonicalSlug, {
      guideId: published.id,
      renderedAt: now.toISOString(),
      payload: {
        id: published.id,
        canonicalSlug: published.canonicalSlug,
        titleZh: published.titleZh,
        summaryZh: published.summaryZh,
        bodyZh: published.bodyZh,
        boundMetrics: published.boundMetrics,
        snapshotHash: published.snapshot.snapshotHash,
        publishedAt: published.publishedAt,
      },
    });
    this.derivedSummaryCache.set(published.id, {
      guideId: published.id,
      canonicalSlug: published.canonicalSlug,
      summaryZh: published.summaryZh,
      medianJpy: published.boundMetrics.medianJpy,
    });
    this.rebuildSitemapCache(now);

    return {
      guide: published,
      externalPushApproved: Boolean(published.externalPushApproval),
      visibility: resolveGuideVisibility({
        guide: published,
        isAuthenticated: false,
        baseSiteUrl: cfg.baseSiteUrl,
      }),
    };
  }

  /**
   * SEPARATE explicit human approval required for external push/export.
   * Requires prior site publication AND live publish switch enabled.
   */
  approveExternalPush(
    id: string,
    params: { accountId?: string; note?: string; now?: Date },
  ) {
    const actor = this.assertAuthorizedActor(params.accountId);
    const now = params.now ?? new Date();
    const cfg = this.config();
    const guide = this.guides.get(id);
    if (!guide) throw new NotFoundException("内容记录不存在");
    if (guide.status !== "published" || !guide.sitePublishApproval) {
      throw new ForbiddenException(
        "外部推送须在站内发布完成后单独人工批准，不能跳过站内审核",
      );
    }
    if (cfg.publishDisabled) {
      throw new ForbiddenException("AI_PUBLISH_DISABLED=true，禁止批准外部推送");
    }

    const approvalId = `ext-push-${randomUUID().slice(0, 10)}`;
    const updated: ContentGuideRecord = {
      ...guide,
      version: guide.version + 1,
      externalPushApproval: {
        approvalId,
        scope: "external_push",
        approvedBy: actor,
        approvedAt: now.toISOString(),
        snapshotHash: guide.snapshot.snapshotHash,
        note: params.note,
      },
      auditTrail: [
        ...guide.auditTrail,
        {
          version: guide.version + 1,
          action: "approved_external_push",
          actor,
          at: now.toISOString(),
          reason: params.note ?? "单独人工批准外部推送",
          snapshotHash: guide.snapshot.snapshotHash,
        },
      ],
    };
    this.guides.set(id, updated);
    return { guide: updated, approvalId };
  }

  /**
   * Retracts a published guide, immediately purges render cache & derived summary
   * cache, revokes external push approval, and rebuilds sitemap without this URL.
   */
  retractGuide(
    id: string,
    params: { accountId?: string; reason?: string; now?: Date },
  ) {
    const actor = this.assertAuthorizedActor(params.accountId);
    const now = params.now ?? new Date();
    const guide = this.guides.get(id);
    if (!guide) throw new NotFoundException("内容记录不存在");

    const reason = params.reason?.trim() || "人工撤稿";
    const retracted: ContentGuideRecord = {
      ...guide,
      status: "retracted",
      version: guide.version + 1,
      retractedAt: now.toISOString(),
      retractReason: reason,
      sitePublishApproval: null,
      externalPushApproval: null,
      auditTrail: [
        ...guide.auditTrail,
        {
          version: guide.version + 1,
          action: "retracted",
          actor,
          at: now.toISOString(),
          reason,
          snapshotHash: guide.snapshot.snapshotHash,
        },
      ],
    };
    this.guides.set(id, retracted);

    const clearedRenderCache = this.publicRenderCache.delete(
      retracted.canonicalSlug,
    );
    const clearedSummaryCache = this.derivedSummaryCache.delete(retracted.id);
    this.rebuildSitemapCache(now);

    return {
      guide: retracted,
      cacheCleared: {
        publicRenderCache: clearedRenderCache,
        derivedSummaryCache: clearedSummaryCache,
        sitemapRebuilt: true,
      },
    };
  }

  getPublicGuideBySlug(slug: string, hasFilterQueryParams = false) {
    const cleanSlug = slug.trim().replace(/^\/+|\/+$/g, "");
    const id = this.slugToId.get(cleanSlug);
    const guide = id ? this.guides.get(id) : undefined;
    if (!guide || guide.status !== "published" || guide.retractedAt) {
      throw new NotFoundException("指南未发布或已撤回");
    }
    const cached = this.publicRenderCache.get(cleanSlug);
    const visibility = resolveGuideVisibility({
      guide,
      isAuthenticated: false,
      hasFilterQueryParams,
      baseSiteUrl: this.config().baseSiteUrl,
    });
    return {
      guide: cached?.payload ?? {
        id: guide.id,
        canonicalSlug: guide.canonicalSlug,
        titleZh: guide.titleZh,
        summaryZh: guide.summaryZh,
        bodyZh: guide.bodyZh,
        boundMetrics: guide.boundMetrics,
        snapshotHash: guide.snapshot.snapshotHash,
        publishedAt: guide.publishedAt,
      },
      cacheHit: Boolean(cached),
      visibility,
    };
  }

  getSitemapXml(now = new Date()) {
    if (!this.sitemapCache) {
      this.rebuildSitemapCache(now);
    }
    return this.sitemapCache!;
  }

  cacheDiagnostics() {
    return {
      renderCacheSlugs: [...this.publicRenderCache.keys()],
      derivedSummaryIds: [...this.derivedSummaryCache.keys()],
      sitemapUrls: this.sitemapCache?.urls ?? [],
    };
  }

  private rebuildSitemapCache(now: Date) {
    const built = buildPublishedSitemapXml(
      [...this.guides.values()],
      this.config().baseSiteUrl,
    );
    this.sitemapCache = {
      ...built,
      builtAt: now.toISOString(),
    };
  }
}
