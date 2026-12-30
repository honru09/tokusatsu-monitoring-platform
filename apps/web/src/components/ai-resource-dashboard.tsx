"use client";

import React from "react";
import styles from "./governance-panels.module.css";

// Design Read: Operational dual-board AI resource dashboard for two partners,
// aligned with DESIGN.md rounded cards, dark numeric bricks, and tabular telemetry.

export type AiResourceDashboardData = {
  provider: string;
  model: string;
  resetAt?: string;
  sprintForecast?: {
    remainingUtcMinutes: number;
    availableSlots: number;
    effectiveRpm: number;
    usableSlotSecondsRemaining: number;
    eligibleRequestCount: number;
    reachableTokens: number;
    projectedEndOfDayTokens: number;
    limitingFactor: string;
    unusedReason: string;
  } | null;
  sprintGate?: {
    usageRatio: number;
    quotaBand: string;
    sprintAllowed: boolean;
    urgentRealtimeAllowed: boolean;
    blockers: string[];
    reasons: string[];
  } | null;
  dashboards?: {
    utilizationAndStability: {
      utilizationPct: number;
      verifiedDailyTokens: number;
      effectiveDailyLimit: number;
      rollingRpmPeak: number;
      utilizationGapTokens: number;
      stability: {
        rate429Count: number;
        quota429Count: number;
        unreconciledTokens: number;
        coreRefreshP95Ms: number;
        zeroToleranceViolations: {
          allClean: boolean;
        };
      };
    };
    businessValue: {
      data: {
        verifiedAssetsPerMillionTokens: number | null;
        qualifiedPassRate: number | null;
      };
      humanEfficiency: {
        qualifiedCandidatesPerHour: number | null;
        netSavedMinutes: number;
      };
      ranking: {
        top20HitRate: number | null;
        top20ApprovedCount: number;
      };
      operationsAndSelfImprovement: {
        realizedContribution30dJpy: number;
        ruleNetSavedMinutes: number;
      };
    };
  } | null;
};

export type AiResourceDashboardProps = {
  data: AiResourceDashboardData | null;
  loading?: boolean;
  error?: string | null;
  onRefresh?: () => void;
};

export function AiResourceDashboard({
  data,
  loading = false,
  error = null,
  onRefresh,
}: AiResourceDashboardProps) {
  if (loading) {
    return (
      <section
        aria-label="AI 资源与双看板"
        data-testid="ai-resource-dashboard-loading"
        className={styles.panel}
      >
        <div className={styles.emptyCard}>
          <p className={styles.emptyTitle}>正在同步双看板数据…</p>
          <p className={styles.emptyBody}>
            正在向后端读取 AI 额度账、槽秒预测与业务产出快照，请稍候片刻。
          </p>
        </div>
      </section>
    );
  }

  if (error) {
    return (
      <section
        role="alert"
        aria-label="AI 资源与双看板错误"
        data-testid="ai-resource-dashboard-error"
        className={styles.panel}
      >
        <div className={`${styles.banner} ${styles.bannerDanger}`}>
          <div>资源看板加载失败: {error}</div>
        </div>
        {onRefresh && (
          <div className={styles.actionsRow}>
            <button
              type="button"
              onClick={onRefresh}
              className={styles.dangerBtn}
            >
              重试加载
            </button>
          </div>
        )}
      </section>
    );
  }

  if (!data || !data.dashboards) {
    return (
      <section
        aria-label="AI 资源与双看板"
        data-testid="ai-resource-dashboard-empty"
        className={styles.panel}
      >
        <div className={styles.emptyCard}>
          <p className={styles.emptyTitle}>暂无可复算的 AI 额度与业务价值快照。</p>
          <p className={styles.emptyBody}>
            当前未读取到 MegaSeek 双看板指标，请确认后端 AI 网关已配置并产生调用记录后点击刷新重试。
          </p>
        </div>
        {onRefresh && (
          <div className={styles.actionsRow}>
            <button
              type="button"
              onClick={onRefresh}
              className={styles.secondaryBtn}
            >
              刷新双看板
            </button>
          </div>
        )}
      </section>
    );
  }

  const u = data.dashboards.utilizationAndStability;
  const b = data.dashboards.businessValue;
  const gate = data.sprintGate;
  const forecast = data.sprintForecast;

  return (
    <section
      aria-label="AI 条件冲刺与双看板 (K16)"
      data-testid="ai-resource-dashboard"
      className={styles.panel}
    >
      <header className={styles.panelHeader}>
        <div className={styles.panelTitleGroup}>
          <h3 className={styles.panelTitle}>
            AI 资源监控与双看板 ({data.provider} / {data.model})
          </h3>
          <p className={styles.panelSub}>
            UTC 零点重置: {data.resetAt ?? "每日 00:00 UTC"} · 80% 降速 / 95% 仅保留紧急实时
          </p>
        </div>
        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            className={styles.secondaryBtn}
          >
            刷新双看板
          </button>
        )}
      </header>

      {gate && (
        <div
          data-testid="k16-sprint-gate-banner"
          className={`${styles.banner} ${gate.sprintAllowed ? styles.bannerSuccess : styles.bannerWarning}`}
        >
          <strong>
            冲刺闸门: {gate.sprintAllowed ? "条件放量已开启" : "已拦截放量"} (区间:{" "}
            {gate.quotaBand}, 实时急件:{" "}
            {gate.urgentRealtimeAllowed ? "允许" : "暂停"})
          </strong>
          {gate.reasons.length > 0 && (
            <div style={{ marginTop: "4px" }}>
              阻断原因: {gate.reasons.join("；")}
            </div>
          )}
        </div>
      )}

      {forecast && (
        <div
          data-testid="k16-capacity-forecast"
          className={styles.brickGrid}
        >
          <div className={styles.brick}>
            <span className={styles.brickLabel}>剩余槽秒 / 槽位</span>
            <strong className={styles.brickValue}>
              {forecast.usableSlotSecondsRemaining.toLocaleString("zh-CN")}s
            </strong>
            <span className={styles.brickMeta}>
              {forecast.availableSlots} 槽 · {forecast.effectiveRpm} RPM
            </span>
          </div>
          <div className={styles.brick}>
            <span className={styles.brickLabel}>合格库存请求 / 可达量</span>
            <strong className={styles.brickValue}>
              {forecast.eligibleRequestCount.toLocaleString("zh-CN")} 次
            </strong>
            <span className={styles.brickMeta}>
              可达 {forecast.reachableTokens.toLocaleString("zh-CN")} tokens
            </span>
          </div>
          <div className={styles.brick}>
            <span className={styles.brickLabel}>瓶颈与闲置归因</span>
            <strong className={styles.brickValue}>
              {forecast.limitingFactor}
            </strong>
            <span className={styles.brickMeta}>{forecast.unusedReason}</span>
          </div>
        </div>
      )}

      <div className={styles.dualGrid}>
        <div
          data-testid="k16-board-utilization-stability"
          className={styles.subCard}
        >
          <strong className={styles.subCardTitle}>看板一: 烧得满与烧得稳</strong>
          <ul className={styles.metricList}>
            <li>
              已核实利用率: {u.utilizationPct}% ({u.verifiedDailyTokens.toLocaleString("zh-CN")} /{" "}
              {u.effectiveDailyLimit.toLocaleString("zh-CN")})
            </li>
            <li>
              滚动 RPM 峰值: {u.rollingRpmPeak} · 可达差额:{" "}
              {u.utilizationGapTokens.toLocaleString("zh-CN")} tokens
            </li>
            <li>
              429 计数: 速率 {u.stability.rate429Count} / 日额{" "}
              {u.stability.quota429Count} · 对账差{" "}
              {u.stability.unreconciledTokens.toLocaleString("zh-CN")}
            </li>
            <li>
              核心刷新 p95: {u.stability.coreRefreshP95Ms}ms · 红线零容忍:{" "}
              {u.stability.zeroToleranceViolations.allClean ? "全部通过" : "存在违规"}
            </li>
          </ul>
        </div>

        <div
          data-testid="k16-board-business-value"
          className={styles.subCard}
        >
          <strong className={styles.subCardTitle}>看板二: 烧得值 (业务产出)</strong>
          <ul className={styles.metricList}>
            <li>
              每百万 token 新增验收资产:{" "}
              {b.data.verifiedAssetsPerMillionTokens ?? "待样本"} · 合格率:{" "}
              {b.data.qualifiedPassRate == null
                ? "待样本"
                : `${(b.data.qualifiedPassRate * 100).toFixed(1)}%`}
            </li>
            <li>
              每小时有效候选:{" "}
              {b.humanEfficiency.qualifiedCandidatesPerHour ?? "待样本"} · 净省人工:{" "}
              {b.humanEfficiency.netSavedMinutes} 分钟
            </li>
            <li>
              前 20 命中率:{" "}
              {b.ranking.top20HitRate == null
                ? "待盲评"
                : `${(b.ranking.top20HitRate * 100).toFixed(1)}% (${b.ranking.top20ApprovedCount} 件)`}
            </li>
            <li>
              30 日已实现贡献: ¥
              {b.operationsAndSelfImprovement.realizedContribution30dJpy.toLocaleString("ja-JP")}{" "}
              · 规则净省 {b.operationsAndSelfImprovement.ruleNetSavedMinutes} 分钟
            </li>
          </ul>
        </div>
      </div>
    </section>
  );
}
