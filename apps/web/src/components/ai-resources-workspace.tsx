"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AiResourceDashboard,
  type AiResourceDashboardData,
} from "./ai-resource-dashboard";
import {
  TruthEvaluationPanel,
  type FieldConfidenceBoundView,
  type TruthEvaluationPanelProps,
} from "./truth-evaluation-panel";
import {
  RuleExperimentsReviewPanel,
  type LocalSourceDiagnosticView,
  type RuleExperimentView,
} from "./rule-experiments-review-panel";
import {
  MarketGuideView,
  type MarketGuideViewModel,
} from "./market-guide-view";
import { readWebMountFlags, type WebMountFlags } from "../lib/mount-flags";
import styles from "./governance-panels.module.css";

export type GovernanceTab = "dashboard" | "truth" | "rules" | "guides";

export type RawContentDraftsResponse = {
  config?: {
    enabled?: boolean;
    shadow?: boolean;
    publishDisabled?: boolean;
  };
  robotsHeader?: string;
  items?: MarketGuideViewModel[];
};

export type RawAiResourcesResponse = AiResourceDashboardData & {
  todayTokens?: number;
  dailyTokenLimit?: number;
  projectedDailyTokens?: number;
  quotaState?: "normal" | "degraded" | "stopped";
  configured?: boolean;
  available?: boolean;
};

export type RawTruthReportResponse = {
  asOf?: string;
  switches?: { shadowMode?: boolean };
  partition?: TruthEvaluationPanelProps["partition"];
  fieldConfidenceBounds?: FieldConfidenceBoundView[];
  candidatePool?: TruthEvaluationPanelProps["candidatePool"];
  humanMinutes?: TruthEvaluationPanelProps["humanMinutes"];
  batchRealization?: {
    days30?: TruthEvaluationPanelProps["batch30d"];
  };
};

export type RawRuleExperimentsResponse = {
  switches?: { shadowMode?: boolean };
  rules?: RuleExperimentView[];
};

export type RawLocalDiagnosticsResponse = {
  sources?: LocalSourceDiagnosticView[];
};

export function mapTruthReportToPanelProps(
  payload: RawTruthReportResponse | null | undefined,
): TruthEvaluationPanelProps | null {
  if (!payload || !payload.partition || !payload.candidatePool) {
    return null;
  }
  return {
    asOf: payload.asOf ?? "未知时点",
    shadowOnly: payload.switches?.shadowMode ?? true,
    partition: payload.partition,
    fieldBounds: Array.isArray(payload.fieldConfidenceBounds)
      ? payload.fieldConfidenceBounds
      : [],
    candidatePool: payload.candidatePool,
    humanMinutes: payload.humanMinutes ?? {
      totalHumanMinutes: 0,
      netSavedMinutes: 0,
    },
    batch30d: payload.batchRealization?.days30 ?? {
      realizedContributionJpy: 0,
      unsoldCapitalTiedUpJpy: 0,
    },
  };
}

export function mapRuleExperimentsPayload(
  rulesPayload: RawRuleExperimentsResponse | null | undefined,
  diagnosticsPayload: RawLocalDiagnosticsResponse | null | undefined,
): {
  shadowOnly: boolean;
  rules: RuleExperimentView[];
  diagnostics: LocalSourceDiagnosticView[];
} {
  return {
    shadowOnly: rulesPayload?.switches?.shadowMode ?? true,
    rules: Array.isArray(rulesPayload?.rules) ? rulesPayload.rules : [],
    diagnostics: Array.isArray(diagnosticsPayload?.sources)
      ? diagnosticsPayload.sources
      : [],
  };
}

export type AiResourcesWorkspaceProps = {
  apiBaseUrl: string;
  accountId?: string | null;
  initialTab?: GovernanceTab;
  mountFlags?: WebMountFlags;
  initialResources?: RawAiResourcesResponse | null;
  initialTruthReport?: RawTruthReportResponse | null;
  initialRulesData?: {
    shadowOnly: boolean;
    rules: RuleExperimentView[];
    diagnostics: LocalSourceDiagnosticView[];
  } | null;
};

export function AiResourcesWorkspace({
  apiBaseUrl,
  accountId = null,
  initialTab = "dashboard",
  mountFlags,
  initialResources = null,
  initialTruthReport = null,
  initialRulesData = null,
}: AiResourcesWorkspaceProps) {
  const flags = useMemo(() => mountFlags ?? readWebMountFlags(), [mountFlags]);
  const availableTabs = useMemo(() => {
    const list: Array<{ id: GovernanceTab; label: string }> = [];
    if (flags.aiDashboard) list.push({ id: "dashboard", label: "双看板" });
    if (flags.truthEvaluation) list.push({ id: "truth", label: "真值集" });
    if (flags.ruleExperiments) list.push({ id: "rules", label: "规则实验" });
    if (list.length > 0) list.push({ id: "guides", label: "内容草稿" });
    return list;
  }, [flags.aiDashboard, flags.ruleExperiments, flags.truthEvaluation]);

  const [activeTab, setActiveTab] = useState<GovernanceTab>(() => {
    if (availableTabs.some((t) => t.id === initialTab)) return initialTab;
    return availableTabs[0]?.id ?? "dashboard";
  });

  // K16: AI Resources & Dual Dashboards
  const [resources, setResources] = useState<RawAiResourcesResponse | null>(
    initialResources,
  );
  const [resourcesLoading, setResourcesLoading] = useState(
    !initialResources && flags.aiDashboard,
  );
  const [resourcesError, setResourcesError] = useState<string | null>(null);

  // K14: Truth Evaluation Report
  const [truthReport, setTruthReport] = useState<RawTruthReportResponse | null>(
    initialTruthReport,
  );
  const [truthLoading, setTruthLoading] = useState(
    !initialTruthReport && flags.truthEvaluation,
  );
  const [truthError, setTruthError] = useState<string | null>(null);

  // K15: Rule Experiments & Local Diagnostics
  const [rulesState, setRulesState] = useState(initialRulesData);
  const [rulesLoading, setRulesLoading] = useState(
    !initialRulesData && flags.ruleExperiments,
  );
  const [rulesError, setRulesError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  // K18: Controlled Content Drafts (human approval required, AI_PUBLISH_DISABLED locked by default)
  const [draftsState, setDraftsState] =
    useState<RawContentDraftsResponse | null>(null);
  const [draftsLoading, setDraftsLoading] = useState(false);
  const [draftsError, setDraftsError] = useState<string | null>(null);

  const loadContentDrafts = useCallback(async () => {
    if (!accountId) return;
    setDraftsLoading(true);
    setDraftsError(null);
    try {
      const res = await fetch(
        `${apiBaseUrl}/content-guides/drafts?accountId=${encodeURIComponent(accountId)}`,
        { cache: "no-store" },
      );
      if (!res.ok) throw new Error(`读取内容草稿失败 (${res.status})`);
      const payload = (await res.json()) as RawContentDraftsResponse;
      setDraftsState(payload);
    } catch (reason) {
      setDraftsError(
        reason instanceof Error ? reason.message : "读取内容草稿失败",
      );
    } finally {
      setDraftsLoading(false);
    }
  }, [accountId, apiBaseUrl]);

  useEffect(() => {
    if (activeTab === "guides" && accountId && !draftsState && !draftsLoading) {
      void loadContentDrafts();
    }
  }, [accountId, activeTab, draftsLoading, draftsState, loadContentDrafts]);

  async function handleApproveDraftSitePublish(guideId: string) {
    if (!accountId) return;
    setActionNotice(null);
    try {
      const res = await fetch(
        `${apiBaseUrl}/content-guides/drafts/${encodeURIComponent(guideId)}/approve-publish`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accountId }),
        },
      );
      const body = (await res.json().catch(() => ({}))) as {
        message?: string;
      };
      if (!res.ok) {
        setActionNotice(body.message || `审批失败 (${res.status})`);
        return;
      }
      setActionNotice(
        "已记录站内发布人工批准（不自动发布、不含外部推送）；发布需显式解锁 AI_PUBLISH_DISABLED。",
      );
      await loadContentDrafts();
    } catch (reason) {
      setActionNotice(reason instanceof Error ? reason.message : "审批失败");
    }
  }

  const loadResources = useCallback(
    async (signal?: AbortSignal) => {
      if (!flags.aiDashboard) return;
      setResourcesLoading(true);
      setResourcesError(null);
      try {
        const res = await fetch(`${apiBaseUrl}/ai/resources`, {
          cache: "no-store",
          signal,
        });
        if (!res.ok) throw new Error(`读取 AI 资源状态失败 (${res.status})`);
        const payload = (await res.json()) as RawAiResourcesResponse;
        if (!signal?.aborted) setResources(payload);
      } catch (reason) {
        if (signal?.aborted) return;
        setResourcesError(
          reason instanceof Error ? reason.message : "读取 AI 资源状态失败",
        );
      } finally {
        if (!signal?.aborted) setResourcesLoading(false);
      }
    },
    [apiBaseUrl, flags.aiDashboard],
  );

  const loadTruthReport = useCallback(
    async (signal?: AbortSignal) => {
      if (!flags.truthEvaluation) return;
      setTruthLoading(true);
      setTruthError(null);
      try {
        const res = await fetch(
          `${apiBaseUrl}/analysis/evaluation/truth-report`,
          { cache: "no-store", signal },
        );
        if (!res.ok) throw new Error(`读取真值集报告失败 (${res.status})`);
        const payload = (await res.json()) as RawTruthReportResponse;
        if (!signal?.aborted) setTruthReport(payload);
      } catch (reason) {
        if (signal?.aborted) return;
        setTruthError(
          reason instanceof Error ? reason.message : "读取真值集报告失败",
        );
      } finally {
        if (!signal?.aborted) setTruthLoading(false);
      }
    },
    [apiBaseUrl, flags.truthEvaluation],
  );

  const loadRulesAndDiagnostics = useCallback(
    async (signal?: AbortSignal) => {
      if (!flags.ruleExperiments) return;
      setRulesLoading(true);
      setRulesError(null);
      try {
        const [rulesRes, diagRes] = await Promise.all([
          fetch(`${apiBaseUrl}/monitoring/rule-experiments`, {
            cache: "no-store",
            signal,
          }),
          fetch(`${apiBaseUrl}/monitoring/diagnostics/local`, {
            cache: "no-store",
            signal,
          }),
        ]);
        if (!rulesRes.ok) {
          throw new Error(`读取规则实验列表失败 (${rulesRes.status})`);
        }
        if (!diagRes.ok) {
          throw new Error(`读取本地爬虫诊断失败 (${diagRes.status})`);
        }
        const [rulesJson, diagJson] = (await Promise.all([
          rulesRes.json(),
          diagRes.json(),
        ])) as [RawRuleExperimentsResponse, RawLocalDiagnosticsResponse];
        if (!signal?.aborted) {
          setRulesState(mapRuleExperimentsPayload(rulesJson, diagJson));
        }
      } catch (reason) {
        if (signal?.aborted) return;
        setRulesError(
          reason instanceof Error ? reason.message : "读取规则实验与诊断失败",
        );
      } finally {
        if (!signal?.aborted) setRulesLoading(false);
      }
    },
    [apiBaseUrl, flags.ruleExperiments],
  );

  useEffect(() => {
    const controller = new AbortController();
    if (!initialResources && flags.aiDashboard) {
      void loadResources(controller.signal);
    }
    if (!initialTruthReport && flags.truthEvaluation) {
      void loadTruthReport(controller.signal);
    }
    if (!initialRulesData && flags.ruleExperiments) {
      void loadRulesAndDiagnostics(controller.signal);
    }
    return () => controller.abort();
  }, [
    flags.aiDashboard,
    flags.ruleExperiments,
    flags.truthEvaluation,
    initialResources,
    initialRulesData,
    initialTruthReport,
    loadResources,
    loadRulesAndDiagnostics,
    loadTruthReport,
  ]);

  const handleRefreshAll = useCallback(() => {
    setActionNotice(null);
    void Promise.all([
      loadResources(),
      loadTruthReport(),
      loadRulesAndDiagnostics(),
    ]);
  }, [loadResources, loadRulesAndDiagnostics, loadTruthReport]);

  const handleApproveRule = useCallback(
    async (ruleId: string) => {
      setActionNotice(null);
      try {
        const res = await fetch(
          `${apiBaseUrl}/monitoring/rule-experiments/${encodeURIComponent(ruleId)}/approve`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ accountId: accountId || "operator" }),
          },
        );
        if (!res.ok) throw new Error(`批准规则失败 (${res.status})`);
        setActionNotice(`已人工批准规则 ${ruleId}，按 5% 灰度开始观察。`);
        await loadRulesAndDiagnostics();
      } catch (reason) {
        setActionNotice(
          reason instanceof Error ? reason.message : "批准规则失败",
        );
      }
    },
    [accountId, apiBaseUrl, loadRulesAndDiagnostics],
  );

  const handleRevokeRule = useCallback(
    async (ruleId: string) => {
      setActionNotice(null);
      try {
        const res = await fetch(
          `${apiBaseUrl}/monitoring/rule-experiments/${encodeURIComponent(ruleId)}/revoke`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              accountId: accountId || "operator",
              reason: "工作台人工撤销回退",
            }),
          },
        );
        if (!res.ok) throw new Error(`撤销规则失败 (${res.status})`);
        setActionNotice(`已立即撤销规则 ${ruleId} 并恢复基线路径。`);
        await loadRulesAndDiagnostics();
      } catch (reason) {
        setActionNotice(
          reason instanceof Error ? reason.message : "撤销规则失败",
        );
      }
    },
    [accountId, apiBaseUrl, loadRulesAndDiagnostics],
  );

  const handleToggleSourcePause = useCallback(
    async (sourceKey: string, pause: boolean) => {
      setActionNotice(null);
      try {
        const action = pause ? "pause" : "resume";
        const res = await fetch(
          `${apiBaseUrl}/monitoring/sources/${encodeURIComponent(sourceKey)}/${action}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              accountId: accountId || "operator",
              reason: pause ? "工作台本地诊断暂停来源" : "工作台恢复来源抓取",
            }),
          },
        );
        if (!res.ok) {
          throw new Error(
            `${pause ? "暂停" : "恢复"}来源失败 (${res.status})`,
          );
        }
        setActionNotice(
          pause
            ? `已暂停来源 ${sourceKey}，其余渠道继续正常运行。`
            : `已恢复来源 ${sourceKey} 的抓取调度。`,
        );
        await loadRulesAndDiagnostics();
      } catch (reason) {
        setActionNotice(
          reason instanceof Error ? reason.message : "更新来源状态失败",
        );
      }
    },
    [accountId, apiBaseUrl, loadRulesAndDiagnostics],
  );

  const truthPanelProps = useMemo(
    () => mapTruthReportToPanelProps(truthReport),
    [truthReport],
  );

  const todayTokens =
    resources?.dashboards?.utilizationAndStability.verifiedDailyTokens ??
    resources?.todayTokens ??
    0;
  const dailyLimit =
    resources?.dashboards?.utilizationAndStability.effectiveDailyLimit ??
    resources?.dailyTokenLimit ??
    0;
  const usagePct =
    resources?.dashboards?.utilizationAndStability.utilizationPct ??
    (dailyLimit > 0 ? Math.round((todayTokens / dailyLimit) * 1000) / 10 : 0);
  const projectedTokens =
    resources?.sprintForecast?.projectedEndOfDayTokens ??
    resources?.projectedDailyTokens ??
    0;
  const sprintAllowed = resources?.sprintGate?.sprintAllowed ?? false;

  if (availableTabs.length === 0) {
    return (
      <section
        className={styles.hub}
        aria-label="AI 资源与治理"
        data-testid="ai-resources-hub-disabled"
      >
        <div className={styles.panel}>
          <div className={styles.emptyCard}>
            <p className={styles.emptyTitle}>
              AI 资源与治理面板当前已通过开关关闭。
            </p>
            <p className={styles.emptyBody}>
              如需重新展示双看板、真值集或规则实验页，请开启对应的 NEXT_PUBLIC_MOUNT 环境变量后重新构建前端。
            </p>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section
      className={styles.hub}
      aria-labelledby="ai-resources-hub-title"
      data-testid="ai-resources-workspace"
    >
      <header className={styles.hero}>
        <div className={styles.heroTop}>
          <div className={styles.heroPills}>
            <span className={styles.heroBadge}>AI 资源与治理</span>
            <span className={styles.heroBadge}>
              {resources?.provider
                ? `${resources.provider} · ${resources.model ?? "default"}`
                : "仅公开商品数据"}
            </span>
          </div>
          <button
            type="button"
            className={styles.heroBtn}
            onClick={handleRefreshAll}
            disabled={resourcesLoading || truthLoading || rulesLoading}
          >
            {resourcesLoading || truthLoading || rulesLoading
              ? "同步中…"
              : "刷新全部"}
          </button>
        </div>
        <h2 id="ai-resources-hub-title" className={styles.heroTitle}>
          把每天 1 亿免费额度变成可核实、可回退的采购资产
        </h2>
        <p className={styles.heroSubtitle}>
          聚合双看板（K16）、真值集评价（K14）与本地规则实验（K15）；账本与私人记录全程留在本机，绝不外发。
        </p>
      </header>

      <div className={styles.brickGrid} aria-label="AI 资源关键指标">
        <div className={styles.brick}>
          <span className={styles.brickLabel}>今日已核实额度</span>
          <strong className={styles.brickValue}>{usagePct}%</strong>
          <span className={styles.brickMeta}>
            {todayTokens.toLocaleString("zh-CN")} /{" "}
            {dailyLimit > 0 ? dailyLimit.toLocaleString("zh-CN") : "待配置"}
          </span>
        </div>
        <div className={styles.brick}>
          <span className={styles.brickLabel}>预计全天消耗</span>
          <strong className={styles.brickValue}>
            {projectedTokens.toLocaleString("zh-CN")}
          </strong>
          <span className={styles.brickMeta}>UTC 00:00 重置</span>
        </div>
        <div className={styles.brick}>
          <span className={styles.brickLabel}>条件冲刺闸门</span>
          <strong
            className={`${styles.brickValue} ${sprintAllowed ? styles.brickValuePositive : ""}`}
          >
            {sprintAllowed ? "条件放行" : "默认拦截"}
          </strong>
          <span className={styles.brickMeta}>
            {resources?.sprintGate?.quotaBand ?? "待同步"}
          </span>
        </div>
        <div className={styles.brick}>
          <span className={styles.brickLabel}>真值冻结集隔离</span>
          <strong
            className={`${styles.brickValue} ${truthPanelProps?.partition.frozenIsolationVerified ? styles.brickValuePositive : ""}`}
          >
            {truthPanelProps
              ? truthPanelProps.partition.frozenIsolationVerified
                ? "隔离正常"
                : "发现泄漏"
              : "待样本"}
          </strong>
          <span className={styles.brickMeta}>
            {truthPanelProps
              ? `frozen ${truthPanelProps.partition.frozenCount} 簇`
              : "纯本地评估"}
          </span>
        </div>
      </div>

      <div
        role="tablist"
        aria-label="AI 资源与治理分区"
        className={styles.tabBar}
      >
        {availableTabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            data-testid={`resources-tab-${tab.id}`}
            className={`${styles.tabBtn} ${activeTab === tab.id ? styles.tabBtnActive : ""}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {actionNotice && (
        <div
          role="status"
          data-testid="resources-action-notice"
          className={`${styles.banner} ${styles.bannerSuccess}`}
        >
          {actionNotice}
        </div>
      )}

      {activeTab === "dashboard" && flags.aiDashboard && (
        <AiResourceDashboard
          data={resources}
          loading={resourcesLoading}
          error={resourcesError}
          onRefresh={() => void loadResources()}
        />
      )}

      {activeTab === "truth" && flags.truthEvaluation && (
        <>
          {truthLoading && !truthPanelProps ? (
            <section
              className={styles.panel}
              data-testid="truth-evaluation-loading"
            >
              <div className={styles.emptyCard}>
                <p className={styles.emptyTitle}>正在计算真值集与置信下界…</p>
                <p className={styles.emptyBody}>
                  系统正在按实物簇切分人工复核样本并核验冻结集隔离状态，请稍候。
                </p>
              </div>
            </section>
          ) : truthError ? (
            <section
              role="alert"
              className={styles.panel}
              data-testid="truth-evaluation-error"
            >
              <div className={`${styles.banner} ${styles.bannerDanger}`}>
                真值集报告加载失败: {truthError}
              </div>
              <div className={styles.actionsRow}>
                <button
                  type="button"
                  className={styles.dangerBtn}
                  onClick={() => void loadTruthReport()}
                >
                  重试加载
                </button>
              </div>
            </section>
          ) : truthPanelProps ? (
            <TruthEvaluationPanel {...truthPanelProps} />
          ) : (
            <section
              className={styles.panel}
              data-testid="truth-evaluation-empty"
            >
              <div className={styles.emptyCard}>
                <p className={styles.emptyTitle}>暂无可展示的真值集评价报告。</p>
                <p className={styles.emptyBody}>
                  后端尚未返回有效的实物簇切分快照，待积累人工复核记录后点击「刷新全部」即可查看置信下界。
                </p>
              </div>
            </section>
          )}
        </>
      )}

      {activeTab === "rules" && flags.ruleExperiments && (
        <>
          {rulesLoading && !rulesState ? (
            <section
              className={styles.panel}
              data-testid="rule-experiments-loading"
            >
              <div className={styles.emptyCard}>
                <p className={styles.emptyTitle}>正在加载规则实验与来源诊断…</p>
                <p className={styles.emptyBody}>
                  正在读取本地候选规则提案与最近 24 小时爬虫解析状态，全程不调用外部模型。
                </p>
              </div>
            </section>
          ) : rulesError ? (
            <section
              role="alert"
              className={styles.panel}
              data-testid="rule-experiments-error"
            >
              <div className={`${styles.banner} ${styles.bannerDanger}`}>
                规则实验与诊断加载失败: {rulesError}
              </div>
              <div className={styles.actionsRow}>
                <button
                  type="button"
                  className={styles.dangerBtn}
                  onClick={() => void loadRulesAndDiagnostics()}
                >
                  重试加载
                </button>
              </div>
            </section>
          ) : rulesState ? (
            <RuleExperimentsReviewPanel
              shadowOnly={rulesState.shadowOnly}
              rules={rulesState.rules}
              diagnostics={rulesState.diagnostics}
              onApproveRule={(ruleId) => void handleApproveRule(ruleId)}
              onRevokeRule={(ruleId) => void handleRevokeRule(ruleId)}
              onToggleSourcePause={(sourceKey, pause) =>
                void handleToggleSourcePause(sourceKey, pause)
              }
            />
          ) : (
            <section
              className={styles.panel}
              data-testid="rule-experiments-unavailable"
            >
              <div className={styles.emptyCard}>
                <p className={styles.emptyTitle}>暂无规则实验与诊断快照。</p>
                <p className={styles.emptyBody}>
                  尚未收到本地监控接口返回的数据，请确认后端监控服务在线后点击「刷新全部」重试。
                </p>
              </div>
            </section>
          )}
        </>
      )}

      {activeTab === "guides" && (
        <section
          className={styles.panel}
          data-testid="content-guides-review-panel"
        >
          <div className={styles.emptyCard}>
            <p className={styles.emptyTitle}>
              内容草稿与人工审批（K18 · 禁止自动发布）
            </p>
            <p className={styles.emptyBody}>
              未批准草稿默认标记 noindex 且仅已登录管理员可见；站内发布与外部推送严格分离并受{" "}
              AI_PUBLISH_DISABLED{" "}
              {draftsState?.config?.publishDisabled === false
                ? "（已解锁，仍需人工审批）"
                : "（已锁定，仅内部审核）"}{" "}
              保护。
            </p>
          </div>
          {draftsLoading && <p className={styles.emptyBody}>正在同步内部草稿…</p>}
          {draftsError && (
            <div role="alert" className={`${styles.banner} ${styles.bannerDanger}`}>
              {draftsError}
            </div>
          )}
          {!draftsLoading &&
            !draftsError &&
            (draftsState?.items?.length ?? 0) === 0 && (
              <div className={styles.emptyCard}>
                <p className={styles.emptyBody}>
                  暂无待审内容草稿。filler 市场简报落库后可通过受控草稿接口转为快照绑定草稿进行人工审阅。
                </p>
              </div>
            )}
          {(draftsState?.items ?? []).map((guide) => (
            <div key={guide.id}>
              <MarketGuideView guide={guide} isAuthenticated={Boolean(accountId)} />
              {guide.status === "draft" && accountId && (
                <div className={styles.actionsRow}>
                  <button
                    type="button"
                    className={styles.heroBtn}
                    onClick={() => void handleApproveDraftSitePublish(guide.id)}
                  >
                    人工批准站内发布（不自动外推）
                  </button>
                </div>
              )}
            </div>
          ))}
        </section>
      )}
    </section>
  );
}
