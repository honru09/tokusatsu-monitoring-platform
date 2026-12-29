import { describe, expect, it } from "vitest";
import {
  buildPublishedSitemapXml,
  contentPublishingConfigFromEnv,
  createContentDraftFromSnapshot,
  createFrozenMarketSnapshot,
  evaluateContentPublishGates,
  resolveGuideVisibility,
  verifyDraftMatchesSnapshot,
} from "./content-publishing.js";

function makeHealthySnapshot(overrides: Partial<Parameters<typeof createFrozenMarketSnapshot>[0]> = {}) {
  return createFrozenMarketSnapshot({
    snapshotId: "snap-1",
    canonicalSlug: "kamen-rider/faiz/csm-faiz-gear",
    kind: "price_guide",
    frozenAt: "2026-12-29T10:00:00.000Z",
    currency: "JPY",
    feeBasis: "seller_included",
    currentPeriodSampleCount: 28,
    priorPeriodSampleCount: 24,
    medianJpy: 32_000,
    p25Jpy: 29_500,
    p75Jpy: 35_000,
    priorMedianJpy: 30_000,
    sourceCoverageStable: true,
    singleSourceOnly: false,
    sources: [
      {
        sourceKey: "mercari",
        derivedPublishAllowed: true,
        rightsExpiresAt: "2027-06-01T00:00:00.000Z",
      },
      {
        sourceKey: "yahoo_auctions",
        derivedPublishAllowed: true,
        rightsExpiresAt: "2027-06-01T00:00:00.000Z",
      },
    ],
    ...overrides,
  });
}

describe("K18 content drafts, snapshot integrity, multi-gate publish & visibility/sitemap", () => {
  const now = new Date("2026-12-29T12:00:00.000Z");
  const liveCfg = contentPublishingConfigFromEnv({
    AI_PUBLISH_DISABLED: "false",
    CONTENT_PUBLISHING_SHADOW: "false",
  });

  it("blocks low sample, expired source rights, number drift, and near-duplicate drafts", () => {
    // 1. Low sample (< 20)
    const lowSnap = makeHealthySnapshot({ currentPeriodSampleCount: 12 });
    const lowDraft = createContentDraftFromSnapshot({
      id: "d-low",
      actor: "wang",
      titleZh: "CSM 555 腰带行情指南",
      summaryZh: "基于公开已售样本汇总",
      bodyZh: "中位价 32,000 日元，四分位区间 29,500 至 35,000 日元。",
      snapshot: lowSnap,
      evidenceCitations: ["snap-1:e1-sold-median"],
      now,
    });
    const lowGate = evaluateContentPublishGates({
      draft: lowDraft,
      existingPublishedGuides: [],
      publishedCountLast7Days: 0,
      now,
      config: liveCfg,
    });
    expect(lowGate.allowedForSiteApproval).toBe(false);
    expect(lowGate.blockers).toContain("low_sample_current");

    // 2. Source rights expired
    const expiredSnap = makeHealthySnapshot({
      sources: [
        {
          sourceKey: "mercari",
          derivedPublishAllowed: true,
          rightsExpiresAt: "2026-12-01T00:00:00.000Z",
        },
      ],
    });
    const expiredDraft = createContentDraftFromSnapshot({
      id: "d-exp",
      actor: "wang",
      titleZh: "CSM 555 腰带行情指南",
      summaryZh: "基于公开已售样本汇总",
      bodyZh: "中位价 32,000 日元。",
      snapshot: expiredSnap,
      evidenceCitations: ["snap-1"],
      now,
    });
    const expGate = evaluateContentPublishGates({
      draft: expiredDraft,
      existingPublishedGuides: [],
      publishedCountLast7Days: 0,
      now,
      config: liveCfg,
    });
    expect(expGate.allowedForSiteApproval).toBe(false);
    expect(expGate.blockers).toContain("source_rights_expired");

    // 3. Number drift between draft bound metrics and refreshed snapshot
    const goodSnap = makeHealthySnapshot();
    const driftedDraft = createContentDraftFromSnapshot({
      id: "d-drift",
      actor: "wang",
      titleZh: "CSM 555 腰带行情指南",
      summaryZh: "基于公开已售样本汇总",
      bodyZh: "中位价 32,000 日元。",
      snapshot: goodSnap,
      evidenceCitations: ["snap-1"],
      now,
    });
    const updatedSnap = makeHealthySnapshot({ medianJpy: 27_500 }); // price moved & direction flipped!
    expect(verifyDraftMatchesSnapshot(driftedDraft, updatedSnap).matches).toBe(false);
    const driftGate = evaluateContentPublishGates({
      draft: driftedDraft,
      latestSnapshot: updatedSnap,
      existingPublishedGuides: [],
      publishedCountLast7Days: 0,
      now,
      config: liveCfg,
    });
    expect(driftGate.allowedForSiteApproval).toBe(false);
    expect(driftGate.blockers).toContain("number_or_direction_drift");

    // 4. Near-duplicate against existing published guide
    const existingPublished = {
      ...createContentDraftFromSnapshot({
        id: "d-pub-1",
        actor: "wang",
        titleZh: "CSM 假面骑士555 驱动器行情与版本指南",
        summaryZh: "含邮中位价与成色区间参考，覆盖常见缺件与再版差异。",
        bodyZh:
          "本指南基于近 30 日已核实公开已售样本整理 CSM 555 驱动器中位价、四分位区间、常见缺件风险与 DX 版本区分方法。",
        snapshot: goodSnap,
        evidenceCitations: ["snap-1"],
        now,
      }),
      status: "published" as const,
      publishedAt: now.toISOString(),
    };
    const nearDupDraft = createContentDraftFromSnapshot({
      id: "d-dup-2",
      actor: "long",
      titleZh: "CSM 假面骑士555 驱动器行情与版本指南",
      summaryZh: "含邮中位价与成色区间参考，覆盖常见缺件与再版差异。",
      bodyZh:
        "本指南基于近 30 日已核实公开已售样本整理 CSM 555 驱动器中位价、四分位区间、常见缺件风险与 DX 版本区分方法！",
      snapshot: makeHealthySnapshot({
        snapshotId: "snap-2",
        canonicalSlug: "kamen-rider/faiz/csm-faiz-gear-copy",
      }),
      evidenceCitations: ["snap-2"],
      now,
    });
    const dupGate = evaluateContentPublishGates({
      draft: nearDupDraft,
      existingPublishedGuides: [existingPublished],
      publishedCountLast7Days: 0,
      now,
      config: liveCfg,
    });
    expect(dupGate.allowedForSiteApproval).toBe(false);
    expect(dupGate.blockers).toContain("near_duplicate_merge_required");
    expect(dupGate.nearDuplicateSlug).toBe(existingPublished.canonicalSlug);
  });

  it("enforces draft auth + noindex and restricts sitemap strictly to published canonical URLs", () => {
    const snap = makeHealthySnapshot();
    const draft = createContentDraftFromSnapshot({
      id: "d-1",
      actor: "wang",
      titleZh: "草稿页",
      summaryZh: "待审核",
      bodyZh: "草稿正文",
      snapshot: snap,
      evidenceCitations: ["snap-1"],
      now,
    });

    // Unauthenticated draft access -> 401 + noindex + not in sitemap
    const unauthDraft = resolveGuideVisibility({
      guide: draft,
      isAuthenticated: false,
    });
    expect(unauthDraft.accessible).toBe(false);
    expect(unauthDraft.httpStatus).toBe(401);
    expect(unauthDraft.indexable).toBe(false);
    expect(unauthDraft.robotsHeader).toBe("noindex, nofollow, noarchive");
    expect(unauthDraft.inSitemap).toBe(false);

    // Authenticated draft preview -> 200 but STILL noindex & excluded from sitemap
    const authDraft = resolveGuideVisibility({
      guide: draft,
      isAuthenticated: true,
    });
    expect(authDraft.accessible).toBe(true);
    expect(authDraft.indexable).toBe(false);
    expect(authDraft.robotsHeader).toBe("noindex, nofollow, noarchive");
    expect(authDraft.inSitemap).toBe(false);

    // Published canonical vs filtered variant
    const published = {
      ...draft,
      id: "d-2",
      canonicalSlug: "kamen-rider/kuuga/shf-shinkocchou-mighty",
      status: "published" as const,
      publishedAt: now.toISOString(),
    };
    const retracted = {
      ...draft,
      id: "d-3",
      canonicalSlug: "kamen-rider/decade/csm-driver-retracted",
      status: "retracted" as const,
      retractedAt: now.toISOString(),
    };

    const pubCanonical = resolveGuideVisibility({
      guide: published,
      isAuthenticated: false,
    });
    expect(pubCanonical.accessible).toBe(true);
    expect(pubCanonical.indexable).toBe(true);
    expect(pubCanonical.inSitemap).toBe(true);

    const pubFiltered = resolveGuideVisibility({
      guide: published,
      isAuthenticated: false,
      hasFilterQueryParams: true,
    });
    expect(pubFiltered.indexable).toBe(false);
    expect(pubFiltered.robotsHeader).toBe("noindex, follow");
    expect(pubFiltered.inSitemap).toBe(false);

    const sitemap = buildPublishedSitemapXml(
      [draft, published, retracted],
      "https://tokusatsu.example",
    );
    expect(sitemap.urls).toEqual([
      "https://tokusatsu.example/guides/kamen-rider/kuuga/shf-shinkocchou-mighty",
    ]);
    expect(sitemap.xml).toContain("kamen-rider/kuuga/shf-shinkocchou-mighty");
    expect(sitemap.xml).not.toContain(draft.canonicalSlug);
    expect(sitemap.xml).not.toContain(retracted.canonicalSlug);
  });
});
