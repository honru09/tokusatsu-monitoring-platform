import { Body, Controller, Get, Param, Post } from "@nestjs/common";
import { MonitoringService } from "./monitoring.service.js";

@Controller("monitoring")
export class MonitoringController {
  constructor(private readonly monitoring: MonitoringService) {}

  @Get("overview")
  overview() {
    return this.monitoring.overview();
  }

  @Get("diagnostics/local")
  localDiagnostics() {
    return this.monitoring.localCrawlerDiagnostics();
  }

  @Post("sources/:sourceKey/pause")
  pauseSource(
    @Param("sourceKey") sourceKey: string,
    @Body() body: { accountId?: string; reason?: string },
  ) {
    return this.monitoring.setSourcePaused(
      sourceKey,
      true,
      body?.accountId ?? "operator",
      body?.reason ?? "单渠道异常手动暂停",
    );
  }

  @Post("sources/:sourceKey/resume")
  resumeSource(
    @Param("sourceKey") sourceKey: string,
    @Body() body: { accountId?: string; reason?: string },
  ) {
    return this.monitoring.setSourcePaused(
      sourceKey,
      false,
      body?.accountId ?? "operator",
      body?.reason ?? "恢复来源抓取",
    );
  }

  @Get("rule-experiments")
  listRuleExperiments() {
    return this.monitoring.listRuleExperiments();
  }

  @Post("rule-experiments/propose")
  proposeRuleExperiments(
    @Body()
    body: {
      errorCases: Array<{
        sampleId: string;
        physicalUnitGroupId: string;
        sourceKey: string;
        text: string;
        errorCode: string;
        targetField: string;
        expectedValue: string;
        humanReviewNote?: string | null;
        isCounterExample?: boolean;
        isInsufficientEvidence?: boolean;
      }>;
      evalSamples?: Array<{
        sampleId: string;
        physicalUnitGroupId: string;
        sourceKey: string;
        text: string;
        groundTruthMatch: boolean;
        baselinePredictedMatch: boolean;
        isCounterExample?: boolean;
        split: "dev" | "val" | "frozen";
      }>;
    },
  ) {
    return this.monitoring.proposeAndEvaluateRules(body);
  }

  @Post("rule-experiments/:ruleId/approve")
  approveRule(
    @Param("ruleId") ruleId: string,
    @Body() body: { accountId?: string },
  ) {
    return this.monitoring.approveRuleExperiment(
      ruleId,
      body?.accountId ?? "operator",
    );
  }

  @Post("rule-experiments/:ruleId/canary-check")
  canaryCheck(
    @Param("ruleId") ruleId: string,
    @Body()
    body: {
      sampleCount: number;
      falsePositiveRate: number;
      counterExampleHits: number;
      unknownRateSpike: number;
    },
  ) {
    return this.monitoring.checkRuleCanary(ruleId, body);
  }

  @Post("rule-experiments/:ruleId/revoke")
  revokeRule(
    @Param("ruleId") ruleId: string,
    @Body() body: { accountId?: string; reason?: string },
  ) {
    return this.monitoring.revokeRuleExperiment(
      ruleId,
      body?.accountId ?? "operator",
      body?.reason ?? "人工撤销规则",
    );
  }
}
