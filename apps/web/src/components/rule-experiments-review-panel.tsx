"use client";

import React from "react";
import styles from "./governance-panels.module.css";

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
      className={styles.panel}
    >
      <header className={styles.panelHeader}>
        <div className={styles.panelTitleGroup}>
          <h3 className={styles.panelTitle}>规则实验审批与本地诊断 (K15)</h3>
          <p className={styles.panelSub}>
            纯本地归因与审查 (不经 MegaSeek · 不自动合并 main) ·{" "}
            {shadowOnly ? "默认影子运行" : "已批准灰度生效"}
          </p>
        </div>
        <span
          className={`${styles.pill} ${shadowOnly ? styles.pillWarning : styles.pillPositive}`}
        >
          {shadowOnly ? "影子模式" : "灰度生效中"}
        </span>
      </header>

      <div className={styles.stack}>
        <h4 className={styles.sectionHeading}>
          候选规则、反例、离线差异与撤销记录 (人审后才可灰度上线)
        </h4>
        {rules.length === 0 ? (
          <div className={styles.emptyCard} data-testid="rule-experiments-empty">
            <p className={styles.emptyTitle}>当前暂无待审或生效中的候选规则。</p>
            <p className={styles.emptyBody}>
              当系统从日常人工纠错中离线聚合出可验证规则提案时，会在这里展示正反例与历史影响供你人工批准。
            </p>
          </div>
        ) : (
          <div className={styles.stack}>
            {rules.map((rule) => (
              <article
                key={rule.ruleId}
                data-testid={`rule-card-${rule.ruleId}`}
                className={styles.itemCard}
              >
                <div className={styles.itemRow}>
                  <strong>
                    {rule.name} (v{rule.version})
                  </strong>
                  <span
                    data-testid={`rule-status-${rule.ruleId}`}
                    className={styles.pill}
                  >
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
                <div className={styles.actionsRow}>
                  {rule.status === "awaiting_human_approval" && onApproveRule && (
                    <button
                      type="button"
                      onClick={() => onApproveRule(rule.ruleId)}
                      className={styles.primaryBtn}
                    >
                      人工批准 (从 5% 灰度开始)
                    </button>
                  )}
                  {rule.status === "approved" && onRevokeRule && (
                    <button
                      type="button"
                      onClick={() => onRevokeRule(rule.ruleId)}
                      className={styles.dangerBtn}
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

      <div className={styles.stack}>
        <h4 className={styles.sectionHeading}>
          本地爬虫诊断与按来源暂停控制
        </h4>
        {diagnostics.length === 0 ? (
          <div className={styles.emptyCard} data-testid="diagnostics-empty">
            <p className={styles.emptyTitle}>当前暂无本地来源诊断数据。</p>
            <p className={styles.emptyBody}>
              待各商品渠道产生最近 24 小时抓取记录后，这里会按来源展示健康状态与独立暂停开关。
            </p>
          </div>
        ) : (
          <div className={styles.stack}>
            {diagnostics.map((src) => (
              <div
                key={src.sourceKey}
                data-testid={`diag-source-${src.sourceKey}`}
                className={styles.diagRow}
              >
                <div className={styles.diagInfo}>
                  <div className={styles.pillRow}>
                    <strong>
                      {src.displayName} ({src.enabled ? "运行中" : "已暂停"})
                    </strong>
                    <span
                      className={`${styles.pill} ${
                        src.cause === "healthy"
                          ? styles.pillPositive
                          : src.shouldAutoPauseRecommendation
                            ? styles.pillDanger
                            : styles.pillWarning
                      }`}
                    >
                      {CAUSE_LABELS[src.cause]}
                    </span>
                  </div>
                  <div>{src.summary}</div>
                </div>
                {onToggleSourcePause && (
                  <button
                    type="button"
                    onClick={() => onToggleSourcePause(src.sourceKey, src.enabled)}
                    className={src.enabled ? styles.secondaryBtn : styles.primaryBtn}
                  >
                    {src.enabled ? "暂停此来源" : "恢复此来源"}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
