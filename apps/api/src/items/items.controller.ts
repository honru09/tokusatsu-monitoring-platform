import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from "@nestjs/common";
import { ItemsService } from "./items.service.js";
import {
  AnalyzePurchaseLinksDto,
  AnalyzeUrlDto,
  DeleteItemDto,
  CreatePurchaseBundleDto,
  ItemChangesQuery,
  LinkPhysicalUnitDto,
  ListItemsQuery,
  ListPurchaseBundlesQuery,
  ListSellersQuery,
  PurchaseDto,
  RejectNeighborDto,
  RevokePhysicalUnitLinkDto,
  UpdatePurchaseBundleDto,
  UpdateItemDto,
} from "./items.dto.js";

@Controller("items")
export class ItemsController {
  constructor(private readonly items: ItemsService) {}

  @Get()
  list(@Query() query: ListItemsQuery) {
    return this.items.list(query);
  }

  @Post("analyze-url")
  analyzeUrl(@Body() body: AnalyzeUrlDto) {
    if (body.urls) {
      return this.items.analyzeUrl(
        body.url ? [body.url, ...body.urls] : body.urls,
      );
    }
    return this.items.analyzeUrl(body.url ?? "");
  }

  @Post("purchases/analyze-links")
  analyzePurchaseLinks(@Body() body: AnalyzePurchaseLinksDto) {
    return this.items.analyzePurchaseLinks(body.urls, body.amountsByUrl);
  }

  @Get("purchases/analyze-links/:jobId")
  purchaseLinkAnalysis(@Param("jobId") jobId: string) {
    return this.items.getPurchaseLinkAnalysis(jobId);
  }

  @Get("purchases/analyses")
  purchaseAnalyses() {
    return this.items.listPurchaseAnalyses();
  }

  @Post("purchases/bundles")
  createPurchaseBundle(@Body() body: CreatePurchaseBundleDto) {
    return this.items.createPurchaseBundle(body);
  }

  @Get("purchases/bundles")
  purchaseBundles(@Query() query: ListPurchaseBundlesQuery) {
    return this.items.listPurchaseBundles(query);
  }

  @Get("purchases/bundles/:id")
  purchaseBundle(@Param("id") id: string) {
    return this.items.getPurchaseBundle(id);
  }

  @Patch("purchases/bundles/:id")
  updatePurchaseBundle(
    @Param("id") id: string,
    @Body() body: UpdatePurchaseBundleDto,
  ) {
    return this.items.updatePurchaseBundle(id, body);
  }

  @Get("purchases")
  purchases() {
    return this.items.listPurchases();
  }

  @Get("changes")
  changes(@Query() query: ItemChangesQuery) {
    return this.items.changes(query.since);
  }

  @Get("sellers")
  sellers(@Query() query: ListSellersQuery) {
    return this.items.listSellers(
      query.search,
      query.page,
      query.limit,
      query.segment,
    );
  }

  @Get("sellers/:id")
  seller(
    @Param("id") id: string,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
  ) {
    return this.items.getSeller(id, Number(page ?? 1), Number(limit ?? 48));
  }

  @Get(":id")
  get(@Param("id") id: string) {
    return this.items.get(id);
  }

  @Patch(":id")
  update(@Param("id") id: string, @Body() body: UpdateItemDto) {
    return this.items.update(id, body);
  }

  @Delete(":id")
  remove(@Param("id") id: string, @Body() body: DeleteItemDto) {
    return this.items.removeItem(id, body ?? {});
  }

  @Post(":id/purchase")
  purchase(@Param("id") id: string, @Body() body: PurchaseDto) {
    return this.items.purchase(id, body);
  }

  @Get(":id/purchase/receipts/:receiptId")
  receipt(@Param("id") id: string, @Param("receiptId") receiptId: string) {
    return this.items.receipt(id, receiptId);
  }

  @Get(":id/entity-layering")
  entityLayering(@Param("id") id: string) {
    return this.items.getEntityLayering(id);
  }

  @Post(":id/entity-layering/reject-neighbor")
  rejectNeighbor(@Param("id") id: string, @Body() body: RejectNeighborDto) {
    return this.items.rejectEntityNeighbor(id, body);
  }

  @Post(":id/entity-layering/link-physical-unit")
  linkPhysicalUnit(@Param("id") id: string, @Body() body: LinkPhysicalUnitDto) {
    return this.items.linkPhysicalUnit(id, body);
  }

  @Post(":id/entity-layering/revoke-link")
  revokePhysicalUnitLink(
    @Param("id") id: string,
    @Body() body: RevokePhysicalUnitLinkDto,
  ) {
    return this.items.revokePhysicalUnitLink(id, body);
  }
}
