import { timingSafeEqual } from "node:crypto";
import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Headers,
  HttpCode,
  Optional,
  Param,
  Post,
  Query,
} from "@nestjs/common";
import { AiGatewayService } from "./ai-gateway.service.js";
import {
  AiFeedbackDto,
  AssistantChatDto,
  ImageAnalysisDto,
  InternalExecuteDto,
  InternalFillerRunDto,
  InternalProductExecuteDto,
} from "./ai.dto.js";
import { AiFillerService } from "./ai-filler.service.js";
import { AiSystemService } from "./ai-system.service.js";
import { ProductAiService } from "./product-ai.service.js";
import { PublicAiAccess } from "./public-ai-access.guard.js";
import {
  internalGatewayResponseSchema,
  internalProductResponseSchema,
} from "./ai-internal-response-contracts.js";

@Controller("ai")
export class AiController {
  constructor(
    private readonly system: AiSystemService,
    private readonly gateway: AiGatewayService,
    private readonly productAi: ProductAiService,
    @Optional() private readonly filler?: AiFillerService,
  ) {}

  @Get("resources")
  async resources() {
    const [status, filler] = await Promise.all([
      this.gateway.resourceStatus(),
      this.filler ? this.filler.fillerStatus() : Promise.resolve(undefined),
    ]);
    if (!filler) return status;
    // Re-forecast using live filler remaining inventory when available
    if (
      status.provider === "megaseek" &&
      typeof this.gateway.sprintAndDashboardSnapshot === "function"
    ) {
      const enriched = await this.gateway.sprintAndDashboardSnapshot({
        inventory: [
          {
            category: "title",
            eligibleItems: filler.queues.backfill.remaining,
            avgBatchSize: 30,
            avgTokensPerRequest: 4_500,
            avgServiceSeconds: 10,
            whitelistedForLateBorrow: true,
          },
          {
            category: "detail",
            eligibleItems: filler.queues.deep_analysis.remaining,
            avgBatchSize: 8,
            avgTokensPerRequest: 9_600,
            avgServiceSeconds: 20,
            whitelistedForLateBorrow: true,
          },
          {
            category: "match",
            eligibleItems: filler.queues.duplicate_detection.remaining,
            avgBatchSize: 6,
            avgTokensPerRequest: 12_500,
            avgServiceSeconds: 15,
            whitelistedForLateBorrow: true,
          },
        ],
      });
      return {
        ...status,
        learnedConcurrencyCap:
          "learnedConcurrencyCap" in status
            ? status.learnedConcurrencyCap
            : (filler.learnedConcurrencyCap ?? null),
        capReason:
          "capReason" in status
            ? status.capReason
            : (filler.capReason ?? null),
        capUntil:
          "capUntil" in status
            ? status.capUntil
            : (filler.capUntil ?? null),
        probeState:
          "probeState" in status
            ? status.probeState
            : (filler.probeState ?? "inactive"),
        batchBoostActive: filler.batchBoostActive ?? false,
        batchBoost: filler.batchBoost ?? null,
        filler,
        sprintForecast: enriched.sprintForecast ?? status.sprintForecast,
        sprintGate: enriched.sprintGate ?? status.sprintGate,
        dashboards: enriched.dashboards ?? status.dashboards,
      };
    }
    return {
      ...status,
      learnedConcurrencyCap:
        "learnedConcurrencyCap" in status
          ? status.learnedConcurrencyCap
          : (filler.learnedConcurrencyCap ?? null),
      capReason:
        "capReason" in status
          ? status.capReason
          : (filler.capReason ?? null),
      capUntil:
        "capUntil" in status
          ? status.capUntil
          : (filler.capUntil ?? null),
      probeState:
        "probeState" in status
          ? status.probeState
          : (filler.probeState ?? "inactive"),
      batchBoostActive: filler.batchBoostActive ?? false,
      batchBoost: filler.batchBoost ?? null,
      filler,
    };
  }

  @Get("dashboards")
  async dashboards() {
    return this.gateway.sprintAndDashboardSnapshot();
  }

  @Get("metrics")
  @Header("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
  async prometheusMetrics() {
    return this.gateway.prometheusMetricsText();
  }

  @Get("baseline")
  async baseline() {
    return this.gateway.baselineStatus();
  }

  @Get("filler/status")
  async fillerStatus() {
    const [resources, filler] = await Promise.all([
      this.gateway.resourceStatus(),
      this.filler ? this.filler.fillerStatus() : Promise.resolve(null),
    ]);
    return {
      quotaState:
        "quotaState" in resources ? resources.quotaState : "normal",
      todayTokens: resources.todayTokens,
      dailyTokenLimit: resources.dailyTokenLimit,
      projectedDailyTokens:
        "projectedDailyTokens" in resources
          ? resources.projectedDailyTokens
          : null,
      recentHourSettledTokens:
        "recentHourSettledTokens" in resources
          ? resources.recentHourSettledTokens
          : null,
      recentHourSettledRatePerDay:
        "recentHourSettledRatePerDay" in resources
          ? resources.recentHourSettledRatePerDay
          : null,
      effectiveBgConcurrency:
        "effectiveBgConcurrency" in resources
          ? resources.effectiveBgConcurrency
          : (filler?.effectiveBgConcurrency ?? null),
      borrowedSlot:
        "borrowedSlot" in resources
          ? resources.borrowedSlot
          : (filler?.borrowedSlot ?? false),
      borrowBlockedReason:
        "borrowBlockedReason" in resources
          ? resources.borrowBlockedReason
          : (filler?.borrowBlockedReason ?? null),
      learnedConcurrencyCap:
        "learnedConcurrencyCap" in resources
          ? resources.learnedConcurrencyCap
          : (filler?.learnedConcurrencyCap ?? null),
      capReason:
        "capReason" in resources
          ? resources.capReason
          : (filler?.capReason ?? null),
      capUntil:
        "capUntil" in resources
          ? resources.capUntil
          : (filler?.capUntil ?? null),
      probeState:
        "probeState" in resources
          ? resources.probeState
          : (filler?.probeState ?? "inactive"),
      concurrencyCap:
        "concurrencyCap" in resources
          ? resources.concurrencyCap
          : (filler?.concurrencyCap ?? null),
      tpmPacing:
        "tpmPacing" in resources
          ? resources.tpmPacing
          : (filler?.tpmPacing ?? null),
      batchBoostActive: filler?.batchBoostActive ?? false,
      batchBoost: filler?.batchBoost ?? null,
      rateLimitRecovery:
        "rateLimitRecovery" in resources
          ? resources.rateLimitRecovery
          : (filler?.rateLimitRecovery ?? null),
      dispatchPacing:
        "dispatchPacing" in resources ? resources.dispatchPacing : null,
      rampState:
        "rampState" in resources
          ? resources.rampState
          : (filler?.rampState ?? null),
      dispatchBurst15m:
        "dispatchBurst15m" in resources
          ? resources.dispatchBurst15m
          : (filler?.dispatchBurst15m ?? null),
      deadlineBudget:
        "deadlineBudget" in resources
          ? resources.deadlineBudget
          : (filler?.deadlineBudget ?? null),
      slotUtilization15m:
        "slotUtilization15m" in resources
          ? resources.slotUtilization15m
          : (filler?.slotUtilization15m ?? null),
      tokenBucket:
        "tokenBucket" in resources ? resources.tokenBucket : null,
      filler,
    };
  }

  @Post("internal/filler/run")
  runFillerInternal(
    @Headers("x-ai-internal-token") token: string | undefined,
    @Body() body: InternalFillerRunDto = {},
  ) {
    this.assertInternalToken(token);
    if (!this.filler) return { skipped: "filler_not_registered" };
    return this.filler.runFillerCycle({
      kind: body.kind ?? "auto",
      maxBatches: body.maxBatches,
      foregroundActive: body.foregroundActive,
      freshPendingCount: body.freshPendingCount,
    });
  }

  @Post("items/:id/read")
  @HttpCode(200)
  @PublicAiAccess("reading")
  readItem(@Param("id") id: string) { return this.system.readItem(id); }

  @Post("image-analysis")
  analyzeImages(
    @Headers("x-ai-internal-token") token: string | undefined,
    @Body() body: ImageAnalysisDto,
    @Query("itemId") itemId?: string,
  ) {
    this.assertInternalToken(token);
    return this.system.analyzeImages(body, itemId);
  }

  @Post("feedback/:itemId")
  feedback(@Param("itemId") itemId: string, @Body() body: AiFeedbackDto) {
    return this.system.feedback(itemId, body);
  }

  @Post("chat")
  @HttpCode(200)
  @PublicAiAccess("chat")
  chat(@Body() body: AssistantChatDto) {
    return this.system.chat(body);
  }

  @Post("internal/execute")
  executeInternal(
    @Headers("x-ai-internal-token") token: string | undefined,
    @Body() body: InternalExecuteDto,
  ) {
    this.assertInternalToken(token);
    const {
      responseSchemaId,
      responseSchemaVersion,
      responseSchema: _clientSchema,
      responseContract: _legacyContract,
      ...request
    } = body as InternalExecuteDto & {
      responseSchema?: unknown;
      responseContract?: unknown;
    };
    return this.gateway.executeJson({
      ...request,
      priority: request.priority ?? "background",
      responseSchema: internalGatewayResponseSchema(
        request.task,
        responseSchemaId,
        responseSchemaVersion,
      ),
    });
  }

  @Post("internal/product/execute")
  executeProductInternal(
    @Headers("x-ai-internal-token") token: string | undefined,
    @Body() body: InternalProductExecuteDto,
  ) {
    this.assertInternalToken(token);
    const {
      operation,
      responseSchemaId,
      responseSchemaVersion,
      expectedIds,
      responseSchema: _clientSchema,
      responseContract: _legacyContract,
      ...input
    } = body as InternalProductExecuteDto & {
      responseSchema?: unknown;
      responseContract?: unknown;
    };
    return this.productAi.execute(operation, {
      ...input,
      priority: input.priority ?? "background",
      responseSchema: internalProductResponseSchema(
        operation,
        responseSchemaId,
        responseSchemaVersion,
        expectedIds,
      ),
    });
  }

  @Post("internal/refresh-memory")
  refreshMemory(@Headers("x-ai-internal-token") token: string | undefined) {
    this.assertInternalToken(token);
    return this.system.refreshOperationalMemory();
  }

  private assertInternalToken(token?: string) {
    const expected = process.env.AI_INTERNAL_TOKEN?.trim();
    const expectedBytes = expected ? Buffer.from(expected) : undefined;
    const actualBytes = token ? Buffer.from(token) : undefined;
    if (
      !expectedBytes ||
      !actualBytes ||
      expectedBytes.length !== actualBytes.length ||
      !timingSafeEqual(expectedBytes, actualBytes)
    )
      throw new ForbiddenException("Invalid AI internal token");
  }
}
