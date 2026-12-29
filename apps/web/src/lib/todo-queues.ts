/**
 * Todo home data access.
 *
 * The decision queues are derived from first-class item decisions plus
 * the remaining signals: an item shared by the partner is pending
 * until a decision row exists for it (want / negotiate / pass /
 * bought), the negotiating queue unions negotiate decisions with open
 * negotiation cases, and the register / inventory / system queues come
 * from finished link analyses, successful negotiations without a
 * purchase record, inventory orders that sit unsold, and system
 * resources. The home UI consumes the entry shapes below.
 */

import { SHIPPING_TARGET_MIN_CNY } from "./shipping-constants";

export type TodoItemRef = {
  id: string;
  title: string;
  imageUrl: string | null;
  priceYen: number | null;
  sourceName: string | null;
};

export type TodoReviewEntry = {
  key: string;
  item: TodoItemRef;
  sharedByName: string | null;
  sharedAt: string;
};

export type TodoNegotiatingEntry = {
  key: string;
  item: TodoItemRef;
  statusChangedAt: string;
};

export type TodoRegisterEntry = {
  key: string;
  item: TodoItemRef;
  origin: "negotiation" | "analysis";
  at: string | null;
};

/** Aggregate over the unpacked stock once it can fill a parcel. */
export type TodoPackableEntry = {
  key: string;
  orderCount: number;
  totalQuantity: number;
  totalDeclaredYen: number;
  totalDeclaredCny: number;
};

export type TodoSystemEntry = {
  key: string;
  title: string;
  detail: string;
  target: "workbench" | "monitoring";
};

export type TodoQueues = {
  review: TodoReviewEntry[];
  negotiating: TodoNegotiatingEntry[];
  register: TodoRegisterEntry[];
  packable: TodoPackableEntry[];
  system: TodoSystemEntry[];
};

export function todoPendingCount(queues: TodoQueues): number {
  return (
    queues.review.length +
    queues.negotiating.length +
    queues.register.length +
    queues.packable.length +
    queues.system.length
  );
}

/** First-class decision as threaded through collaboration payloads. */
export type DecisionLike = {
  status: "want" | "negotiate" | "pass" | "bought";
  decidedById?: string;
  decidedByName?: string | null;
  decidedAt?: string | null;
};

/** Structural minimum of a collaboration item (chat + catalog shapes). */
export type SharedItemLike = {
  id: string;
  titleRaw: string;
  titleZh?: string | null;
  priceCurrent?: number | null;
  source?: { key?: string; displayName?: string | null } | null;
  images?: readonly (string | { url: string })[] | null;
  product?: { titleZh?: string | null } | null;
  copiedAt?: string | null;
  decision?: DecisionLike | null;
};

export type ShareRoundLike = {
  id: string;
  createdAt: string;
  createdBy?: { name?: string | null } | null;
  items: readonly {
    itemId: string;
    copiedAt?: string | null;
    decision?: DecisionLike | null;
    item: SharedItemLike;
  }[];
};

export type ShareMessageLike = {
  id: string;
  senderId: string;
  createdAt: string;
  sender?: { name?: string | null } | null;
  item?: SharedItemLike | null;
  bundleItems?: readonly SharedItemLike[] | null;
};

export type NegotiationLike = {
  id: string;
  status: "in_progress" | "success" | "failed";
  statusChangedAt: string;
  item: SharedItemLike;
};

export type PurchaseAnalysisLike = {
  jobId: string;
  state?: string | null;
  createdAt?: string | null;
  item?: SharedItemLike | null;
};

export type InventoryOrderLike = {
  id: string;
  orderNumber: string;
  name: string | null;
  status: "in_stock" | "partially_sold" | "sold_out";
  remainingQuantity: number;
  purchasedAt: string | null;
  imageUrl: string | null;
  /** Unit-cost inputs for the declared-value estimate (see shipping). */
  averageCost?: number | null;
  purchaseCost?: number;
  initialQuantity?: number;
};

export type AiResourcesLike = {
  remainingLocalBudget: number;
  dailyTokenLimit: number;
  expiresAt: string | null;
  quotaState?: "normal" | "degraded" | "stopped";
  backgroundStopped?: boolean;
};

function itemRef(item: SharedItemLike): TodoItemRef {
  const firstImage = item.images?.[0];
  return {
    id: item.id,
    title:
      item.titleZh?.trim() ||
      item.product?.titleZh?.trim() ||
      item.titleRaw?.trim() ||
      "未命名商品",
    imageUrl:
      typeof firstImage === "string"
        ? firstImage
        : (firstImage?.url ?? null),
    priceYen:
      typeof item.priceCurrent === "number" ? item.priceCurrent : null,
    sourceName: item.source?.displayName?.trim() || null,
  };
}

function pendingDecision(
  item: SharedItemLike,
  decision: DecisionLike | null | undefined,
  purchasedItemIds: ReadonlySet<string>,
  dislikedItemIds: ReadonlySet<string>,
): boolean {
  return (
    !decision &&
    !purchasedItemIds.has(item.id) &&
    !dislikedItemIds.has(item.id)
  );
}

/**
 * Shares awaiting the owner's decision: share-round rows and direct
 * item/bundle messages from the partner whose item has no decision
 * yet. Copying a negotiation script no longer settles an item - only
 * a decision does. Purchased and disliked items stay excluded as
 * safety nets for shares that predate the decision model.
 */
export function buildReviewQueue(
  rounds: readonly ShareRoundLike[],
  messages: readonly ShareMessageLike[],
  accountId: string,
  purchasedItemIds: ReadonlySet<string>,
  dislikedItemIds: ReadonlySet<string>,
): TodoReviewEntry[] {
  const byItemId = new Map<string, TodoReviewEntry>();
  const offer = (entry: TodoReviewEntry) => {
    const existing = byItemId.get(entry.item.id);
    if (!existing || entry.sharedAt < existing.sharedAt)
      byItemId.set(entry.item.id, entry);
  };
  for (const round of rounds) {
    for (const row of round.items) {
      if (
        !pendingDecision(
          row.item,
          row.decision ?? row.item.decision,
          purchasedItemIds,
          dislikedItemIds,
        )
      )
        continue;
      offer({
        key: `round-${round.id}-${row.itemId}`,
        item: itemRef(row.item),
        sharedByName: round.createdBy?.name?.trim() || null,
        sharedAt: round.createdAt,
      });
    }
  }
  for (const message of messages) {
    if (message.senderId === accountId) continue;
    const shared = [
      ...(message.item ? [message.item] : []),
      ...(message.bundleItems ?? []),
    ];
    for (const item of shared) {
      if (!pendingDecision(item, item.decision, purchasedItemIds, dislikedItemIds))
        continue;
      offer({
        key: `message-${message.id}-${item.id}`,
        item: itemRef(item),
        sharedByName: message.sender?.name?.trim() || null,
        sharedAt: message.createdAt,
      });
    }
  }
  return [...byItemId.values()].sort((a, b) =>
    a.sharedAt.localeCompare(b.sharedAt),
  );
}

/**
 * Everything currently being negotiated: items whose decision is
 * "negotiate" (from share rounds and messages) unioned with open
 * negotiation cases, deduped by item, longest-waiting first. Decision
 * entries wait from their decidedAt, case entries from statusChangedAt.
 */
export function buildNegotiatingQueue(
  negotiations: readonly NegotiationLike[],
  rounds: readonly ShareRoundLike[] = [],
  messages: readonly ShareMessageLike[] = [],
): TodoNegotiatingEntry[] {
  const byItemId = new Map<string, TodoNegotiatingEntry>();
  const offer = (entry: TodoNegotiatingEntry) => {
    const existing = byItemId.get(entry.item.id);
    if (!existing || entry.statusChangedAt < existing.statusChangedAt)
      byItemId.set(entry.item.id, entry);
  };
  for (const entry of negotiations) {
    if (entry.status !== "in_progress") continue;
    offer({
      key: `negotiation-${entry.id}`,
      item: itemRef(entry.item),
      statusChangedAt: entry.statusChangedAt,
    });
  }
  const offerDecision = (item: SharedItemLike, key: string) => {
    if (item.decision?.status !== "negotiate") return;
    offer({
      key,
      item: itemRef(item),
      statusChangedAt: item.decision.decidedAt ?? "",
    });
  };
  for (const round of rounds) {
    for (const row of round.items) {
      offerDecision(
        { ...row.item, decision: row.decision ?? row.item.decision },
        `decision-round-${round.id}-${row.itemId}`,
      );
    }
  }
  for (const message of messages) {
    const shared = [
      ...(message.item ? [message.item] : []),
      ...(message.bundleItems ?? []),
    ];
    for (const item of shared) {
      offerDecision(item, `decision-message-${message.id}-${item.id}`);
    }
  }
  return [...byItemId.values()].sort((a, b) =>
    a.statusChangedAt.localeCompare(b.statusChangedAt),
  );
}

/**
 * Bought but not yet recorded: negotiations that succeeded and link
 * analyses that completed, whose item has no purchase record yet.
 */
export function buildRegisterQueue(
  negotiations: readonly NegotiationLike[],
  analyses: readonly PurchaseAnalysisLike[],
  purchasedItemIds: ReadonlySet<string>,
): TodoRegisterEntry[] {
  const entries: TodoRegisterEntry[] = [];
  const seen = new Set<string>();
  for (const entry of negotiations) {
    if (entry.status !== "success" || purchasedItemIds.has(entry.item.id))
      continue;
    seen.add(entry.item.id);
    entries.push({
      key: `register-negotiation-${entry.id}`,
      item: itemRef(entry.item),
      origin: "negotiation",
      at: entry.statusChangedAt,
    });
  }
  for (const analysis of analyses) {
    if (analysis.state !== "completed" || !analysis.item) continue;
    if (purchasedItemIds.has(analysis.item.id) || seen.has(analysis.item.id))
      continue;
    seen.add(analysis.item.id);
    entries.push({
      key: `register-analysis-${analysis.jobId}`,
      item: itemRef(analysis.item),
      origin: "analysis",
      at: analysis.createdAt ?? null,
    });
  }
  return entries;
}

/**
 * Packable-parcel reminder: sums the declared-value estimate of all stock
 * that has not been shipped or sold yet — same per-unit default the
 * shipping workspace pre-fills (average cost, else purchase cost spread
 * over the initial quantity). The reminder exists only once the pile can
 * fill a parcel, i.e. its estimate reaches the shipping target band;
 * below that it stays silent, and without a usable rate it cannot judge.
 */
export function buildPackableReminder(
  orders: readonly InventoryOrderLike[],
  rateJpyToCny: number | null | undefined,
): TodoPackableEntry[] {
  if (!rateJpyToCny || !Number.isFinite(rateJpyToCny) || rateJpyToCny <= 0)
    return [];
  let orderCount = 0;
  let totalQuantity = 0;
  let totalDeclaredYen = 0;
  for (const order of orders) {
    if (order.status === "sold_out" || order.remainingQuantity <= 0) continue;
    const unit = Math.max(
      0,
      Math.round(
        order.averageCost ??
          (order.purchaseCost ?? 0) / Math.max(1, order.initialQuantity ?? 1),
      ),
    );
    if (unit <= 0) continue;
    orderCount += 1;
    totalQuantity += order.remainingQuantity;
    totalDeclaredYen += unit * order.remainingQuantity;
  }
  const totalDeclaredCny = Math.round(totalDeclaredYen * rateJpyToCny);
  if (orderCount === 0 || totalDeclaredCny < SHIPPING_TARGET_MIN_CNY)
    return [];
  return [
    {
      key: "packable",
      orderCount,
      totalQuantity,
      totalDeclaredYen,
      totalDeclaredCny,
    },
  ];
}

/** System notices: AI gift expiry/budget and monitoring failures. */
export const AI_EXPIRY_NOTICE_DAYS = 14;
export const AI_LOW_BUDGET_FRACTION = 0.1;

export function buildSystemQueue(input: {
  resources: AiResourcesLike | null;
  failedJobs24h: number;
  now?: Date;
}): TodoSystemEntry[] {
  const entries: TodoSystemEntry[] = [];
  const now = input.now ?? new Date();
  const resources = input.resources;
  if (resources?.expiresAt) {
    const daysLeft = Math.ceil(
      (new Date(resources.expiresAt).getTime() - now.getTime()) / 86_400_000,
    );
    if (daysLeft <= AI_EXPIRY_NOTICE_DAYS) {
      entries.push({
        key: "system-ai-expiry",
        title: "AI 赠送包即将到期",
        detail:
          daysLeft <= 0
            ? "赠送包已到期，后台翻译与分类会暂停"
            : `赠送包 ${daysLeft} 天后到期，到期后后台翻译与分类会暂停`,
        target: "workbench",
      });
    }
  }
  if (
    resources &&
    resources.dailyTokenLimit > 0 &&
    (resources.backgroundStopped ||
      resources.quotaState === "stopped" ||
      resources.remainingLocalBudget <=
        resources.dailyTokenLimit * AI_LOW_BUDGET_FRACTION)
  ) {
    entries.push({
      key: "system-ai-budget",
      title:
        resources.backgroundStopped || resources.quotaState === "stopped"
          ? "今日后台 AI 已暂停（保留实时额度）"
          : "今日 AI 额度接近用完",
      detail: `今日剩余约 ${Math.max(0, resources.remainingLocalBudget).toLocaleString("zh-CN")} tokens`,
      target: "workbench",
    });
  }
  if (input.failedJobs24h > 0) {
    entries.push({
      key: "system-monitoring-failures",
      title: "监控任务出现失败",
      detail: `过去 24 小时有 ${input.failedJobs24h} 个监控任务失败`,
      target: "monitoring",
    });
  }
  return entries;
}
