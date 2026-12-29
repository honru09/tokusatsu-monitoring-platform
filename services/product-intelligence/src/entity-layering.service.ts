import { randomUUID } from "node:crypto";
import { prisma, Prisma } from "@tokusatsu/db";
import {
  deduplicatePhysicalUnitsForPricing,
  detectVersionConflictChain,
  entityLayeringConfigFromEnv,
  evaluatePhysicalUnitLink,
  type EntityLayeringConfig,
  type LayerableListing,
  type PhysicalUnitLinkKind,
  type PhysicalUnitLinkRecord,
} from "@tokusatsu/matching";
import { mergeExtractionEvidence } from "./index.js";

export type StoredNeighborRejection = {
  rejectedTargetId: string;
  targetKind: "product" | "item";
  rejectedAt: string;
  rejectedBy: string;
  reason: string;
};

export type StoredSetContainment = {
  componentProductId?: string | null;
  componentItemId?: string | null;
  relation: "set_contains_component";
  recordedAt: string;
  evidence: string[];
};

export type ItemEntityLayeringState = {
  contractVersion: "k10-v1";
  shadowOnly: boolean;
  rejectedNeighbors: StoredNeighborRejection[];
  physicalUnitLinks: PhysicalUnitLinkRecord[];
  setContainments: StoredSetContainment[];
  lastRebuildAt?: string | null;
  lastRebuildSummary?: {
    trigger: string;
    rebuiltProductIds: string[];
    independentPriceCount: number;
    alertsRebuiltForItemIds: string[];
  } | null;
};

export function readItemEntityLayeringState(
  extractionEvidence: unknown,
): ItemEntityLayeringState {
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
  const rejectedNeighbors = Array.isArray(raw.rejectedNeighbors)
    ? (raw.rejectedNeighbors as StoredNeighborRejection[])
    : [];
  const physicalUnitLinks = Array.isArray(raw.physicalUnitLinks)
    ? (raw.physicalUnitLinks as PhysicalUnitLinkRecord[])
    : [];
  const setContainments = Array.isArray(raw.setContainments)
    ? (raw.setContainments as StoredSetContainment[])
    : [];
  return {
    contractVersion: "k10-v1",
    shadowOnly:
      typeof raw.shadowOnly === "boolean"
        ? raw.shadowOnly
        : entityLayeringConfigFromEnv().shadowMode,
    rejectedNeighbors,
    physicalUnitLinks,
    setContainments,
    lastRebuildAt:
      typeof raw.lastRebuildAt === "string" ? raw.lastRebuildAt : null,
    lastRebuildSummary:
      raw.lastRebuildSummary && typeof raw.lastRebuildSummary === "object"
        ? (raw.lastRebuildSummary as ItemEntityLayeringState["lastRebuildSummary"])
        : null,
  };
}

export function rejectedNeighborIdSet(
  extractionEvidence: unknown,
): Set<string> {
  const state = readItemEntityLayeringState(extractionEvidence);
  return new Set(state.rejectedNeighbors.map((entry) => entry.rejectedTargetId));
}

function asEvidenceJson(
  current: unknown,
  layeringState: ItemEntityLayeringState,
): Prisma.InputJsonValue {
  return mergeExtractionEvidence(current, {
    __entityLayering: layeringState,
  }) as unknown as Prisma.InputJsonValue;
}

/**
 * K10: Persists a neighbor rejection without deleting any Item or Product.
 * Subsequent matching & neighbor recall will never re-suggest or auto-merge
 * this rejected neighbor.
 */
export async function rejectNeighborCandidate(input: {
  itemId: string;
  rejectedTargetId: string;
  targetKind: "product" | "item";
  actor: string;
  reason?: string;
}) {
  const item = await prisma.item.findUnique({ where: { id: input.itemId } });
  if (!item) return { skipped: "missing_item" as const };

  const nowIso = new Date().toISOString();
  const state = readItemEntityLayeringState(item.extractionEvidence);
  const existing = state.rejectedNeighbors.some(
    (entry) =>
      entry.rejectedTargetId === input.rejectedTargetId &&
      entry.targetKind === input.targetKind,
  );
  const nextState: ItemEntityLayeringState = {
    ...state,
    rejectedNeighbors: existing
      ? state.rejectedNeighbors
      : [
          ...state.rejectedNeighbors,
          {
            rejectedTargetId: input.rejectedTargetId,
            targetKind: input.targetKind,
            rejectedAt: nowIso,
            rejectedBy: input.actor,
            reason: input.reason?.trim() || "operator_rejected_neighbor",
          },
        ],
  };

  await prisma.item.update({
    where: { id: item.id },
    data: {
      extractionEvidence: asEvidenceJson(item.extractionEvidence, nextState),
      suspectedDuplicate: false,
    },
  });

  if (typeof prisma.manualReview?.create === "function") {
    await prisma.manualReview.create({
      data: {
        itemId: item.id,
        actor: input.actor,
        reason: `k10_reject_neighbor:${input.targetKind}:${input.rejectedTargetId}`,
        beforeData: {
          rejectedNeighbors: state.rejectedNeighbors,
        } as unknown as Prisma.InputJsonValue,
        afterData: {
          rejectedNeighbors: nextState.rejectedNeighbors,
        } as unknown as Prisma.InputJsonValue,
      },
    });
  }

  return {
    itemId: item.id,
    rejectedTargetId: input.rejectedTargetId,
    targetKind: input.targetKind,
    rejectedCount: nextState.rejectedNeighbors.length,
    state: nextState,
  };
}

/**
 * K10: Creates a reversible cross-platform or relist physical-unit link.
 * - Never physically deletes either Item row.
 * - Checks full-cluster version conflict chain A-B-C before linking.
 * - Respects K19 shadow switch (`ENTITY_LAYERING_SHADOW=true` by default):
 *   in shadow mode, records the link with `shadowOnly: true` and queues a
 *   review item without mutating hard duplicate flags.
 */
export async function createReversiblePhysicalUnitLink(input: {
  primaryItemId: string;
  linkedItemId: string;
  linkKind?: PhysicalUnitLinkKind;
  actor: string;
  reason?: string;
  shadowOverride?: boolean;
  config?: EntityLayeringConfig;
}) {
  const config = input.config ?? entityLayeringConfigFromEnv();
  if (!config.enabled) {
    return { skipped: "entity_layering_disabled" as const };
  }
  if (input.primaryItemId === input.linkedItemId) {
    return { skipped: "same_item" as const };
  }

  const [primary, linked] = await Promise.all([
    prisma.item.findUnique({
      where: { id: input.primaryItemId },
      include: { source: true, images: true },
    }),
    prisma.item.findUnique({
      where: { id: input.linkedItemId },
      include: { source: true, images: true },
    }),
  ]);
  if (!primary || !linked) return { skipped: "missing_item" as const };

  const toLayerable = (row: typeof primary): LayerableListing => {
    const ext =
      row.extractionEvidence &&
      typeof row.extractionEvidence === "object" &&
      !Array.isArray(row.extractionEvidence)
        ? ((row.extractionEvidence as Record<string, unknown>)
            .structuredExtraction as Record<string, unknown> | undefined)
        : undefined;
    const version = (ext?.version as Record<string, unknown> | undefined) ?? {};
    const lot = (ext?.lot as Record<string, unknown> | undefined) ?? {};
    const mainBody =
      (ext?.mainBody as Record<string, unknown> | undefined) ?? {};
    const functionality =
      (ext?.functionality as Record<string, unknown> | undefined) ?? {};
    return {
      id: row.id,
      sourceKey: row.source?.key ?? "unknown",
      sourceItemId: row.sourceItemId,
      productId: row.productId,
      titleRaw: row.titleRaw,
      normalizedName: row.normalizedTitle,
      descriptionRaw: row.descriptionRaw,
      sellerId: row.sellerId,
      priceCurrent: row.priceCurrent,
      shippingFee: row.shippingFee,
      conditionGrade: row.conditionGrade,
      status: row.status,
      productLine:
        typeof version.productLine === "string" ? version.productLine : null,
      releaseEdition:
        typeof version.releaseEdition === "string"
          ? version.releaseEdition
          : null,
      saleStructure:
        typeof lot.saleStructure === "string"
          ? (lot.saleStructure as LayerableListing["saleStructure"])
          : null,
      mainBodyStatus:
        typeof mainBody.status === "string"
          ? (mainBody.status as LayerableListing["mainBodyStatus"])
          : null,
      functionalityStatus:
        typeof functionality.status === "string" ? functionality.status : null,
      quantityEst: row.quantityEst,
      imageUrls: (row.images ?? []).map((img) => img.url),
      imageHashes: (row.images ?? [])
        .map((img) => img.perceptualHash)
        .filter((h): h is string => Boolean(h)),
      detectedAt: row.detectedAt,
      listedAt: row.listedAt,
      lastSeenAt: row.lastSeenAt,
    };
  };

  const primaryLayerable = toLayerable(primary);
  const linkedLayerable = toLayerable(linked);

  // Check chain conflicts including any existing active physical-unit peers
  const primaryState = readItemEntityLayeringState(primary.extractionEvidence);
  const linkedState = readItemEntityLayeringState(linked.extractionEvidence);
  const existingPeerIds = [
    ...new Set([
      ...primaryState.physicalUnitLinks
        .filter((l) => l.status === "active")
        .flatMap((l) => [l.primaryItemId, l.linkedItemId]),
      ...linkedState.physicalUnitLinks
        .filter((l) => l.status === "active")
        .flatMap((l) => [l.primaryItemId, l.linkedItemId]),
    ]),
  ].filter((id) => id !== primary.id && id !== linked.id);

  const peerRows =
    existingPeerIds.length > 0 && typeof prisma.item.findMany === "function"
      ? await prisma.item.findMany({
          where: { id: { in: existingPeerIds } },
          include: { source: true, images: true },
        })
      : [];

  const chainCheck = detectVersionConflictChain([
    primaryLayerable,
    linkedLayerable,
    ...peerRows.map(toLayerable),
  ]);
  if (!chainCheck.safeToMergeCluster) {
    return {
      rejected: "version_conflict_chain" as const,
      conflicts: chainCheck.conflicts,
    };
  }

  const evalResult = evaluatePhysicalUnitLink(
    primaryLayerable,
    linkedLayerable,
    config,
  );
  if (evalResult.decision === "set_contains_component") {
    return {
      rejected: "set_contains_component" as const,
      reasons: evalResult.reasons,
    };
  }

  const shadowOnly =
    input.shadowOverride !== undefined ? input.shadowOverride : config.shadowMode;
  const existingActive = primaryState.physicalUnitLinks.find(
    (l) => l.status === "active",
  );
  const linkRecord: PhysicalUnitLinkRecord = {
    linkId: randomUUID(),
    groupId: existingActive?.groupId ?? `phys-${randomUUID().slice(0, 12)}`,
    primaryItemId: primary.id,
    linkedItemId: linked.id,
    linkKind:
      input.linkKind ??
      evalResult.linkKind ??
      (primaryLayerable.sourceKey === linkedLayerable.sourceKey
        ? "relist"
        : "cross_platform_same_unit"),
    status: "active",
    reversible: true,
    shadowOnly,
    confidence: evalResult.confidence,
    evidence: [
      ...(input.reason?.trim() ? [input.reason.trim()] : []),
      ...evalResult.reasons,
    ],
    createdAt: new Date().toISOString(),
    createdBy: input.actor,
    revokedAt: null,
    revokedBy: null,
    revokeReason: null,
  };

  const nextPrimaryState: ItemEntityLayeringState = {
    ...primaryState,
    shadowOnly,
    physicalUnitLinks: [...primaryState.physicalUnitLinks, linkRecord],
  };
  const nextLinkedState: ItemEntityLayeringState = {
    ...linkedState,
    shadowOnly,
    physicalUnitLinks: [...linkedState.physicalUnitLinks, linkRecord],
  };

  await prisma.item.update({
    where: { id: primary.id },
    data: {
      extractionEvidence: asEvidenceJson(
        primary.extractionEvidence,
        nextPrimaryState,
      ),
    },
  });
  await prisma.item.update({
    where: { id: linked.id },
    data: {
      extractionEvidence: asEvidenceJson(
        linked.extractionEvidence,
        nextLinkedState,
      ),
      // Never physically delete; in shadow mode don't mutate suspectedDuplicate
      ...(!shadowOnly ? { suspectedDuplicate: true } : {}),
    },
  });

  if (typeof prisma.reviewQueue?.upsert === "function") {
    await prisma.reviewQueue.upsert({
      where: { itemId_status: { itemId: linked.id, status: "pending" } },
      update: {
        productId: linked.productId ?? primary.productId,
        reasons: [
          shadowOnly
            ? "k10:同一实物影子关联待复核"
            : "k10:同一实物跨平台/重挂关联（可撤销）",
        ],
        fieldConfidences: {
          physicalUnitLink: linkRecord.confidence,
        } as Prisma.InputJsonValue,
        suggestedChanges: {
          physicalUnitLink: linkRecord,
        } as unknown as Prisma.InputJsonValue,
      },
      create: {
        itemId: linked.id,
        productId: linked.productId ?? primary.productId,
        reasons: [
          shadowOnly
            ? "k10:同一实物影子关联待复核"
            : "k10:同一实物跨平台/重挂关联（可撤销）",
        ],
        fieldConfidences: {
          physicalUnitLink: linkRecord.confidence,
        } as Prisma.InputJsonValue,
        suggestedChanges: {
          physicalUnitLink: linkRecord,
        } as unknown as Prisma.InputJsonValue,
      },
    });
  }

  return {
    link: linkRecord,
    shadowOnly,
    physicallyDeleted: false as const,
  };
}

export interface RevocationRebuildResult {
  revokedLinkId: string;
  affectedItemIds: string[];
  rebuiltProductIds: string[];
  rebuiltPriceSamples: Array<{
    productId: string;
    totalListings: number;
    independentUnitCount: number;
    medianPriceJpy: number | null;
    minPriceJpy: number | null;
    maxPriceJpy: number | null;
  }>;
  alertsRebuiltForItemIds: string[];
  physicallyDeleted: false;
}

function computeMedian(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/**
 * K10: Revokes a physical-unit link without deleting any original Item or
 * link history, and rebuilds deduplicated price stats (MarketSnapshot) and
 * alert/opportunity eligibility for the unlinked items!
 */
export async function revokePhysicalUnitLinkAndRebuild(input: {
  linkId: string;
  primaryItemId: string;
  linkedItemId: string;
  actor: string;
  reason?: string;
  onAlertRebuild?: (itemIds: string[], productIds: string[]) => Promise<void> | void;
}): Promise<RevocationRebuildResult | { skipped: "missing_item" | "link_not_found" }> {
  const [primary, linked] = await Promise.all([
    prisma.item.findUnique({ where: { id: input.primaryItemId } }),
    prisma.item.findUnique({ where: { id: input.linkedItemId } }),
  ]);
  if (!primary || !linked) return { skipped: "missing_item" };

  const primaryState = readItemEntityLayeringState(primary.extractionEvidence);
  const linkedState = readItemEntityLayeringState(linked.extractionEvidence);
  const hasLink =
    primaryState.physicalUnitLinks.some((l) => l.linkId === input.linkId) ||
    linkedState.physicalUnitLinks.some((l) => l.linkId === input.linkId);
  if (!hasLink) return { skipped: "link_not_found" };

  const revokedAt = new Date().toISOString();
  const revokeReason = input.reason?.trim() || "operator_revoked_link";

  const revokeInList = (links: PhysicalUnitLinkRecord[]) =>
    links.map((link) =>
      link.linkId === input.linkId
        ? {
            ...link,
            status: "revoked" as const,
            revokedAt,
            revokedBy: input.actor,
            revokeReason,
          }
        : link,
    );

  const nextPrimaryLinks = revokeInList(primaryState.physicalUnitLinks);
  const nextLinkedLinks = revokeInList(linkedState.physicalUnitLinks);

  const affectedProductIds = [
    ...new Set(
      [primary.productId, linked.productId].filter((id): id is string =>
        Boolean(id),
      ),
    ),
  ];
  const affectedItemIds = [primary.id, linked.id];

  // Rebuild price samples per affected product after revocation
  const rebuiltPriceSamples: RevocationRebuildResult["rebuiltPriceSamples"] = [];
  for (const productId of affectedProductIds) {
    const productItems =
      typeof prisma.item.findMany === "function"
        ? await prisma.item.findMany({
            where: { productId, deletedAt: null },
            select: {
              id: true,
              priceCurrent: true,
              shippingFee: true,
              priceTotalEst: true,
              status: true,
              lastSeenAt: true,
              detectedAt: true,
              extractionEvidence: true,
            },
          })
        : [];

    const allLinks: PhysicalUnitLinkRecord[] = [];
    for (const row of productItems) {
      const rowLinks =
        row.id === primary.id
          ? nextPrimaryLinks
          : row.id === linked.id
            ? nextLinkedLinks
            : readItemEntityLayeringState(row.extractionEvidence)
                .physicalUnitLinks;
      for (const l of rowLinks) {
        if (!allLinks.some((existing) => existing.linkId === l.linkId)) {
          allLinks.push(l);
        }
      }
    }

    const dedup = deduplicatePhysicalUnitsForPricing(productItems, allLinks);
    const prices = dedup.independentUnits
      .map((row) =>
        row.shippingFee != null
          ? row.priceCurrent + row.shippingFee
          : row.priceTotalEst,
      )
      .filter((v) => Number.isFinite(v) && v > 0);
    const medianPriceJpy = computeMedian(prices);
    const minPriceJpy = prices.length ? Math.min(...prices) : null;
    const maxPriceJpy = prices.length ? Math.max(...prices) : null;

    rebuiltPriceSamples.push({
      productId,
      totalListings: productItems.length,
      independentUnitCount: dedup.independentUnits.length,
      medianPriceJpy,
      minPriceJpy,
      maxPriceJpy,
    });

    if (typeof prisma.marketSnapshot?.upsert === "function") {
      const todayUtc = new Date();
      todayUtc.setUTCHours(0, 0, 0, 0);
      const soldCount = dedup.independentUnits.filter(
        (r) => r.status === "sold",
      ).length;
      const activeCount = dedup.independentUnits.filter(
        (r) => r.status === "active",
      ).length;
      await prisma.marketSnapshot.upsert({
        where: {
          productId_windowDays_snapshotDate: {
            productId,
            windowDays: 30,
            snapshotDate: todayUtc,
          },
        },
        update: {
          observedCount: dedup.independentUnits.length,
          soldCount,
          activeCount,
          priceMin: minPriceJpy,
          priceMax: maxPriceJpy,
          priceMedian: medianPriceJpy,
        },
        create: {
          productId,
          windowDays: 30,
          snapshotDate: todayUtc,
          observedCount: dedup.independentUnits.length,
          soldCount,
          activeCount,
          priceMin: minPriceJpy,
          priceMax: maxPriceJpy,
          priceMedian: medianPriceJpy,
        },
      });
    }
  }

  // Trigger alert / cross-market opportunity invalidation & rebuild for both items
  if (typeof prisma.crossMarketOpportunity?.updateMany === "function") {
    await prisma.crossMarketOpportunity.updateMany({
      where: { japanItemId: { in: affectedItemIds } },
      data: {
        status: "needs_facts",
        rejectionReason: null,
      },
    });
  }
  if (input.onAlertRebuild) {
    await input.onAlertRebuild(affectedItemIds, affectedProductIds);
  }

  const rebuildSummary = {
    trigger: `revoke_link:${input.linkId}`,
    rebuiltProductIds: affectedProductIds,
    independentPriceCount: rebuiltPriceSamples.reduce(
      (sum, entry) => sum + entry.independentUnitCount,
      0,
    ),
    alertsRebuiltForItemIds: affectedItemIds,
  };

  const nextPrimaryState: ItemEntityLayeringState = {
    ...primaryState,
    physicalUnitLinks: nextPrimaryLinks,
    lastRebuildAt: revokedAt,
    lastRebuildSummary: rebuildSummary,
  };
  const nextLinkedState: ItemEntityLayeringState = {
    ...linkedState,
    physicalUnitLinks: nextLinkedLinks,
    lastRebuildAt: revokedAt,
    lastRebuildSummary: rebuildSummary,
  };

  const linkedStillHasActiveLink = nextLinkedLinks.some(
    (l) => l.status === "active" && !l.shadowOnly,
  );

  await prisma.item.update({
    where: { id: primary.id },
    data: {
      extractionEvidence: asEvidenceJson(
        primary.extractionEvidence,
        nextPrimaryState,
      ),
    },
  });
  await prisma.item.update({
    where: { id: linked.id },
    data: {
      extractionEvidence: asEvidenceJson(
        linked.extractionEvidence,
        nextLinkedState,
      ),
      suspectedDuplicate: linkedStillHasActiveLink,
    },
  });

  if (typeof prisma.reviewQueue?.updateMany === "function") {
    await prisma.reviewQueue.updateMany({
      where: { itemId: { in: affectedItemIds }, status: "pending" },
      data: {
        status: "rejected",
        resolvedBy: input.actor,
        resolvedAt: new Date(revokedAt),
      },
    });
  }

  if (typeof prisma.manualReview?.create === "function") {
    await prisma.manualReview.create({
      data: {
        itemId: linked.id,
        actor: input.actor,
        reason: `k10_revoke_physical_link:${input.linkId}:${revokeReason}`,
        beforeData: {
          physicalUnitLinks: linkedState.physicalUnitLinks,
        } as unknown as Prisma.InputJsonValue,
        afterData: {
          physicalUnitLinks: nextLinkedLinks,
          rebuildSummary,
        } as unknown as Prisma.InputJsonValue,
      },
    });
  }

  return {
    revokedLinkId: input.linkId,
    affectedItemIds,
    rebuiltProductIds: affectedProductIds,
    rebuiltPriceSamples,
    alertsRebuiltForItemIds: affectedItemIds,
    physicallyDeleted: false,
  };
}
