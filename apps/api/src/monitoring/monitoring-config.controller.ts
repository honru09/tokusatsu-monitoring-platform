import { Body, Controller, Get, Param, Patch, Post } from "@nestjs/common";
import {
  CreateMonitoringCategoryDto,
  CreateMonitoringKeywordDto,
  MonitoringActorDto,
  UpdateMonitoringCategoryDto,
  UpdateMonitoringKeywordDto,
} from "./monitoring-config.dto.js";
import { MonitoringConfigService } from "./monitoring-config.service.js";

@Controller("monitoring")
export class MonitoringConfigController {
  constructor(private readonly config: MonitoringConfigService) {}

  @Get("config")
  get() {
    return this.config.get();
  }

  @Post("categories")
  createCategory(@Body() body: CreateMonitoringCategoryDto) {
    return this.config.createCategory(body);
  }

  @Patch("categories/:id")
  updateCategory(
    @Param("id") id: string,
    @Body() body: UpdateMonitoringCategoryDto,
  ) {
    return this.config.updateCategory(id, body);
  }

  @Post("keywords")
  createKeyword(@Body() body: CreateMonitoringKeywordDto) {
    return this.config.createKeyword(body);
  }

  @Patch("keywords/:id")
  updateKeyword(
    @Param("id") id: string,
    @Body() body: UpdateMonitoringKeywordDto,
  ) {
    return this.config.updateKeyword(id, body);
  }

  @Post("keywords/:id/run")
  run(@Param("id") id: string, @Body() body: MonitoringActorDto) {
    return this.config.run(id, body.accountId);
  }

  @Post("keywords/:id/reindex")
  reindex(@Param("id") id: string, @Body() body: MonitoringActorDto) {
    return this.config.reindex(id, body.accountId);
  }

  @Post("config/refresh")
  refresh(@Body() body: MonitoringActorDto) {
    return this.config.refresh(body.accountId);
  }

  @Get("k17/status")
  k17Status() {
    return this.config.getK17Status();
  }

  @Post("k17/accessory-candidates/evaluate")
  evaluateAccessoryCandidates(
    @Body()
    body: Parameters<MonitoringConfigService["evaluateAccessoryEvidence"]>[0],
  ) {
    return this.config.evaluateAccessoryEvidence(body);
  }

  @Post("k17/accessory-candidates/:candidateId/review")
  reviewAccessoryCandidate(
    @Param("candidateId") candidateId: string,
    @Body()
    body: {
      accountId: string;
      status: "approved" | "rejected";
      reason?: string;
    },
  ) {
    return this.config.reviewAccessoryCandidateDecision(candidateId, body);
  }

  @Post("k17/search-experiments/plan")
  planSearchExperiments(
    @Body()
    body: {
      candidates: Parameters<
        MonitoringConfigService["planSearchGainExperiments"]
      >[0]["candidates"];
      baselineSlots?: Parameters<
        MonitoringConfigService["planSearchGainExperiments"]
      >[0]["baselineSlots"];
      siteThrottleStatuses?: Parameters<
        MonitoringConfigService["planSearchGainExperiments"]
      >[0]["siteThrottleStatuses"];
    },
  ) {
    return this.config.planSearchGainExperiments(body);
  }

  @Post("k17/search-experiments/evaluate")
  evaluateSearchExperiments(
    @Body()
    body: Parameters<MonitoringConfigService["evaluateSearchGainExperiment"]>[0],
  ) {
    return this.config.evaluateSearchGainExperiment(body);
  }
}
