// K15 Local Crawler Diagnostics & Per-Source Pause Engine
// Strictly local (ZERO MegaSeek calls, ZERO external network requests).
// Distinguishes:
//  1. page_structure_change (HTTP 200 ok, but DOM parse failure / field missing rate spikes)
//  2. single_channel_outage (one source has high network/5xx/timeout errors while peers healthy)
//  3. access_restricted (HTTP 403/429/CAPTCHA -> backoff or pause, NEVER bypass!)
//  4. demand_or_supply_shift (healthy HTTP & parser, only listing volume changed)
//  5. healthy

export type CrawlerDiagnosticCause =
  | "healthy"
  | "page_structure_change"
  | "single_channel_outage"
  | "access_restricted"
  | "demand_or_supply_shift";

export interface SourceCrawlTelemetryInput {
  sourceKey: string;
  displayName?: string;
  enabled: boolean;
  totalJobs: number;
  failedJobs: number;
  http200Count: number;
  http403Or429Count: number;
  http5xxOrTimeoutCount: number;
  parseFailureCount: number;
  /** Fraction of parsed listings missing required fields (title/price/status) [0..1]. */
  fieldMissingRate: number;
  baselineFieldMissingRate: number;
  candidatesFetched: number;
  baselineCandidatesFetched: number;
  sampleErrorCodes?: string[];
}

export interface SourceDiagnosticEntry {
  sourceKey: string;
  displayName: string;
  enabled: boolean;
  cause: CrawlerDiagnosticCause;
  severity: "info" | "warn" | "critical";
  recommendedAction:
    | "none"
    | "pause_source_and_offline_replay"
    | "pause_source_and_monitor"
    | "backoff_and_pause_no_bypass"
    | "observe_market_shift";
  shouldAutoPauseRecommendation: boolean;
  summary: string;
  metrics: {
    failureRate: number;
    parseFailureRate: number;
    accessRestrictedRate: number;
    networkOutageRate: number;
    fieldMissingDelta: number;
    candidateVolumeRatio: number | null;
  };
}

export interface LocalCrawlerDiagnosticsReport {
  contractVersion: "k15-diag-v1";
  generatedAt: string;
  megaseekCalls: 0;
  localOnly: true;
  autoMergeMainAllowed: false;
  healthySourceCount: number;
  degradedSourceCount: number;
  sources: SourceDiagnosticEntry[];
}

export function diagnoseCrawlerSourcesLocally(
  telemetry: readonly SourceCrawlTelemetryInput[],
  now: Date = new Date(),
): LocalCrawlerDiagnosticsReport {
  const preliminary = telemetry.map((src) => {
    const total = Math.max(0, src.totalJobs);
    const failureRate = total > 0 ? src.failedJobs / total : 0;
    const accessRestrictedRate =
      total > 0 ? src.http403Or429Count / total : 0;
    const networkOutageRate =
      total > 0 ? src.http5xxOrTimeoutCount / total : 0;
    const parseDenominator = Math.max(src.http200Count, src.candidatesFetched, 1);
    const parseFailureRate =
      src.http200Count > 0 || src.parseFailureCount > 0
        ? src.parseFailureCount / parseDenominator
        : 0;
    const fieldMissingDelta =
      src.fieldMissingRate - src.baselineFieldMissingRate;
    const candidateVolumeRatio =
      src.baselineCandidatesFetched > 0
        ? src.candidatesFetched / src.baselineCandidatesFetched
        : null;

    return {
      src,
      failureRate,
      accessRestrictedRate,
      networkOutageRate,
      parseFailureRate,
      fieldMissingDelta,
      candidateVolumeRatio,
    };
  });

  const healthyPeersCount = preliminary.filter(
    (p) =>
      p.networkOutageRate < 0.2 &&
      p.accessRestrictedRate < 0.2 &&
      p.parseFailureRate < 0.15,
  ).length;

  const sources: SourceDiagnosticEntry[] = preliminary.map((p) => {
    const { src } = p;
    const displayName = src.displayName ?? src.sourceKey;
    let cause: CrawlerDiagnosticCause = "healthy";
    let severity: SourceDiagnosticEntry["severity"] = "info";
    let recommendedAction: SourceDiagnosticEntry["recommendedAction"] = "none";
    let shouldAutoPauseRecommendation = false;
    let summary = `${displayName} 抓取与解析正常`;

    // 1. Access restriction (403/429/CAPTCHA): NEVER bypass, alert & pause/backoff
    if (p.accessRestrictedRate >= 0.25) {
      cause = "access_restricted";
      severity = "critical";
      recommendedAction = "backoff_and_pause_no_bypass";
      shouldAutoPauseRecommendation = true;
      summary = `${displayName} 触发访问受限 (403/429 占比 ${(p.accessRestrictedRate * 100).toFixed(0)}%)，建议立即降频或按来源暂停，严禁绕过限制`;
    }
    // 2. Page structure change: HTTP 200 ok, but parse failures or field missing spike
    else if (
      src.http200Count > 0 &&
      (p.parseFailureRate >= 0.2 || p.fieldMissingDelta >= 0.15)
    ) {
      cause = "page_structure_change";
      severity = "critical";
      recommendedAction = "pause_source_and_offline_replay";
      shouldAutoPauseRecommendation = true;
      summary = `${displayName} 疑似页面结构变化 (HTTP 200 正常但解析失败率 ${(p.parseFailureRate * 100).toFixed(0)}%、字段缺失上升 +${(p.fieldMissingDelta * 100).toFixed(0)}%)，建议暂停该来源并使用清理后的离线样本修复解析器`;
    }
    // 3. Single-channel outage (network / 5xx / timeout isolated to this source)
    else if (p.networkOutageRate >= 0.3 || p.failureRate >= 0.4) {
      cause = "single_channel_outage";
      severity = "critical";
      recommendedAction = "pause_source_and_monitor";
      shouldAutoPauseRecommendation = true;
      summary = `${displayName} 发生单渠道网络/5xx 故障 (故障率 ${(Math.max(p.networkOutageRate, p.failureRate) * 100).toFixed(0)}%，其余 ${healthyPeersCount} 个渠道正常)，建议仅暂停此渠道，不影响其他渠道`;
    }
    // 4. Demand or supply shift (HTTP & parser healthy, only listing count dropped/shifted)
    else if (
      p.candidateVolumeRatio !== null &&
      p.candidateVolumeRatio < 0.6
    ) {
      cause = "demand_or_supply_shift";
      severity = "warn";
      recommendedAction = "observe_market_shift";
      shouldAutoPauseRecommendation = false;
      summary = `${displayName} 抓取与解析健康，仅在架/新增供给量变化 (${(p.candidateVolumeRatio * 100).toFixed(0)}% of baseline)，勿误判为渠道故障`;
    }

    return {
      sourceKey: src.sourceKey,
      displayName,
      enabled: src.enabled,
      cause,
      severity,
      recommendedAction,
      shouldAutoPauseRecommendation,
      summary,
      metrics: {
        failureRate: Math.round(p.failureRate * 10000) / 10000,
        parseFailureRate: Math.round(p.parseFailureRate * 10000) / 10000,
        accessRestrictedRate: Math.round(p.accessRestrictedRate * 10000) / 10000,
        networkOutageRate: Math.round(p.networkOutageRate * 10000) / 10000,
        fieldMissingDelta: Math.round(p.fieldMissingDelta * 10000) / 10000,
        candidateVolumeRatio:
          p.candidateVolumeRatio !== null
            ? Math.round(p.candidateVolumeRatio * 10000) / 10000
            : null,
      },
    };
  });

  return {
    contractVersion: "k15-diag-v1",
    generatedAt: now.toISOString(),
    megaseekCalls: 0,
    localOnly: true,
    autoMergeMainAllowed: false,
    healthySourceCount: sources.filter((s) => s.cause === "healthy").length,
    degradedSourceCount: sources.filter(
      (s) => s.cause !== "healthy" && s.cause !== "demand_or_supply_shift",
    ).length,
    sources,
  };
}

export interface SourcePauseRecord {
  sourceKey: string;
  enabled: boolean;
  pausedAt: string | null;
  actor: string;
  reason: string;
}

export async function setCrawlerSourcePaused(params: {
  prismaClient: {
    source: {
      findUnique(args: any): Promise<any>;
      update(args: any): Promise<any>;
    };
  };
  sourceKey: string;
  paused: boolean;
  actor: string;
  reason: string;
  now?: Date;
}): Promise<SourcePauseRecord> {
  const now = params.now ?? new Date();
  const source = await params.prismaClient.source.findUnique({
    where: { key: params.sourceKey },
  });
  if (!source) {
    throw new Error(`Unknown crawler source: ${params.sourceKey}`);
  }
  await params.prismaClient.source.update({
    where: { key: params.sourceKey },
    data: {
      enabled: !params.paused,
      circuitOpenAt: params.paused ? now : null,
    },
  });
  return {
    sourceKey: params.sourceKey,
    enabled: !params.paused,
    pausedAt: params.paused ? now.toISOString() : null,
    actor: params.actor,
    reason: params.reason,
  };
}
