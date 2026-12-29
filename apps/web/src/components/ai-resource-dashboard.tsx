"use client";

import React from "react";

// Design Read: Operational dual-board AI resource dashboard for two partners,
// restrained tabular telemetry style, dial ENERGY 1 / RHYTHM 2 / MOTION 1.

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
        style={{
          padding: "16px",
          borderRadius: "12px",
          border: "1px solid rgba(20, 23, 26, 0.12)",
          background: "#ffffff",
          color: "#1f2933",
        }}
      >
        正在同步 AI 额度账、槽秒预测与双看板数据…
      </section>
    );
  }

  if (error) {
    return (
      <section
        role="alert"
        aria-label="AI 资源与双看板错误"
        data-testid="ai-resource-dashboard-error"
        style={{
          padding: "16px",
          borderRadius: "12px",
          border: "1px solid #fecaca",
          background: "#fef2f2",
          color: "#991b1b",
        }}
      >
        <div>资源看板加载失败: {error}</div>
        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            style={{
              marginTop: "8px",
              minHeight: "44px",
              padding: "0 14px",
              borderRadius: "8px",
              border: "1px solid #991b1b",
              background: "#ffffff",
              color: "#991b1b",
              cursor: "pointer",
            }}
          >
            重试加载
          </button>
        )}
      </section>
    );
  }

  if (!data || !data.dashboards) {
    return (
      <section
        aria-label="AI 资源与双看板"
        data-testid="ai-resource-dashboard-empty"
        style={{
          padding: "16px",
          borderRadius: "12px",
          border: "1px solid rgba(20, 23, 26, 0.12)",
          background: "#ffffff",
          color: "#52606d",
        }}
      >
        暂无可复算的 AI 额度与业务价值快照。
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
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "14px",
        padding: "16px",
        borderRadius: "12px",
        border: "1px solid rgba(20, 23, 26, 0.12)",
        background: "#ffffff",
        color: "#102a43",
        fontVariantNumeric: "tabular-nums",
      }}
    >
      <header
        style={{
          display: "flex",
          flexWrap: "wrap",
          justifyContent: "space-between",
          alignItems: "center",
          gap: "8px",
        }}
      >
        <div>
          <strong style={{ fontSize: "15px" }}>
            AI 资源监控与双看板 ({data.provider} / {data.model})
          </strong>
          <div style={{ fontSize: "12px", color: "#486581" }}>
            UTC 零点重置: {data.resetAt ?? "每日 00:00 UTC"} · 80% 降速 / 95% 仅保留紧急实时
          </div>
        </div>
        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            style={{
              minHeight: "44px",
              padding: "0 14px",
              borderRadius: "8px",
              border: "1px solid rgba(20, 23, 26, 0.2)",
              background: "#f8fafc",
              color: "#102a43",
              cursor: "pointer",
            }}
          >
            刷新双看板
          </button>
        )}
      </header>

      {gate && (
        <div
          data-testid="k16-sprint-gate-banner"
          style={{
            padding: "10px 12px",
            borderRadius: "8px",
            background: gate.sprintAllowed ? "#ecfdf5" : "#fffbeb",
            border: `1px solid ${gate.sprintAllowed ? "#a7f3d0" : "#fde68a"}`,
            color: gate.sprintAllowed ? "#065f46" : "#78350f",
            fontSize: "12px",
          }}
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
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
            gap: "8px",
            fontSize: "12px",
          }}
        >
          <div style={{ padding: "8px", borderRadius: "8px", background: "#f8fafc" }}>
            <div>剩余槽秒 / 槽位</div>
            <strong>
              {forecast.usableSlotSecondsRemaining.toLocaleString("zh-CN")}s (
              {forecast.availableSlots} 槽 · {forecast.effectiveRpm} RPM)
            </strong>
          </div>
          <div style={{ padding: "8px", borderRadius: "8px", background: "#f8fafc" }}>
            <div>合格库存请求 / 可达量</div>
            <strong>
              {forecast.eligibleRequestCount.toLocaleString("zh-CN")} 次 ·{" "}
              {forecast.reachableTokens.toLocaleString("zh-CN")} tokens
            </strong>
          </div>
          <div style={{ padding: "8px", borderRadius: "8px", background: "#f8fafc" }}>
            <div>瓶颈与闲置归因</div>
            <strong>
              {forecast.limitingFactor} / {forecast.unusedReason}
            </strong>
          </div>
        </div>
      )}

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
          gap: "12px",
        }}
      >
        <div
          data-testid="k16-board-utilization-stability"
          style={{
            padding: "12px",
            borderRadius: "10px",
            border: "1px solid rgba(20, 23, 26, 0.1)",
            background: "#f8fafc",
            fontSize: "12px",
          }}
        >
          <strong style={{ fontSize: "13px" }}>看板一: 烧得满与烧得稳</strong>
          <ul style={{ margin: "8px 0 0", paddingLeft: "18px", lineHeight: 1.7 }}>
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
          style={{
            padding: "12px",
            borderRadius: "10px",
            border: "1px solid rgba(20, 23, 26, 0.1)",
            background: "#f8fafc",
            fontSize: "12px",
          }}
        >
          <strong style={{ fontSize: "13px" }}>看板二: 烧得值 (业务产出)</strong>
          <ul style={{ margin: "8px 0 0", paddingLeft: "18px", lineHeight: 1.7 }}>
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
