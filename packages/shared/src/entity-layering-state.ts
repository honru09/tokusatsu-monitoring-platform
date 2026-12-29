// K10 shared entity-layering state contract for API, Worker, and Valuation (K12).
// Stores two-layer relationship metadata inside Item.extractionEvidence.__entityLayering
// without requiring schema changes or physical deletion of original Item rows.

export type SharedPhysicalUnitLinkKind = "relist" | "cross_platform_same_unit";
export type SharedPhysicalUnitLinkStatus = "active" | "revoked";

export type SharedPhysicalUnitLink = {
  linkId: string;
  groupId: string;
  primaryItemId: string;
  linkedItemId: string;
  linkKind: SharedPhysicalUnitLinkKind;
  status: SharedPhysicalUnitLinkStatus;
  reversible: true;
  shadowOnly: boolean;
  confidence: number;
  evidence: string[];
  createdAt: string;
  createdBy: string;
  revokedAt?: string | null;
  revokedBy?: string | null;
  revokeReason?: string | null;
};

export type SharedNeighborRejection = {
  rejectedTargetId: string;
  targetKind: "product" | "item";
  rejectedAt: string;
  rejectedBy: string;
  reason: string;
};

export type SharedEntityLayeringState = {
  contractVersion: "k10-v1";
  shadowOnly: boolean;
  rejectedNeighbors: SharedNeighborRejection[];
  physicalUnitLinks: SharedPhysicalUnitLink[];
  lastRebuildAt?: string | null;
  lastRebuildSummary?: {
    trigger: string;
    rebuiltProductIds: string[];
    independentPriceCount: number;
    alertsRebuiltForItemIds: string[];
  } | null;
};

export type SharedEntityLayeringSwitches = {
  enabled: boolean;
  shadowMode: boolean;
};

function parseBoolEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: boolean,
): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === "true" || raw === "1" || raw === "on") return true;
  if (raw === "false" || raw === "0" || raw === "off") return false;
  return fallback;
}

export function sharedEntityLayeringSwitches(
  env: Record<string, string | undefined> = process.env,
): SharedEntityLayeringSwitches {
  return {
    enabled: parseBoolEnv(env, "ENTITY_LAYERING_ENABLED", true),
    shadowMode: parseBoolEnv(env, "ENTITY_LAYERING_SHADOW", true),
  };
}

export function readSharedEntityLayering(
  extractionEvidence: unknown,
): SharedEntityLayeringState {
  const root =
    extractionEvidence &&
    typeof extractionEvidence === "object" &&
    !Array.isArray(extractionEvidence)
      ? (extractionEvidence as Record<string, unknown>)
      : {};
  const raw =
    root.__entityLayering &&
    typeof root.__entityLayering === "object" &&
    !Array.isArray(root.__entityLayering)
      ? (root.__entityLayering as Record<string, unknown>)
      : {};
  return {
    contractVersion: "k10-v1",
    shadowOnly:
      typeof raw.shadowOnly === "boolean"
        ? raw.shadowOnly
        : sharedEntityLayeringSwitches().shadowMode,
    rejectedNeighbors: Array.isArray(raw.rejectedNeighbors)
      ? (raw.rejectedNeighbors as SharedNeighborRejection[])
      : [],
    physicalUnitLinks: Array.isArray(raw.physicalUnitLinks)
      ? (raw.physicalUnitLinks as SharedPhysicalUnitLink[])
      : [],
    lastRebuildAt:
      typeof raw.lastRebuildAt === "string" ? raw.lastRebuildAt : null,
    lastRebuildSummary:
      raw.lastRebuildSummary && typeof raw.lastRebuildSummary === "object"
        ? (raw.lastRebuildSummary as SharedEntityLayeringState["lastRebuildSummary"])
        : null,
  };
}

export function writeSharedEntityLayering(
  currentEvidence: unknown,
  nextLayering: SharedEntityLayeringState,
): Record<string, unknown> {
  const base =
    currentEvidence &&
    typeof currentEvidence === "object" &&
    !Array.isArray(currentEvidence)
      ? (currentEvidence as Record<string, unknown>)
      : currentEvidence == null
        ? {}
        : { legacy: currentEvidence };
  return {
    ...base,
    __entityLayering: nextLayering,
  };
}

/**
 * Collects unique active physical-unit links across a list of items, and
 * resolves the physical-unit cluster root ID for every item.
 * Revoked links never merge items; shadow links are ignored unless
 * `includeShadowLinks` is true.
 */
export function buildPhysicalUnitClusterMap(
  items: readonly { id: string; extractionEvidence?: unknown }[],
  explicitLinks: readonly SharedPhysicalUnitLink[] = [],
  options: { includeShadowLinks?: boolean } = {},
): {
  clusterRootByItemId: Map<string, string>;
  activeLinks: SharedPhysicalUnitLink[];
} {
  const includeShadow = options.includeShadowLinks === true;
  const linkById = new Map<string, SharedPhysicalUnitLink>();
  for (const item of items) {
    for (const link of readSharedEntityLayering(item.extractionEvidence)
      .physicalUnitLinks) {
      linkById.set(link.linkId, link);
    }
  }
  for (const link of explicitLinks) {
    linkById.set(link.linkId, link);
  }

  const activeLinks = [...linkById.values()].filter(
    (link) => link.status === "active" && (includeShadow || !link.shadowOnly),
  );

  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let cur = id;
    while (parent.has(cur) && parent.get(cur) !== cur) {
      cur = parent.get(cur)!;
    }
    let walk = id;
    while (parent.has(walk) && parent.get(walk) !== cur) {
      const next = parent.get(walk)!;
      parent.set(walk, cur);
      walk = next;
    }
    return cur;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  for (const item of items) parent.set(item.id, item.id);
  for (const link of activeLinks) {
    if (!parent.has(link.primaryItemId))
      parent.set(link.primaryItemId, link.primaryItemId);
    if (!parent.has(link.linkedItemId))
      parent.set(link.linkedItemId, link.linkedItemId);
    union(link.primaryItemId, link.linkedItemId);
  }

  const clusterRootByItemId = new Map<string, string>();
  for (const id of parent.keys()) {
    clusterRootByItemId.set(id, find(id));
  }

  return { clusterRootByItemId, activeLinks };
}
