"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import styles from "./decision-cards-workspace.module.css";

export type TelemetryEventPayload = {
  eventType: "impression" | "click" | "reject" | "review_complete";
  surface: "decision_card" | "search_result" | "review_queue";
  board?: DecisionBoardKind;
  itemId?: string;
  physicalUnitGroupId?: string;
  rejectReason?: string;
  reviewDurationMs?: number;
  searchExperimentId?: string;
  rankPosition?: number;
};

export function sendDecisionTelemetryEvents(
  apiBaseUrl: string,
  accountId: string,
  events: readonly TelemetryEventPayload[],
  fetcher: typeof fetch = fetch,
): Promise<void> {
  if (!accountId || events.length === 0) return Promise.resolve();
  return fetcher(`${apiBaseUrl}/collaboration/telemetry/events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ accountId, events }),
    keepalive: true,
  })
    .then(() => undefined)
    .catch(() => undefined);
}

export type DecisionBoardKind =
  | "japan_value"
  | "resale_candidate"
  | "needs_facts";

export type DecisionFeedbackCode =
  | "wrong_ip"
  | "wrong_version"
  | "parts_as_complete"
  | "wrong_shipping"
  | "wrong_quantity"
  | "wrong_merge"
  | "inactive_listing"
  | "insufficient_comps"
  | "missed_opportunity"
  | "no_need_to_buy";

export type MoneyAmountWithProvenance = {
  amount: number | null;
  currency: "JPY" | "CNY";
  label: string;
  source: string;
  sourceDetail: string;
  evidenceTier: string;
  sampleCount?: number | null;
  isSimulationOnly?: boolean;
};

export type DecisionCard = {
  itemId: string;
  physicalUnitGroupId: string;
  board: DecisionBoardKind;
  status: string;
  isExpired: boolean;
  isUrgent: boolean;
  titleRaw: string;
  titleZh: string | null;
  sourceName: string;
  versionSummary: string;
  completenessSummary: string;
  strongestCounterEvidence: string | null;
  nextAction: string;
  amounts: {
    comparableTotal: MoneyAmountWithProvenance;
    japanReferenceP50: MoneyAmountWithProvenance;
    chinaReference: MoneyAmountWithProvenance | null;
  };
  keyQuestions: Array<{ id: string; questionZh: string }>;
  claim: {
    claimedById: string;
    claimedByName: string;
    expiresAt: string;
    status: "active" | "expired" | "revoked";
  } | null;
  feedbackByUser: Record<
    string,
    Array<{ accountName: string; code: string }>
  >;
  privateOverlay?: {
    conservativeContribution: MoneyAmountWithProvenance | null;
  } | null;
};

export type DecisionBoardsPayload = {
  asOf: string;
  shadowOnly: boolean;
  aiMode: "ai_assisted" | "local_only";
  dedupedPhysicalUnitCount: number;
  droppedDuplicateListingCount: number;
  expiredExcludedCount: number;
  japanValueBoard: DecisionCard[];
  resaleCandidateBoard: DecisionCard[];
  needsFactsQueue: DecisionCard[];
  expiredCards: DecisionCard[];
};

export type InquiryDraftResponse = {
  itemId: string;
  mode: "draft_only";
  autoSendAllowed: false;
  sellerEndpointCalled: false;
  purchaseEndpointCalled: false;
  draftJa: string;
  explanationZh: string;
  questionsAsked: string[];
  skippedAnsweredQuestions: string[];
};

export type DecisionCardsWorkspaceProps = {
  apiBaseUrl: string;
  accountId: string;
  accountName: string;
  initialData?: DecisionBoardsPayload | null;
};

const FACT_CODES: Array<{ code: DecisionFeedbackCode; label: string }> = [
  { code: "wrong_version", label: "版本错" },
  { code: "parts_as_complete", label: "配件误当整机" },
  { code: "wrong_shipping", label: "运费误判" },
  { code: "wrong_quantity", label: "数量错" },
  { code: "wrong_merge", label: "误并" },
  { code: "inactive_listing", label: "已失效" },
  { code: "insufficient_comps", label: "可比不足" },
];

const PREF_CODES: Array<{ code: DecisionFeedbackCode; label: string }> = [
  { code: "missed_opportunity", label: "错过好货" },
  { code: "no_need_to_buy", label: "无需采购" },
];

function formatMoney(entry: MoneyAmountWithProvenance | null | undefined): string {
  if (!entry || entry.amount === null || entry.amount === undefined) {
    return "未知";
  }
  const symbol = entry.currency === "CNY" ? "RMB " : "¥";
  return `${symbol}${entry.amount.toLocaleString("ja-JP")}`;
}

function provenanceText(entry: MoneyAmountWithProvenance): string {
  const parts = [
    entry.sourceDetail,
    `档位 ${entry.evidenceTier}`,
    entry.sampleCount != null && entry.sampleCount > 0
      ? `n=${entry.sampleCount}`
      : null,
    entry.isSimulationOnly ? "仅情景试算" : null,
  ].filter(Boolean);
  return parts.join(" · ");
}

export function DecisionCardsWorkspace({
  apiBaseUrl,
  accountId,
  accountName,
  initialData = null,
}: DecisionCardsWorkspaceProps) {
  const [activeBoard, setActiveBoard] =
    useState<DecisionBoardKind>("japan_value");
  const [data, setData] = useState<DecisionBoardsPayload | null>(initialData);
  const [loading, setLoading] = useState(!initialData);
  const [error, setError] = useState("");
  const [conflictBanner, setConflictBanner] = useState("");
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const [draftsByItem, setDraftsByItem] = useState<
    Record<string, InquiryDraftResponse>
  >({});
  const [privateOpenItemId, setPrivateOpenItemId] = useState<string | null>(
    null,
  );
  const [privateTargetByItem, setPrivateTargetByItem] = useState<
    Record<string, string>
  >({});
  const [privateFeedback, setPrivateFeedback] = useState<string>("");
  const reportedImpressionsRef = useRef<Set<string>>(new Set());
  const cardFirstSeenAtRef = useRef<Map<string, number>>(new Map());

  const emitTelemetry = useCallback(
    (events: readonly TelemetryEventPayload[]) => {
      void sendDecisionTelemetryEvents(apiBaseUrl, accountId, events);
    },
    [accountId, apiBaseUrl],
  );

  const measureReviewDurationMs = useCallback((itemId: string): number => {
    const started = cardFirstSeenAtRef.current.get(itemId);
    if (!started) return 0;
    return Math.max(0, Math.round(Date.now() - started));
  }, []);

  const loadBoards = useCallback(async () => {
    if (!accountId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const response = await fetch(
        `${apiBaseUrl}/collaboration/decision-cards?accountId=${encodeURIComponent(accountId)}&includeExpired=true`,
        { cache: "no-store" },
      );
      if (!response.ok) {
        throw new Error(`加载决策卡失败 (${response.status})`);
      }
      const payload = (await response.json()) as DecisionBoardsPayload;
      setData(payload);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "加载决策卡失败");
    } finally {
      setLoading(false);
    }
  }, [accountId, apiBaseUrl]);

  useEffect(() => {
    if (!initialData) {
      void loadBoards();
    }
  }, [initialData, loadBoards]);

  async function handleClaim(card: DecisionCard, rankPosition: number) {
    emitTelemetry([
      {
        eventType: "click",
        surface: "decision_card",
        board: card.board,
        itemId: card.itemId,
        physicalUnitGroupId: card.physicalUnitGroupId,
        rankPosition,
      },
    ]);
    setBusyItemId(card.itemId);
    setConflictBanner("");
    try {
      const response = await fetch(
        `${apiBaseUrl}/collaboration/decision-cards/${encodeURIComponent(card.itemId)}/claim`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accountId }),
        },
      );
      if (response.status === 409) {
        const body = (await response.json().catch(() => ({}))) as {
          message?: string;
          code?: string;
        };
        setConflictBanner(body.message || "认领冲突：该商品已被搭档认领或已过期");
        await loadBoards();
        return;
      }
      if (!response.ok) {
        throw new Error(`认领失败 (${response.status})`);
      }
      emitTelemetry([
        {
          eventType: "review_complete",
          surface: "decision_card",
          board: card.board,
          itemId: card.itemId,
          physicalUnitGroupId: card.physicalUnitGroupId,
          reviewDurationMs: measureReviewDurationMs(card.itemId),
          rankPosition,
        },
      ]);
      await loadBoards();
    } catch (reason) {
      setConflictBanner(reason instanceof Error ? reason.message : "认领失败");
    } finally {
      setBusyItemId(null);
    }
  }

  async function handleRevokeClaim(
    card: DecisionCard,
    returnToNeedsFacts: boolean,
  ) {
    setBusyItemId(card.itemId);
    setConflictBanner("");
    try {
      const response = await fetch(
        `${apiBaseUrl}/collaboration/decision-cards/${encodeURIComponent(card.itemId)}/revoke-claim`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            accountId,
            reason: "主动撤销认领",
            returnToNeedsFacts,
          }),
        },
      );
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as {
          message?: string;
        };
        setConflictBanner(body.message || "撤销认领失败");
        return;
      }
      emitTelemetry([
        {
          eventType: "reject",
          surface: "decision_card",
          board: card.board,
          itemId: card.itemId,
          physicalUnitGroupId: card.physicalUnitGroupId,
          rejectReason: returnToNeedsFacts
            ? "revoke_needs_facts"
            : "revoke_claim",
        },
      ]);
      await loadBoards();
    } finally {
      setBusyItemId(null);
    }
  }

  async function handleFeedback(
    card: DecisionCard,
    code: DecisionFeedbackCode,
    rankPosition: number,
  ) {
    setBusyItemId(card.itemId);
    try {
      const response = await fetch(
        `${apiBaseUrl}/collaboration/decision-cards/${encodeURIComponent(card.itemId)}/feedback`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accountId, code }),
        },
      );
      if (!response.ok) {
        throw new Error(`提交反馈失败 (${response.status})`);
      }
      const durationMs = measureReviewDurationMs(card.itemId);
      emitTelemetry([
        {
          eventType: "reject",
          surface: "decision_card",
          board: card.board,
          itemId: card.itemId,
          physicalUnitGroupId: card.physicalUnitGroupId,
          rejectReason: code,
          rankPosition,
        },
        {
          eventType: "review_complete",
          surface: "decision_card",
          board: card.board,
          itemId: card.itemId,
          physicalUnitGroupId: card.physicalUnitGroupId,
          rejectReason: code,
          reviewDurationMs: durationMs,
          rankPosition,
        },
      ]);
      await loadBoards();
    } catch (reason) {
      setConflictBanner(
        reason instanceof Error ? reason.message : "提交反馈失败",
      );
    } finally {
      setBusyItemId(null);
    }
  }

  async function handleGenerateDraft(card: DecisionCard, rankPosition: number) {
    emitTelemetry([
      {
        eventType: "click",
        surface: "decision_card",
        board: card.board,
        itemId: card.itemId,
        physicalUnitGroupId: card.physicalUnitGroupId,
        rankPosition,
      },
    ]);
    setBusyItemId(card.itemId);
    try {
      const localTargetRaw = privateTargetByItem[card.itemId]?.trim();
      const parsedTarget = localTargetRaw ? Number(localTargetRaw) : null;
      const response = await fetch(
        `${apiBaseUrl}/collaboration/decision-cards/${encodeURIComponent(card.itemId)}/inquiry-draft`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            accountId,
            localTargetPriceYen:
              parsedTarget && Number.isFinite(parsedTarget) && parsedTarget > 0
                ? parsedTarget
                : null,
          }),
        },
      );
      if (!response.ok) {
        throw new Error(`生成草稿失败 (${response.status})`);
      }
      const draft = (await response.json()) as InquiryDraftResponse;
      setDraftsByItem((prev) => ({ ...prev, [card.itemId]: draft }));
    } catch (reason) {
      setConflictBanner(
        reason instanceof Error ? reason.message : "生成草稿失败",
      );
    } finally {
      setBusyItemId(null);
    }
  }

  async function handleSavePrivateTarget(itemId: string) {
    const raw = privateTargetByItem[itemId]?.trim();
    const targetContributionJpy = raw ? Number(raw) : null;
    if (!targetContributionJpy || !Number.isFinite(targetContributionJpy)) {
      return;
    }
    setBusyItemId(itemId);
    setPrivateFeedback("");
    try {
      const response = await fetch(
        `${apiBaseUrl}/collaboration/decision-cards/${encodeURIComponent(itemId)}/private-cost`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            accountId,
            targetContributionJpy,
          }),
        },
      );
      if (!response.ok) throw new Error("保存私有试算失败");
      setPrivateFeedback("已仅在本人本地私有通道保存，绝不进入共享缓存");
      await loadBoards();
    } catch (reason) {
      setPrivateFeedback(
        reason instanceof Error ? reason.message : "保存私有试算失败",
      );
    } finally {
      setBusyItemId(null);
    }
  }

  const activeList: DecisionCard[] = !data
    ? []
    : activeBoard === "japan_value"
      ? data.japanValueBoard
      : activeBoard === "resale_candidate"
        ? data.resaleCandidateBoard
        : data.needsFactsQueue;

  useEffect(() => {
    if (!accountId || activeList.length === 0) return;
    const nowMs = Date.now();
    const pendingImpressions: TelemetryEventPayload[] = [];
    activeList.forEach((card, index) => {
      if (!cardFirstSeenAtRef.current.has(card.itemId)) {
        cardFirstSeenAtRef.current.set(card.itemId, nowMs);
      }
      const key = `${activeBoard}:${card.itemId}`;
      if (!reportedImpressionsRef.current.has(key)) {
        reportedImpressionsRef.current.add(key);
        pendingImpressions.push({
          eventType: "impression",
          surface: "decision_card",
          board: card.board,
          itemId: card.itemId,
          physicalUnitGroupId: card.physicalUnitGroupId,
          rankPosition: index + 1,
        });
      }
    });
    if (pendingImpressions.length > 0) {
      emitTelemetry(pendingImpressions);
    }
  }, [accountId, activeBoard, activeList, emitTelemetry]);

  return (
    <section
      className={styles.workspace}
      aria-labelledby="decision-cards-heading"
      data-testid="decision-cards-workspace"
    >
      <header className={styles.header}>
        <div className={styles.headerTop}>
          <div className={styles.headingGroup}>
            <p className={styles.eyebrow}>双人协同选货 · 物理实物去重前 20</p>
            <h2 id="decision-cards-heading" className={styles.title}>
              两人决策卡 ({accountName})
            </h2>
          </div>
          <div className={styles.metaBar}>
            <span
              className={`${styles.statusPill} ${data?.aiMode === "local_only" ? styles.localOnlyPill : ""}`}
              data-testid="decision-ai-mode"
            >
              {data?.aiMode === "local_only"
                ? "无 AI 本地模式 (规则与模板照常运行)"
                : "AI 辅助就绪 (金额均由本地核算)"}
            </span>
            {data?.shadowOnly && (
              <span className={styles.statusPill}>影子模式</span>
            )}
            <button
              type="button"
              className={styles.refreshBtn}
              onClick={() => void loadBoards()}
              disabled={loading || !accountId}
            >
              {loading ? "同步中…" : "刷新榜单"}
            </button>
          </div>
        </div>
        <div className={styles.brickRow} aria-label="决策榜单摘要">
          <div className={styles.brick}>
            <span className={styles.brickLabel}>去重独立实物</span>
            <strong className={styles.brickValue}>
              {data ? data.dedupedPhysicalUnitCount : 0}
            </strong>
          </div>
          <div className={styles.brick}>
            <span className={styles.brickLabel}>合并重复挂单</span>
            <strong className={styles.brickValue}>
              {data ? data.droppedDuplicateListingCount : 0}
            </strong>
          </div>
          <div className={styles.brick}>
            <span className={styles.brickLabel}>已排除过期</span>
            <strong className={styles.brickValue}>
              {data ? data.expiredExcludedCount : 0}
            </strong>
          </div>
        </div>
      </header>

      <div
        role="tablist"
        aria-label="决策榜单分类"
        className={styles.tabs}
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeBoard === "japan_value"}
          data-testid="tab-japan-value"
          className={`${styles.tab} ${activeBoard === "japan_value" ? styles.tabActive : ""}`}
          onClick={() => setActiveBoard("japan_value")}
        >
          日本相对低价榜 ({data?.japanValueBoard.length ?? 0})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeBoard === "resale_candidate"}
          data-testid="tab-resale-candidate"
          className={`${styles.tab} ${activeBoard === "resale_candidate" ? styles.tabActive : ""}`}
          onClick={() => setActiveBoard("resale_candidate")}
        >
          转售候选榜 ({data?.resaleCandidateBoard.length ?? 0})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeBoard === "needs_facts"}
          data-testid="tab-needs-facts"
          className={`${styles.tab} ${activeBoard === "needs_facts" ? styles.tabActive : ""}`}
          onClick={() => setActiveBoard("needs_facts")}
        >
          待补事实 ({data?.needsFactsQueue.length ?? 0})
        </button>
      </div>

      {conflictBanner && (
        <div
          role="alert"
          className={styles.alertBanner}
          data-testid="decision-conflict-alert"
        >
          {conflictBanner}
        </div>
      )}

      {error && (
        <div role="alert" className={styles.alertBanner}>
          {error}
        </div>
      )}

      {!accountId && !data && (
        <div className={styles.emptyState} data-testid="decision-empty-state">
          尚未选择当前采购管理者身份，暂时无法加载个人认领与私有试算通道。请先在工作台账号区完成登录，再回来查看双人协同决策卡。
        </div>
      )}

      {loading && !data && (
        <div className={styles.emptyState}>正在加载双人决策榜单…</div>
      )}

      {!loading && data && activeList.length === 0 && (
        <div className={styles.emptyState} data-testid="decision-empty-state">
          {activeBoard === "resale_candidate"
            ? "当前暂无满足中国可比证据与完整本地成本的转售候选，宁缺毋滥。缺少运费或中国参考价的商品已自动分流至待补事实队列，可稍后点击刷新榜单重新同步。"
            : activeBoard === "needs_facts"
              ? "当前待补事实队列为空，暂时没有缺少运费或配件信息的高潜商品。系统扫描到需进一步核实的新货源后，会自动汇总到这里并附带关键追问。"
              : "当前日本相对低价榜暂无符合同版可比门槛的候选商品。系统会自动排除空箱、散件和过期挂单，稍后点击刷新榜单即可同步最新扫描结果。"}
        </div>
      )}

      <div className={styles.grid}>
        {activeList.map((card, cardIndex) => {
          const rankPosition = cardIndex + 1;
          const isClaimedByMe =
            card.claim?.status === "active" &&
            card.claim.claimedById === accountId;
          const isClaimedByOther =
            card.claim?.status === "active" &&
            card.claim.claimedById !== accountId;
          const draft = draftsByItem[card.itemId];
          const allFeedbackEntries = Object.values(card.feedbackByUser).flat();

          return (
            <article
              key={card.itemId}
              data-testid={`decision-card-${card.itemId}`}
              className={`${styles.card} ${card.isExpired ? styles.cardExpired : ""}`}
            >
              <div className={styles.cardHeader}>
                <div className={styles.cardHeading}>
                  <h3 className={styles.cardTitle}>
                    {card.titleZh || card.titleRaw}
                  </h3>
                  <p className={styles.cardSub}>
                    {card.sourceName} · {card.versionSummary} ·{" "}
                    {card.completenessSummary}
                  </p>
                </div>
                <span
                  className={`${styles.boardTag} ${card.isUrgent ? styles.urgentTag : ""}`}
                >
                  {card.isExpired
                    ? "已过期"
                    : card.isUrgent
                      ? "急件"
                      : card.board === "resale_candidate"
                        ? "转售候选"
                        : card.board === "japan_value"
                          ? "日本低价"
                          : "待补事实"}
                </span>
              </div>

              <dl className={styles.moneyList} aria-label="金额与来源依据">
                <div className={styles.moneyRow}>
                  <dt className={styles.moneyLabel}>
                    {card.amounts.comparableTotal.label}
                  </dt>
                  <dd className={styles.moneyValue}>
                    {formatMoney(card.amounts.comparableTotal)}
                  </dd>
                  <span className={styles.moneyProvenance}>
                    来源: {provenanceText(card.amounts.comparableTotal)}
                  </span>
                </div>

                <div className={styles.moneyRow}>
                  <dt className={styles.moneyLabel}>
                    {card.amounts.japanReferenceP50.label}
                  </dt>
                  <dd className={styles.moneyValue}>
                    {formatMoney(card.amounts.japanReferenceP50)}
                  </dd>
                  <span className={styles.moneyProvenance}>
                    来源: {provenanceText(card.amounts.japanReferenceP50)}
                  </span>
                </div>

                {card.amounts.chinaReference && (
                  <div className={styles.moneyRow}>
                    <dt className={styles.moneyLabel}>
                      {card.amounts.chinaReference.label}
                    </dt>
                    <dd className={styles.moneyValue}>
                      {formatMoney(card.amounts.chinaReference)}
                    </dd>
                    <span className={styles.moneyProvenance}>
                      来源: {provenanceText(card.amounts.chinaReference)}
                    </span>
                  </div>
                )}

                {card.privateOverlay?.conservativeContribution && (
                  <div className={styles.moneyRow}>
                    <dt className={styles.moneyLabel}>
                      {card.privateOverlay.conservativeContribution.label}
                    </dt>
                    <dd className={styles.moneyValue}>
                      {formatMoney(card.privateOverlay.conservativeContribution)}
                    </dd>
                    <span className={styles.moneyProvenance}>
                      来源:{" "}
                      {provenanceText(
                        card.privateOverlay.conservativeContribution,
                      )}
                    </span>
                  </div>
                )}
              </dl>

              {card.strongestCounterEvidence && (
                <div className={styles.counterEvidence}>
                  <strong>最强反证: </strong>
                  {card.strongestCounterEvidence}
                </div>
              )}

              {card.keyQuestions.length > 0 && (
                <div
                  className={styles.questionsBox}
                  data-testid={`key-questions-${card.itemId}`}
                >
                  <strong>待补关键问题:</strong>
                  <ul className={styles.questionsList}>
                    {card.keyQuestions.map((q) => (
                      <li key={q.id}>{q.questionZh}</li>
                    ))}
                  </ul>
                </div>
              )}

              <div className={styles.infoBanner}>
                下一步: {card.nextAction}
                {card.claim?.status === "active" &&
                  ` (租约截止 ${card.claim.expiresAt})`}
              </div>

              <div className={styles.actionsRow}>
                {!isClaimedByMe && (
                  <button
                    type="button"
                    className={styles.primaryBtn}
                    data-testid={`claim-btn-${card.itemId}`}
                    disabled={busyItemId === card.itemId || card.isExpired}
                    onClick={() => void handleClaim(card, rankPosition)}
                  >
                    {isClaimedByOther
                      ? `已被 ${card.claim?.claimedByName} 认领 (尝试抢认)`
                      : "认领处理"}
                  </button>
                )}

                {isClaimedByMe && (
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    data-testid={`revoke-btn-${card.itemId}`}
                    disabled={busyItemId === card.itemId}
                    onClick={() =>
                      void handleRevokeClaim(
                        card,
                        card.board === "needs_facts",
                      )
                    }
                  >
                    撤销认领
                  </button>
                )}

                <button
                  type="button"
                  className={styles.actionBtn}
                  data-testid={`draft-btn-${card.itemId}`}
                  disabled={busyItemId === card.itemId}
                  onClick={() => void handleGenerateDraft(card, rankPosition)}
                >
                  生成询价草稿
                </button>

                <button
                  type="button"
                  className={styles.secondaryBtn}
                  data-testid={`private-cost-toggle-${card.itemId}`}
                  onClick={() =>
                    setPrivateOpenItemId((cur) =>
                      cur === card.itemId ? null : card.itemId,
                    )
                  }
                >
                  本地私有试算
                </button>
              </div>

              {draft && (
                <div
                  className={styles.draftBox}
                  data-testid={`draft-box-${card.itemId}`}
                >
                  <strong>
                    询价话术草稿 (仅生成草稿，绝不自动发送、出价或下单)
                  </strong>
                  <pre className={styles.draftPre}>{draft.draftJa}</pre>
                  <div>中文释义: {draft.explanationZh}</div>
                </div>
              )}

              {privateOpenItemId === card.itemId && (
                <div
                  className={styles.privateBox}
                  data-testid={`private-box-${card.itemId}`}
                >
                  <strong>本地私有目标贡献额 (仅本人可见，不入共享缓存)</strong>
                  <input
                    type="number"
                    aria-label="目标最低贡献额 (日元)"
                    className={styles.inputField}
                    value={privateTargetByItem[card.itemId] ?? ""}
                    placeholder="例如 1500"
                    onChange={(e) =>
                      setPrivateTargetByItem((prev) => ({
                        ...prev,
                        [card.itemId]: e.target.value,
                      }))
                    }
                  />
                  <button
                    type="button"
                    className={styles.actionBtn}
                    onClick={() => void handleSavePrivateTarget(card.itemId)}
                  >
                    仅本地保存并重算
                  </button>
                  {privateFeedback && <span>{privateFeedback}</span>}
                </div>
              )}

              <div className={styles.feedbackBox}>
                <strong>每人独立反馈 (事实纠错与个人偏好分离)</strong>
                <div className={styles.feedbackRow}>
                  {FACT_CODES.map((entry) => (
                    <button
                      key={entry.code}
                      type="button"
                      className={styles.feedbackChip}
                      data-testid={`fb-${card.itemId}-${entry.code}`}
                      onClick={() =>
                        void handleFeedback(card, entry.code, rankPosition)
                      }
                    >
                      事实: {entry.label}
                    </button>
                  ))}
                  {PREF_CODES.map((entry) => (
                    <button
                      key={entry.code}
                      type="button"
                      className={styles.feedbackChip}
                      data-testid={`fb-${card.itemId}-${entry.code}`}
                      onClick={() =>
                        void handleFeedback(card, entry.code, rankPosition)
                      }
                    >
                      偏好: {entry.label}
                    </button>
                  ))}
                </div>
                {allFeedbackEntries.length > 0 && (
                  <div data-testid={`fb-summary-${card.itemId}`}>
                    已记录反馈:{" "}
                    {allFeedbackEntries
                      .map((f) => `${f.accountName}:${f.code}`)
                      .join(" · ")}
                  </div>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
