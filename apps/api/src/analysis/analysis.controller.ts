import { Body, Controller, Get, Headers, Param, Post, Query } from "@nestjs/common";
import type { AiRequestPriority } from "../ai/ai-gateway.service.js";
import { AnalysisService } from "./analysis.service.js";
import {
  BlindEvalRequestDto,
  LocalCostScenarioDto,
  TranslateDto,
} from "./analysis.dto.js";

function resolvePriority(
  header: string | undefined,
  costPolicy: string | undefined,
): AiRequestPriority | undefined {
  const normalized = header?.trim().toLowerCase();
  if (
    normalized === "realtime" ||
    normalized === "high" ||
    normalized === "background"
  )
    return normalized;
  return costPolicy === "free_only" ? "background" : undefined;
}

@Controller("analysis")
export class AnalysisController {
  constructor(private readonly analysis: AnalysisService) {}

  @Get("market")
  market() {
    return this.analysis.market();
  }

  @Get("channels/price-event-audit")
  channelPriceEventAudit() {
    return this.analysis.channelPriceEventAuditSpec();
  }

  @Get("item/:id/comparables")
  itemComparables(
    @Param("id") id: string,
    @Query("asOf") asOf?: string,
    @Query("requireSameCondition") requireSameCondition?: string,
  ) {
    return this.analysis.comparableMarket(id, {
      asOf,
      requireSameCondition: requireSameCondition === "true",
    });
  }

  @Post("item/:id/cost-scenario")
  itemCostScenario(
    @Param("id") id: string,
    @Body() body: LocalCostScenarioDto,
  ) {
    return this.analysis.costScenario(id, body);
  }

  @Get("evaluation/truth-report")
  truthEvaluationReport(
    @Query("asOf") asOf?: string,
    @Query("isolateByProductModel") isolateByProductModel?: string,
  ) {
    return this.analysis.truthEvaluationReport({
      asOf,
      isolateByProductModel: isolateByProductModel === "true",
    });
  }

  @Post("evaluation/blind-eval")
  blindTopKEvaluation(@Body() body: BlindEvalRequestDto) {
    return this.analysis.blindTopKEvaluation(body);
  }

  @Get("evaluation/telemetry-baseline")
  telemetryBaseline(
    @Query("windowDays") windowDays?: string,
    @Query("surface") surface?: string,
    @Query("searchExperimentId") searchExperimentId?: string,
  ) {
    return this.analysis.telemetryBaseline({
      windowDays: windowDays ? Number(windowDays) : undefined,
      surface,
      searchExperimentId,
    });
  }

  @Post("translate")
  translate(
    @Body() body: TranslateDto,
    @Query("costPolicy") costPolicy?: string,
    @Headers("x-ai-priority") priorityHeader?: string,
  ) {
    return this.analysis.translate(
      body,
      costPolicy === "free_only" ? "free_only" : undefined,
      resolvePriority(priorityHeader, costPolicy),
    );
  }

  @Get("item/:id")
  item(
    @Param("id") id: string,
    @Query("refresh") refresh?: string,
    @Query("costPolicy") costPolicy?: string,
    @Headers("x-ai-priority") priorityHeader?: string,
  ) {
    return this.analysis.itemTranslation(
      id,
      refresh === "true",
      costPolicy === "free_only" ? "free_only" : undefined,
      resolvePriority(priorityHeader, costPolicy),
    );
  }

  @Get("seller/:id")
  seller(
    @Param("id") id: string,
    @Query("targetPrice") targetPrice?: string,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
  ) {
    const parsed = targetPrice == null ? undefined : Number(targetPrice);
    return this.analysis.seller(
      id,
      parsed != null && Number.isFinite(parsed) && parsed >= 0
        ? parsed
        : undefined,
      Number(page ?? 1),
      Number(limit ?? 48),
    );
  }

  @Post("seller/:id/refresh")
  refreshSeller(@Param("id") id: string) {
    return this.analysis.refreshSeller(id);
  }
}
