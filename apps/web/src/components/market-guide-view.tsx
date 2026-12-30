"use client";

import React from "react";

// Design Read: Snapshot-backed market price guide & editorial visibility shell
// inside the existing web app (no second site), dial ENERGY 1 / RHYTHM 2 / MOTION 1.

export type MarketGuideViewProps = {
  guide: {
    id: string;
    canonicalSlug: string;
    titleZh: string;
    summaryZh: string;
    bodyZh: string;
    status: "draft" | "fact_checked" | "approved_site" | "published" | "retracted";
    snapshotHash: string;
    frozenAt: string;
    boundMetrics: {
      currentPeriodSampleCount: number;
      priorPeriodSampleCount: number | null;
      medianJpy: number;
      p25Jpy: number;
      p75Jpy: number;
      trendPct: number | null;
      trendDirection: string;
    };
    sitePublishApproved?: boolean;
    externalPushApproved?: boolean;
  } | null;
  isAuthenticated: boolean;
  loading?: boolean;
  error?: string | null;
  onApproveSitePublish?: (id: string) => void;
  onApproveExternalPush?: (id: string) => void;
  onRetract?: (id: string) => void;
};

export type MarketGuideViewModel = NonNullable<MarketGuideViewProps["guide"]>;

export function MarketGuideView({
  guide,
  isAuthenticated,
  loading = false,
  error = null,
  onApproveSitePublish,
  onApproveExternalPush,
  onRetract,
}: MarketGuideViewProps) {
  if (loading) {
    return (
      <section
        aria-label="行情指南加载中"
        data-testid="market-guide-loading"
        style={{
          padding: "16px",
          borderRadius: "12px",
          border: "1px solid rgba(20, 23, 26, 0.12)",
          background: "#ffffff",
        }}
      >
        正在校验快照一致性与访问权限…
      </section>
    );
  }

  if (error) {
    return (
      <section
        role="alert"
        data-testid="market-guide-error"
        style={{
          padding: "16px",
          borderRadius: "12px",
          border: "1px solid #fecaca",
          background: "#fef2f2",
          color: "#991b1b",
        }}
      >
        指南加载失败: {error}
      </section>
    );
  }

  if (!guide) {
    return (
      <section
        data-testid="market-guide-empty"
        style={{
          padding: "16px",
          borderRadius: "12px",
          border: "1px solid rgba(20, 23, 26, 0.12)",
          background: "#ffffff",
          color: "#52606d",
        }}
      >
        当前没有可展示的行情指南快照。
      </section>
    );
  }

  const isDraftOrRetracted = guide.status !== "published";
  if (isDraftOrRetracted && !isAuthenticated) {
    return (
      <section
        role="alert"
        data-testid="market-guide-unauthorized"
        data-robots="noindex, nofollow, noarchive"
        style={{
          padding: "16px",
          borderRadius: "12px",
          border: "1px solid #fde68a",
          background: "#fffbeb",
          color: "#78350f",
        }}
      >
        <strong>未授权访问已拦截 (401)</strong>
        <p style={{ margin: "6px 0 0", fontSize: "13px" }}>
          未发布或已撤回的草稿需登录后查看，且禁止搜索引擎索引 (noindex)。
        </p>
      </section>
    );
  }

  const robotsDirective = isDraftOrRetracted
    ? "noindex, nofollow, noarchive"
    : "index, follow";

  return (
    <article
      aria-label={guide.titleZh}
      data-testid="market-guide-view"
      data-status={guide.status}
      data-robots={robotsDirective}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "12px",
        padding: "16px",
        borderRadius: "12px",
        border: "1px solid rgba(20, 23, 26, 0.12)",
        background: "#ffffff",
        color: "#102a43",
        fontVariantNumeric: "tabular-nums",
      }}
    >
      {isDraftOrRetracted && (
        <div
          data-testid="market-guide-draft-banner"
          style={{
            padding: "8px 12px",
            borderRadius: "8px",
            background: "#fffbeb",
            border: "1px solid #fde68a",
            color: "#78350f",
            fontSize: "12px",
          }}
        >
          内部草稿/撤回视图 ({guide.status}) · 仅授权成员可见 · 禁止索引 ({robotsDirective}) · 不计入 sitemap
        </div>
      )}

      <header>
        <h2 style={{ margin: 0, fontSize: "18px" }}>{guide.titleZh}</h2>
        <div style={{ marginTop: "4px", fontSize: "12px", color: "#486581" }}>
          快照校验码: {guide.snapshotHash} · 冻结时间: {guide.frozenAt} · 规范路径: /guides/{guide.canonicalSlug}
        </div>
      </header>

      <div
        data-testid="market-guide-snapshot-metrics"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
          gap: "8px",
          fontSize: "12px",
        }}
      >
        <div style={{ padding: "8px", borderRadius: "8px", background: "#f8fafc" }}>
          <div>快照中位价</div>
          <strong>¥{guide.boundMetrics.medianJpy.toLocaleString("ja-JP")}</strong>
        </div>
        <div style={{ padding: "8px", borderRadius: "8px", background: "#f8fafc" }}>
          <div>四分位区间 (P25 / P75)</div>
          <strong>
            ¥{guide.boundMetrics.p25Jpy.toLocaleString("ja-JP")} / ¥
            {guide.boundMetrics.p75Jpy.toLocaleString("ja-JP")}
          </strong>
        </div>
        <div style={{ padding: "8px", borderRadius: "8px", background: "#f8fafc" }}>
          <div>独立样本量 (当期 / 前期)</div>
          <strong>
            n={guide.boundMetrics.currentPeriodSampleCount} /{" "}
            {guide.boundMetrics.priorPeriodSampleCount ?? "无"}
          </strong>
        </div>
      </div>

      <p style={{ margin: 0, fontSize: "14px", fontWeight: 500 }}>{guide.summaryZh}</p>
      <p style={{ margin: 0, fontSize: "13px", lineHeight: 1.65 }}>{guide.bodyZh}</p>

      {isAuthenticated && (
        <footer
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: "8px",
            paddingTop: "8px",
            borderTop: "1px solid rgba(20, 23, 26, 0.08)",
          }}
        >
          {onApproveSitePublish && guide.status !== "published" && (
            <button
              type="button"
              onClick={() => onApproveSitePublish(guide.id)}
              style={{
                minHeight: "44px",
                padding: "0 14px",
                borderRadius: "8px",
                border: "1px solid #143627",
                background: "#143627",
                color: "#ffffff",
                cursor: "pointer",
              }}
            >
              人工批准站内发布
            </button>
          )}
          {onApproveExternalPush && guide.status === "published" && (
            <button
              type="button"
              onClick={() => onApproveExternalPush(guide.id)}
              style={{
                minHeight: "44px",
                padding: "0 14px",
                borderRadius: "8px",
                border: "1px solid #102a43",
                background: "#ffffff",
                color: "#102a43",
                cursor: "pointer",
              }}
            >
              单独批准外部推送
            </button>
          )}
          {onRetract && guide.status === "published" && (
            <button
              type="button"
              onClick={() => onRetract(guide.id)}
              style={{
                minHeight: "44px",
                padding: "0 14px",
                borderRadius: "8px",
                border: "1px solid #991b1b",
                background: "#fef2f2",
                color: "#991b1b",
                cursor: "pointer",
              }}
            >
              撤稿并清理缓存
            </button>
          )}
        </footer>
      )}
    </article>
  );
}
