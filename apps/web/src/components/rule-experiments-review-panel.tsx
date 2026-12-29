"use client";

import React from "react";

export type RuleExperimentView = {
  ruleId: string;
  version: number;
  name: string;
  applicableSources: string[];
  operators: Array<{ op: string }>;
  positiveExamples: Array<{ text: string }>;
  counterExamples: Array<{ text: string }>;
  status: string;
  canaryPercent: number;
  offlineDiff?: {
    splitUsed: string;
    affectedHistoricalCount: number;
    counterExampleFalsePositives: number;
    passed: boolean;
    eliminationReasons: string[];
  } | null;
  revocationHistory: Array<{ reason: string }>;
};

export type LocalSourceDiagnosticView = {
  sourceKey: string;
  displayName: string;
  enabled: boolean;
  cause:
    | "healthy"
    | "page_structure_change"
    | "single_channel_outage"
    | "access_restricted"
    | "demand_or_supply_shift";
  summary: string;
  shouldAutoPauseRecommendation: boolean;
};

export type RuleExperimentsReviewPanelProps = {
  shadowOnly: boolean;
  rules: RuleExperimentView[];
  diagnostics: LocalSourceDiagnosticView[];
  onApproveRule?: (ruleId: string) => void;
  onRevokeRule?: (ruleId: string) => void;
  onToggleSourcePause?: (sourceKey: string, pause: boolean) => void;
};

const CAUSE_LABELS: Record<LocalSourceDiagnosticView["cause"], string> = {
  healthy: "正常",
  page_structure_change: "页面结构变化",
  single_channel_outage: "单渠道故障",
  access_restricted: "访问受限 (禁止绕过)",
  demand_or_supply_shift: "供需自然波动",
};

export function RuleExperimentsReviewPanel({
  shadowOnly,
  rules,
  diagnostics,
  onApproveRule,
  onRevokeRule,
  onToggleSourcePause,
}: RuleExperimentsReviewPanelProps) {
  return (
    <section
      aria-label="规则实验审批与本地诊断"
      data-testid="rule-experiments-review-panel"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "16px",
        padding: "14px",
        borderRadius: "12px",
        border: "1px solid rgba(20, 23, 26, 0.12)",
        background: "#ffffff",
      }}
    >
      <header
        style={{
          display: "flex",
          flexWrap: "wrap",
          justifyContent: "space-between",
          gap: "8px",
        }}
      >
        <div>
          <strong>规则实验审批与本地诊断 (K15)</strong>
          <div style={{ fontSize: "12px", color: "#52606d" }}>
            纯本地归因与审查 (不经 MegaSeek · 不自动合并 main) ·{" "}
            {shadowOnly ? "默认影子运行" : "已批准灰度生效"}
          </div>
        </div>
      </header>

      <div>
        <strong style={{ fontSize: "13px" }}>
          候选规则、反例、离线差异与撤销记录 (人审后才可灰度上线)
        </strong>
        {rules.length === 0 ? (
          <p style={{ margin: "6px 0 0", fontSize: "12px", color: "#52606d" }}>
            当前无待审或生效候选规则。
          </p>
        ) : (
          <div style={{ display: "grid", gap: "10px", marginTop: "8px" }}>
            {rules.map((rule) => (
              <article
                key={rule.ruleId}
                data-testid={`rule-card-${rule.ruleId}`}
                style={{
                  padding: "10px",
                  borderRadius: "10px",
                  border: "1px solid rgba(20, 23, 26, 0.1)",
                  background: "#f9fafb",
                  fontSize: "12px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "6px",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    gap: "8px",
                    flexWrap: "wrap",
                  }}
                >
                  <strong>
                    {rule.name} (v{rule.version})
                  </strong>
                  <span data-testid={`rule-status-${rule.ruleId}`}>
                    状态: {rule.status} · 灰度 {rule.canaryPercent}%
                  </span>
                </div>
                <div>
                  适用来源:{" "}
                  {rule.applicableSources.length > 0
                    ? rule.applicableSources.join(", ")
                    : "全部来源"}{" "}
                  · 操作符: {rule.operators.map((o) => o.op).join(" + ")}
                </div>
                <div>
                  正例 {rule.positiveExamples.length} 条 · 反例{" "}
                  {rule.counterExamples.length} 条 (
                  {rule.counterExamples.map((c) => c.text).join(" / ")})
                </div>
                {rule.offlineDiff && (
                  <div>
                    离线差异 ({rule.offlineDiff.splitUsed}): 影响历史{" "}
                    {rule.offlineDiff.affectedHistoricalCount} 条 · 反例误报{" "}
                    {rule.offlineDiff.counterExampleFalsePositives} 次 · 结论:{" "}
                    {rule.offlineDiff.passed
                      ? "通过离线挑战，待人工审批"
                      : `已淘汰 (${rule.offlineDiff.eliminationReasons.join("；")})`}
                  </div>
                )}
                {rule.revocationHistory.length > 0 && (
                  <div data-testid={`rule-revocations-${rule.ruleId}`}>
                    撤销/回退记录: {rule.revocationHistory.length} 次 (最近:{" "}
                    {rule.revocationHistory.at(-1)?.reason})
                  </div>
                )}
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                  {rule.status === "awaiting_human_approval" && onApproveRule && (
                    <button
                      type="button"
                      onClick={() => onApproveRule(rule.ruleId)}
                      style={{ minHeight: "44px", padding: "6px 12px" }}
                    >
                      人工批准 (从 5% 灰度开始)
                    </button>
                  )}
                  {rule.status === "approved" && onRevokeRule && (
                    <button
                      type="button"
                      onClick={() => onRevokeRule(rule.ruleId)}
                      style={{ minHeight: "44px", padding: "6px 12px" }}
                    >
                      立即撤销回退
                    </button>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
      </div>

      <div>
        <strong style={{ fontSize: "13px" }}>
          本地爬虫诊断与按来源暂停控制
        </strong>
        <div style={{ display: "grid", gap: "8px", marginTop: "8px" }}>
          {diagnostics.map((src) => (
            <div
              key={src.sourceKey}
              data-testid={`diag-source-${src.sourceKey}`}
              style={{
                display: "flex",
                flexWrap: "wrap",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "8px",
                padding: "8px 10px",
                borderRadius: "8px",
                border: "1px solid rgba(20, 23, 26, 0.1)",
                fontSize: "12px",
              }}
            >
              <div>
                <strong>
                  {src.displayName} ({src.enabled ? "运行中" : "已暂停"})
                </strong>{" "}
                · [{CAUSE_LABELS[src.cause]}] {src.summary}
              </div>
              {onToggleSourcePause && (
                <button
                  type="button"
                  onClick={() => onToggleSourcePause(src.sourceKey, src.enabled)}
                  style={{ minHeight: "44px", padding: "6px 12px" }}
                >
                  {src.enabled ? "暂停此来源" : "恢复此来源"}
                </button>
              )}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
