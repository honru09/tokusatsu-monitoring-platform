"use client";

import React from "react";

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
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "12px",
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
          <strong>真值集与实验评价 (K14)</strong>
          <div style={{ fontSize: "12px", color: "#52606d" }}>
            时点快照: {asOf} · {shadowOnly ? "影子评价模式" : "正式门槛生效"}
          </div>
        </div>
        <span
          data-testid="frozen-isolation-badge"
          style={{
            padding: "4px 10px",
            borderRadius: "6px",
            fontSize: "12px",
            fontWeight: 600,
            background: partition.frozenIsolationVerified ? "#eef4f0" : "#fef2f2",
            color: partition.frozenIsolationVerified ? "#143627" : "#991b1b",
          }}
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
          style={{
            padding: "8px 12px",
            borderRadius: "8px",
            background: "#fffbeb",
            border: "1px solid #fde68a",
            color: "#78350f",
            fontSize: "12px",
          }}
        >
          <strong>抽样偏差提示: </strong>
          {candidatePool.biasWarnings.join("；")}
        </div>
      )}

      <div>
        <strong style={{ fontSize: "13px" }}>字段 95% 单侧置信下界与放行门槛</strong>
        <table
          style={{
            width: "100%",
            borderCollapse: "collapse",
            marginTop: "6px",
            fontSize: "12px",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          <thead>
            <tr style={{ borderBottom: "1px solid rgba(20,23,26,0.12)", textAlign: "left" }}>
              <th style={{ padding: "6px 4px" }}>字段</th>
              <th style={{ padding: "6px 4px" }}>独立簇 n</th>
              <th style={{ padding: "6px 4px" }}>错误数</th>
              <th style={{ padding: "6px 4px" }}>95% 下界</th>
              <th style={{ padding: "6px 4px" }}>目标</th>
              <th style={{ padding: "6px 4px" }}>结论</th>
            </tr>
          </thead>
          <tbody>
            {fieldBounds.map((row) => (
              <tr
                key={row.field}
                data-testid={`bound-row-${row.field}`}
                style={{ borderBottom: "1px solid rgba(20,23,26,0.06)" }}
              >
                <td style={{ padding: "6px 4px" }}>{row.field}</td>
                <td style={{ padding: "6px 4px" }}>{row.effectiveTrials}</td>
                <td style={{ padding: "6px 4px" }}>{row.errors}</td>
                <td style={{ padding: "6px 4px" }}>
                  {row.lowerBound == null
                    ? "样本不足"
                    : `${(row.lowerBound * 100).toFixed(2)}%`}
                </td>
                <td style={{ padding: "6px 4px" }}>
                  {(row.targetThreshold * 100).toFixed(1)}%
                </td>
                <td style={{ padding: "6px 4px", fontWeight: 600 }}>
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

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
          gap: "8px",
          fontSize: "12px",
          fontVariantNumeric: "tabular-nums",
        }}
      >
        <div style={{ padding: "8px", borderRadius: "8px", background: "#f8faf9" }}>
          <div>候选池状态 ({candidatePool.totalPoolCandidates} 件)</div>
          <strong>
            展示 {candidatePool.shownCount} · 拒绝/阈值下{" "}
            {candidatePool.rejectedOrBelowCutoffCount}
          </strong>
        </div>
        <div style={{ padding: "8px", borderRadius: "8px", background: "#f8faf9" }}>
          <div>人工耗时与人效</div>
          <strong>
            总计 {humanMinutes.totalHumanMinutes} 分钟 · 净省{" "}
            {humanMinutes.netSavedMinutes} 分钟
          </strong>
        </div>
        <div style={{ padding: "8px", borderRadius: "8px", background: "#f8faf9" }}>
          <div>30日已实现贡献 (未售批次不计收入)</div>
          <strong>
            已实现 ¥{batch30d.realizedContributionJpy.toLocaleString("ja-JP")} ·
            未售占用 ¥{batch30d.unsoldCapitalTiedUpJpy.toLocaleString("ja-JP")}
          </strong>
        </div>
      </div>
    </section>
  );
}
