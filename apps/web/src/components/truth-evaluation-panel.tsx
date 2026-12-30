"use client";

import React from "react";
import styles from "./governance-panels.module.css";

export type FieldConfidenceBoundView = {
  field: string;
  effectiveTrials: number;
  errors: number;
  lowerBound: number | null;
  targetThreshold: number;
  minZeroErrorSampleNeeded: number;
  status: "passed" | "insufficient_sample" | "below_threshold";
};

export type TruthEvaluationPanelProps = {
  asOf: string;
  shadowOnly: boolean;
  partition: {
    devCount: number;
    valCount: number;
    frozenCount: number;
    physicalClusterLeakCount: number;
    sameModelOverlapCount: number;
    frozenIsolationVerified: boolean;
  };
  fieldBounds: FieldConfidenceBoundView[];
  candidatePool: {
    totalPoolCandidates: number;
    shownCount: number;
    rejectedOrBelowCutoffCount: number;
    highScoreOnlyBiasDetected: boolean;
    biasWarnings: string[];
  };
  humanMinutes: {
    totalHumanMinutes: number;
    netSavedMinutes: number;
  };
  batch30d: {
    realizedContributionJpy: number;
    unsoldCapitalTiedUpJpy: number;
  };
};

export function TruthEvaluationPanel({
  asOf,
  shadowOnly,
  partition,
  fieldBounds,
  candidatePool,
  humanMinutes,
  batch30d,
}: TruthEvaluationPanelProps) {
  return (
    <section
      aria-label="真值集与实验评价监控"
      data-testid="truth-evaluation-panel"
      className={styles.panel}
    >
      <header className={styles.panelHeader}>
        <div className={styles.panelTitleGroup}>
          <h3 className={styles.panelTitle}>真值集与实验评价 (K14)</h3>
          <p className={styles.panelSub}>
            时点快照: {asOf} · {shadowOnly ? "影子评价模式" : "正式门槛生效"}
          </p>
        </div>
        <span
          data-testid="frozen-isolation-badge"
          className={`${styles.pill} ${partition.frozenIsolationVerified ? styles.pillPositive : styles.pillDanger}`}
        >
          {partition.frozenIsolationVerified
            ? `冻结集隔离正常 (dev ${partition.devCount} / val ${partition.valCount} / frozen ${partition.frozenCount})`
            : "警告: 检测到冻结集泄漏"}
        </span>
      </header>

      {candidatePool.highScoreOnlyBiasDetected && (
        <div
          role="alert"
          data-testid="sampling-bias-warning"
          className={`${styles.banner} ${styles.bannerWarning}`}
        >
          <strong>抽样偏差提示: </strong>
          {candidatePool.biasWarnings.join("；")}
        </div>
      )}

      <div className={styles.stack}>
        <h4 className={styles.sectionHeading}>
          字段 95% 单侧置信下界与放行门槛
        </h4>
        {fieldBounds.length === 0 ? (
          <div className={styles.emptyCard} data-testid="truth-bounds-empty">
            <p className={styles.emptyTitle}>当前暂无可评估的冻结集字段样本。</p>
            <p className={styles.emptyBody}>
              请先在选货或决策卡中积累人工纠错与复核标注，系统按实物簇完成切分后会自动计算 95% 置信下界。
            </p>
          </div>
        ) : (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>字段</th>
                  <th>独立簇 n</th>
                  <th>错误数</th>
                  <th>95% 下界</th>
                  <th>目标</th>
                  <th>结论</th>
                </tr>
              </thead>
              <tbody>
                {fieldBounds.map((row) => (
                  <tr key={row.field} data-testid={`bound-row-${row.field}`}>
                    <td>{row.field}</td>
                    <td>{row.effectiveTrials}</td>
                    <td>{row.errors}</td>
                    <td>
                      {row.lowerBound == null
                        ? "样本不足"
                        : `${(row.lowerBound * 100).toFixed(2)}%`}
                    </td>
                    <td>{(row.targetThreshold * 100).toFixed(1)}%</td>
                    <td style={{ fontWeight: 600 }}>
                      {row.status === "passed"
                        ? "达标"
                        : row.status === "insufficient_sample"
                          ? `样本不足未达标 (零错需 n>=${row.minZeroErrorSampleNeeded})`
                          : "精度未达标"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className={styles.brickGrid}>
        <div className={styles.brick}>
          <span className={styles.brickLabel}>
            候选池状态 ({candidatePool.totalPoolCandidates} 件)
          </span>
          <strong className={styles.brickValue}>
            展示 {candidatePool.shownCount}
          </strong>
          <span className={styles.brickMeta}>
            拒绝/阈值下 {candidatePool.rejectedOrBelowCutoffCount}
          </span>
        </div>
        <div className={styles.brick}>
          <span className={styles.brickLabel}>人工耗时与人效</span>
          <strong className={styles.brickValue}>
            总计 {humanMinutes.totalHumanMinutes} 分钟
          </strong>
          <span className={styles.brickMeta}>
            净省 {humanMinutes.netSavedMinutes} 分钟
          </span>
        </div>
        <div className={styles.brick}>
          <span className={styles.brickLabel}>
            30日已实现贡献 (未售批次不计收入)
          </span>
          <strong
            className={`${styles.brickValue} ${batch30d.realizedContributionJpy > 0 ? styles.brickValuePositive : ""}`}
          >
            已实现 ¥{batch30d.realizedContributionJpy.toLocaleString("ja-JP")}
          </strong>
          <span className={styles.brickMeta}>
            未售占用 ¥{batch30d.unsoldCapitalTiedUpJpy.toLocaleString("ja-JP")}
          </span>
        </div>
      </div>
    </section>
  );
}
