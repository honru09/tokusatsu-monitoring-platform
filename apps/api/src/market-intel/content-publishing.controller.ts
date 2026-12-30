import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  Post,
  Query,
  Res,
} from "@nestjs/common";
import {
  ContentPublishingService,
  type CreateContentDraftInput,
} from "./content-publishing.service.js";
import type { FrozenMarketSnapshot } from "@tokusatsu/shared";

@Controller("content-guides")
export class ContentPublishingController {
  constructor(private readonly content: ContentPublishingService) {}

  @Get("drafts")
  @Header("X-Robots-Tag", "noindex, nofollow, noarchive")
  listDrafts(@Query("accountId") accountId?: string) {
    return this.content.listDrafts(accountId);
  }

  @Get("brief-candidates")
  @Header("X-Robots-Tag", "noindex, nofollow, noarchive")
  listBriefCandidates(@Query("accountId") accountId?: string) {
    return this.content.listMarketBriefCandidates(accountId);
  }

  @Post("drafts/from-brief/:briefId")
  @Header("X-Robots-Tag", "noindex, nofollow, noarchive")
  createDraftFromBrief(
    @Param("briefId") briefId: string,
    @Body() body: { accountId?: string } = {},
  ) {
    return this.content.createDraftFromMarketBrief(briefId, body.accountId);
  }

  @Get("drafts/:id")
  @Header("X-Robots-Tag", "noindex, nofollow, noarchive")
  getDraft(
    @Param("id") id: string,
    @Query("accountId") accountId?: string,
  ) {
    return this.content.getDraft(id, accountId);
  }

  @Post("drafts")
  @Header("X-Robots-Tag", "noindex, nofollow, noarchive")
  createDraft(@Body() body: CreateContentDraftInput) {
    return this.content.createDraft(body);
  }

  @Post("drafts/:id/approve-publish")
  approveForSitePublish(
    @Param("id") id: string,
    @Body()
    body: {
      accountId?: string;
      note?: string;
      latestSnapshot?: FrozenMarketSnapshot;
    },
  ) {
    return this.content.approveForSitePublish(id, body);
  }

  @Post("drafts/:id/publish")
  publishToSite(
    @Param("id") id: string,
    @Body()
    body: {
      accountId?: string;
      latestSnapshot?: FrozenMarketSnapshot;
    },
  ) {
    return this.content.publishToSite(id, body);
  }

  @Post("drafts/:id/approve-external-push")
  approveExternalPush(
    @Param("id") id: string,
    @Body() body: { accountId?: string; note?: string },
  ) {
    return this.content.approveExternalPush(id, body);
  }

  @Post("drafts/:id/retract")
  retractGuide(
    @Param("id") id: string,
    @Body() body: { accountId?: string; reason?: string },
  ) {
    return this.content.retractGuide(id, body);
  }

  @Get("public/*slug")
  getPublicGuide(
    @Param("slug") slug: string | string[],
    @Query() query: Record<string, string | undefined>,
    @Res({ passthrough: true })
    res?: { setHeader?: (name: string, value: string) => void },
  ) {
    const normalizedSlug = Array.isArray(slug) ? slug.join("/") : String(slug ?? "");
    const hasFilterQueryParams = Object.keys(query ?? {}).length > 0;
    const result = this.content.getPublicGuideBySlug(
      normalizedSlug,
      hasFilterQueryParams,
    );
    res?.setHeader?.("X-Robots-Tag", result.visibility.robotsHeader);
    return result;
  }

  @Get("sitemap.xml")
  @Header("Content-Type", "application/xml; charset=utf-8")
  sitemapXml() {
    return this.content.getSitemapXml().xml;
  }
}
