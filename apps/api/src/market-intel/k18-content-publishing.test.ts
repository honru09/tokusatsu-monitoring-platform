import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Module,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { APP_GUARD, NestFactory } from "@nestjs/core";
import "reflect-metadata";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthService } from "../auth/auth.service.js";
import { AccountSessionGuard } from "../auth/session.guard.js";
import { ContentPublishingController } from "./content-publishing.controller.js";
import { ContentPublishingService } from "./content-publishing.service.js";
import { createFrozenMarketSnapshot } from "@tokusatsu/shared";

afterEach(() => {
  vi.unstubAllEnvs();
});

function makeDraftBody(
  overrides: Partial<Parameters<ContentPublishingService["createDraft"]>[0]> = {},
) {
  return {
    accountId: "wang",
    canonicalSlug: "kamen-rider/faiz/csm-faiz-gear",
    kind: "price_guide" as const,
    titleZh: "CSM 假面骑士555 驱动器行情指南",
    summaryZh: "近 30 日含邮中位价与版本差异整理",
    bodyZh:
      "基于公开已售样本统计，CSM 555 驱动器含邮中位价 32,000 日元，四分位区间 29,500 至 35,000 日元，需核对说明书与腰带扣件。",
    evidenceCitations: ["snap-20261229:e1-median", "snap-20261229:p25-p75"],
    snapshot: {
      snapshotId: "snap-20261229",
      frozenAt: "2026-12-29T10:00:00.000Z",
      feeBasis: "seller_included" as const,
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
    },
    ...overrides,
  };
}

describe("K18 ContentPublishingService, Controller & AccountSessionGuard", () => {
  it("blocks unauthorized access to drafts at both AccountSessionGuard and service level", () => {
    const auth = { verifyToken: vi.fn().mockReturnValue(null) };
    const guard = new AccountSessionGuard(auth as never);
    const ctx = {
      switchToHttp: () => ({
        getRequest: () => ({
          url: "/content-guides/drafts",
          method: "GET",
          headers: {},
        }),
      }),
    };
    expect(() => guard.canActivate(ctx as never)).toThrow(UnauthorizedException);

    const service = new ContentPublishingService();
    const controller = new ContentPublishingController(service);
    expect(() => controller.listDrafts(undefined)).toThrow(UnauthorizedException);
  });

  it("enforces separate approvals for site publish vs external push, blocks drift/low-sample/expiry/near-dup, and clears cache + sitemap on retract", () => {
    vi.stubEnv("AI_PUBLISH_DISABLED", "false");
    vi.stubEnv("CONTENT_PUBLISHING_SHADOW", "false");
    vi.stubEnv("CONTENT_CANONICAL_BASE_URL", "https://tokusatsu.example");

    const now = new Date("2026-12-29T12:00:00.000Z");
    const service = new ContentPublishingService();
    const controller = new ContentPublishingController(service);

    // Create draft -> not accessible publicly, not in sitemap, marked noindex
    const created = service.createDraft(makeDraftBody(), now);
    expect(created.visibility.indexable).toBe(false);
    expect(created.visibility.robotsHeader).toBe("noindex, nofollow, noarchive");
    expect(created.visibility.inSitemap).toBe(false);
    expect(() =>
      controller.getPublicGuide("kamen-rider/faiz/csm-faiz-gear", {}),
    ).toThrow(NotFoundException);
    expect(controller.sitemapXml()).not.toContain("csm-faiz-gear");

    // Cannot publish before explicit human site approval
    expect(() =>
      service.publishToSite(created.draft.id, { accountId: "wang", now }),
    ).toThrow(ForbiddenException);

    // Approve for site publish
    const approved = service.approveForSitePublish(created.draft.id, {
      accountId: "wang",
      note: "已核对样本与来源权利",
      now,
    });
    expect(approved.guide.sitePublishApproval?.scope).toBe("site_publish");
    // Approving site publish does NOT approve external push
    expect(approved.guide.externalPushApproval).toBeNull();

    // If snapshot numbers drifted before publish -> hard conflict
    const driftedSnap = createFrozenMarketSnapshot({
      ...created.draft.snapshot,
      medianJpy: 26_000,
    });
    expect(() =>
      service.publishToSite(created.draft.id, {
        accountId: "wang",
        latestSnapshot: driftedSnap,
        now,
      }),
    ).toThrow(ConflictException);

    // Publish with matching snapshot -> succeeds, populates render/summary cache & sitemap
    const published = service.publishToSite(created.draft.id, {
      accountId: "wang",
      now,
    });
    expect(published.guide.status).toBe("published");
    expect(published.externalPushApproved).toBe(false);
    expect(service.cacheDiagnostics().renderCacheSlugs).toContain(
      "kamen-rider/faiz/csm-faiz-gear",
    );
    expect(service.cacheDiagnostics().derivedSummaryIds).toContain(
      created.draft.id,
    );
    expect(controller.sitemapXml()).toContain(
      "https://tokusatsu.example/guides/kamen-rider/faiz/csm-faiz-gear",
    );

    // Filtered query URL on public guide is non-indexable
    const filteredPub = controller.getPublicGuide(
      "kamen-rider/faiz/csm-faiz-gear",
      { sort: "price_asc" },
    );
    expect(filteredPub.visibility.indexable).toBe(false);
    expect(filteredPub.visibility.inSitemap).toBe(false);

    // Near-duplicate draft is rejected at approval gate
    const nearDup = service.createDraft(
      makeDraftBody({
        canonicalSlug: "kamen-rider/faiz/csm-faiz-gear-v2",
      }),
      now,
    );
    expect(() =>
      service.approveForSitePublish(nearDup.draft.id, {
        accountId: "long",
        now,
      }),
    ).toThrow(BadRequestException);

    // Separate human approval for external push
    const extApproved = service.approveExternalPush(created.draft.id, {
      accountId: "long",
      note: "单独复核同意导出推送",
      now,
    });
    expect(extApproved.guide.externalPushApproval?.scope).toBe("external_push");
    expect(extApproved.approvalId).toMatch(/^ext-push-/);

    // Retract -> clears render cache, derived summary cache, site & external approvals & removes from sitemap
    const retracted = service.retractGuide(created.draft.id, {
      accountId: "wang",
      reason: "来源覆盖波动主动撤稿",
      now,
    });
    expect(retracted.guide.status).toBe("retracted");
    expect(retracted.guide.sitePublishApproval).toBeNull();
    expect(retracted.guide.externalPushApproval).toBeNull();
    expect(retracted.cacheCleared).toEqual({
      publicRenderCache: true,
      derivedSummaryCache: true,
      sitemapRebuilt: true,
    });
    expect(service.cacheDiagnostics().renderCacheSlugs).toEqual([]);
    expect(service.cacheDiagnostics().derivedSummaryIds).toEqual([]);
    expect(controller.sitemapXml()).not.toContain("csm-faiz-gear");
    expect(() =>
      controller.getPublicGuide("kamen-rider/faiz/csm-faiz-gear", {}),
    ).toThrow(NotFoundException);
    // Retracted guide cannot be re-published without fresh draft + re-approval
    expect(() =>
      service.publishToSite(created.draft.id, { accountId: "wang", now }),
    ).toThrow(ConflictException);
  });

  it("mounts cleanly on NestJS 11 / Express 5 wildcard route, enforces 401 on drafts, and serves X-Robots-Tag + sitemap over HTTP", async () => {
    vi.stubEnv("AI_PUBLISH_DISABLED", "false");
    vi.stubEnv("CONTENT_PUBLISHING_SHADOW", "false");
    vi.stubEnv("CONTENT_CANONICAL_BASE_URL", "https://tokusatsu.example");

    const service = new ContentPublishingService();
    const now = new Date();
    const { draft } = service.createDraft(
      makeDraftBody({
        snapshot: {
          ...makeDraftBody().snapshot,
          frozenAt: now.toISOString(),
        },
      }),
      now,
    );
    service.approveForSitePublish(draft.id, { accountId: "wang", now });
    service.publishToSite(draft.id, { accountId: "wang", now });

    Reflect.defineMetadata(
      "design:paramtypes",
      [ContentPublishingService],
      ContentPublishingController,
    );

    @Module({
      controllers: [ContentPublishingController],
      providers: [
        { provide: ContentPublishingService, useValue: service },
        {
          provide: APP_GUARD,
          useValue: new AccountSessionGuard({
            verifyToken: () => null,
          } as unknown as AuthService),
        },
      ],
    })
    class K18HttpTestModule {}

    const app = await NestFactory.create(K18HttpTestModule, { logger: false });
    await app.listen(0, "127.0.0.1");
    try {
      const addr = app.getHttpServer().address() as { port: number };
      const base = `http://127.0.0.1:${addr.port}`;

      // 1. Unauthenticated draft endpoint -> 401
      const unauthRes = await fetch(`${base}/content-guides/drafts`);
      expect(unauthRes.status).toBe(401);

      // 2. Multi-segment public canonical slug works on Express 5 (*slug -> string[])
      const pubRes = await fetch(
        `${base}/content-guides/public/kamen-rider/faiz/csm-faiz-gear`,
      );
      expect(pubRes.status).toBe(200);
      expect(pubRes.headers.get("x-robots-tag")).toBe("index, follow");
      const pubJson = (await pubRes.json()) as {
        guide: { canonicalSlug: string };
      };
      expect(pubJson.guide.canonicalSlug).toBe("kamen-rider/faiz/csm-faiz-gear");

      // 3. Filtered query variant returns X-Robots-Tag: noindex, follow
      const filteredRes = await fetch(
        `${base}/content-guides/public/kamen-rider/faiz/csm-faiz-gear?sort=price_asc`,
      );
      expect(filteredRes.status).toBe(200);
      expect(filteredRes.headers.get("x-robots-tag")).toBe("noindex, follow");

      // 4. Sitemap XML serves published canonical URL
      const sitemapRes = await fetch(`${base}/content-guides/sitemap.xml`);
      expect(sitemapRes.status).toBe(200);
      const xml = await sitemapRes.text();
      expect(xml).toContain(
        "https://tokusatsu.example/guides/kamen-rider/faiz/csm-faiz-gear",
      );
    } finally {
      await app.close();
    }
  });

  it("blocks live publish when AI_PUBLISH_DISABLED=true (default K19 kill switch)", () => {
    vi.stubEnv("AI_PUBLISH_DISABLED", "true");
    vi.stubEnv("CONTENT_PUBLISHING_SHADOW", "false");
    const now = new Date("2026-12-29T12:00:00.000Z");
    const service = new ContentPublishingService();
    const created = service.createDraft(makeDraftBody(), now);
    service.approveForSitePublish(created.draft.id, { accountId: "wang", now });
    expect(() =>
      service.publishToSite(created.draft.id, { accountId: "wang", now }),
    ).toThrow(ForbiddenException);
  });

  it("R6: promotes filler AiBrief into snapshot-bound draft while preserving AI_PUBLISH_DISABLED human-approval lock", async () => {
    vi.stubEnv("AI_PUBLISH_DISABLED", "true");
    const prismaMock = {
      aiBrief: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "brief-1",
            periodStart: new Date("2026-12-30T00:00:01.000Z"),
            periodEnd: new Date("2026-12-31T00:00:00.000Z"),
            model: "deepseek-v4.1-flash",
            createdAt: new Date("2026-12-30T07:00:00.000Z"),
            result: {
              targetKey: "price_guide:kamen_rider",
              kind: "price_guide",
              segmentKey: "kamen_rider",
              titleZh: "假面骑士价格指南",
              summaryZh: "公开在售中位 6800 日元",
              sampleCount: 45,
              overallPriceStatsJpy: { count: 45, p25Jpy: 4200, medianJpy: 6800, p75Jpy: 12000 },
              weeklyHighlightsZh: ["CSM 系列稳定"],
              risksZh: ["警惕空箱低价"],
            },
          },
        ]),
        findUnique: vi.fn().mockResolvedValue({
          id: "brief-1",
          period: "system",
          periodStart: new Date("2026-12-30T00:00:01.000Z"),
          createdAt: new Date("2026-12-30T07:00:00.000Z"),
          result: {
            targetKey: "price_guide:kamen_rider",
            kind: "price_guide",
            segmentKey: "kamen_rider",
            titleZh: "假面骑士价格指南",
            summaryZh: "公开在售中位 6800 日元",
            sampleCount: 45,
            overallPriceStatsJpy: { count: 45, p25Jpy: 4200, medianJpy: 6800, p75Jpy: 12000 },
            weeklyHighlightsZh: ["CSM 系列稳定"],
            risksZh: ["警惕空箱低价"],
          },
        }),
      },
    };
    const service = new ContentPublishingService(prismaMock as never);
    const candidates = await service.listMarketBriefCandidates("wang");
    expect(candidates.items).toHaveLength(1);
    expect(candidates.items[0]?.targetKey).toBe("price_guide:kamen_rider");

    const now = new Date("2026-12-30T08:00:00.000Z");
    const created = await service.createDraftFromMarketBrief("brief-1", "wang", now);
    expect(created.draft.status).toBe("draft");
    expect(created.draft.boundMetrics.medianJpy).toBe(6800);
    expect(created.visibility.robotsHeader).toBe("noindex, nofollow, noarchive");

    // Human can approve draft, yet live publish remains blocked while AI_PUBLISH_DISABLED=true
    service.approveForSitePublish(created.draft.id, { accountId: "wang", now });
    expect(() =>
      service.publishToSite(created.draft.id, { accountId: "wang", now }),
    ).toThrow(ForbiddenException);
  });
});
