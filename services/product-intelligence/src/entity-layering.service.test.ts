import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  itemFindUnique: vi.fn(),
  itemFindMany: vi.fn(),
  itemUpdate: vi.fn(),
  productUpsert: vi.fn(),
  queryRaw: vi.fn(),
  reviewUpsert: vi.fn(),
  reviewUpdateMany: vi.fn(),
  manualReviewCreate: vi.fn(),
  marketSnapshotUpsert: vi.fn(),
  crossMarketUpdateMany: vi.fn(),
}));

vi.mock("@tokusatsu/db", () => ({
  prisma: {
    item: {
      findUnique: db.itemFindUnique,
      findMany: db.itemFindMany,
      update: db.itemUpdate,
    },
    product: {
      upsert: db.productUpsert,
      findMany: vi.fn(),
    },
    franchise: { upsert: vi.fn().mockResolvedValue({ id: "franchise-1" }) },
    series: { upsert: vi.fn().mockResolvedValue({ id: "series-1" }) },
    productManufacturer: {
      upsert: vi.fn().mockResolvedValue({ id: "manufacturer-1" }),
    },
    productToyType: { upsert: vi.fn().mockResolvedValue({ id: "toy-type-1" }) },
    reviewQueue: {
      upsert: db.reviewUpsert,
      updateMany: db.reviewUpdateMany,
    },
    manualReview: { create: db.manualReviewCreate },
    marketSnapshot: { upsert: db.marketSnapshotUpsert },
    crossMarketOpportunity: { updateMany: db.crossMarketUpdateMany },
    $queryRaw: db.queryRaw,
  },
  Prisma: {
    empty: {},
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
      strings: [...strings],
      values,
    }),
  },
}));

import {
  createReversiblePhysicalUnitLink,
  matchOrCreateProduct,
  rejectNeighborCandidate,
  revokePhysicalUnitLinkAndRebuild,
} from "./index.js";

beforeEach(() => {
  vi.clearAllMocks();
  db.queryRaw.mockResolvedValue([]);
  db.productUpsert.mockResolvedValue({ id: "product-new" });
  db.itemUpdate.mockResolvedValue({});
  db.reviewUpsert.mockResolvedValue({});
  db.reviewUpdateMany.mockResolvedValue({ count: 1 });
  db.manualReviewCreate.mockResolvedValue({});
  db.marketSnapshotUpsert.mockResolvedValue({});
  db.crossMarketUpdateMany.mockResolvedValue({ count: 2 });
});

describe("K10 product-intelligence entity layering service", () => {
  it("persists neighbor rejection and prevents rejected neighbor from auto-matching", async () => {
    db.itemFindUnique.mockResolvedValueOnce({
      id: "item-1",
      extractionEvidence: null,
    });

    const rejection = await rejectNeighborCandidate({
      itemId: "item-1",
      rejectedTargetId: "prod-wrong",
      targetKind: "product",
      actor: "wang",
      reason: "different_edition",
    });

    expect("rejectedCount" in rejection && rejection.rejectedCount).toBe(1);
    expect(db.manualReviewCreate).toHaveBeenCalledTimes(1);

    // Next matchOrCreateProduct skips prod-wrong even with high trigram score
    const storedEvidence = {
      __entityLayering:
        "state" in rejection ? rejection.state : undefined,
    };
    db.itemFindUnique.mockResolvedValueOnce({
      id: "item-1",
      titleRaw: "CSM ファイズドライバー",
      descriptionRaw: null,
      manufacturer: "bandai",
      categoryToyType: "dx_belt",
      conditionGrade: "used",
      confidence: 0.95,
      quantityEst: 1,
      needsReview: false,
      extractionEvidence: storedEvidence,
    });
    db.queryRaw.mockResolvedValueOnce([
      {
        id: "prod-wrong",
        normalizedName: "csm ファイズドライバー",
        productLine: "csm",
        franchiseKey: "KAMEN_RIDER",
        seriesKey: "KAMEN_RIDER_FAIZ",
        manufacturerKey: "bandai",
        toyTypeKey: "dx_belt",
      },
    ]);

    const match = await matchOrCreateProduct("item-1");
    expect(match.productId).toBe("product-new");
  });

  it("blocks A-B-C transitive version conflict chain before creating physical link", async () => {
    // Primary item B (untagged) already linked to A (DX); trying to link C (CSM) must fail!
    db.itemFindUnique
      .mockResolvedValueOnce({
        id: "item-b",
        sourceItemId: "m-b",
        productId: "p-1",
        titleRaw: "ファイズドライバー 仮面ライダー555",
        normalizedTitle: "ファイズドライバー 仮面ライダー555",
        descriptionRaw: null,
        sellerId: "s-1",
        priceCurrent: 15_000,
        shippingFee: 0,
        conditionGrade: "used",
        status: "active",
        quantityEst: 1,
        source: { key: "mercari" },
        images: [],
        extractionEvidence: {
          __entityLayering: {
            contractVersion: "k10-v1",
            shadowOnly: false,
            rejectedNeighbors: [],
            physicalUnitLinks: [
              {
                linkId: "link-ab",
                groupId: "grp-ab",
                primaryItemId: "item-a",
                linkedItemId: "item-b",
                linkKind: "cross_platform_same_unit",
                status: "active",
                reversible: true,
                shadowOnly: false,
                confidence: 0.9,
                evidence: ["existing"],
                createdAt: "2026-12-19T00:00:00.000Z",
                createdBy: "operator",
              },
            ],
            setContainments: [],
          },
        },
      })
      .mockResolvedValueOnce({
        id: "item-c",
        sourceItemId: "r-c",
        productId: "p-1",
        titleRaw: "CSM ファイズドライバー 仮面ライダー555",
        normalizedTitle: "csm ファイズドライバー 仮面ライダー555",
        descriptionRaw: null,
        sellerId: "s-2",
        priceCurrent: 28_000,
        shippingFee: 0,
        conditionGrade: "used",
        status: "active",
        quantityEst: 1,
        source: { key: "rakuma" },
        images: [],
        extractionEvidence: null,
      });

    db.itemFindMany.mockResolvedValueOnce([
      {
        id: "item-a",
        sourceItemId: "y-a",
        productId: "p-1",
        titleRaw: "DX ファイズドライバー 仮面ライダー555",
        normalizedTitle: "dx ファイズドライバー 仮面ライダー555",
        descriptionRaw: null,
        sellerId: "s-3",
        priceCurrent: 8_000,
        shippingFee: 0,
        conditionGrade: "used",
        status: "active",
        quantityEst: 1,
        source: { key: "yahoo_fleamarket" },
        images: [],
        extractionEvidence: null,
      },
    ]);

    const res = await createReversiblePhysicalUnitLink({
      primaryItemId: "item-b",
      linkedItemId: "item-c",
      actor: "wang",
    });

    expect("rejected" in res && res.rejected).toBe("version_conflict_chain");
    expect(db.itemUpdate).not.toHaveBeenCalled();
  });

  it("creates a shadow link without deleting items, then revokes it and rebuilds price snapshots & alerts", async () => {
    const primaryRow = {
      id: "item-m",
      sourceItemId: "m-1",
      productId: "prod-1",
      titleRaw: "CSM ファイズドライバー",
      normalizedTitle: "csm ファイズドライバー",
      descriptionRaw: "実物写真あり",
      sellerId: "s-1",
      priceCurrent: 28_000,
      shippingFee: 0,
      priceTotalEst: 28_000,
      conditionGrade: "used",
      status: "active",
      quantityEst: 1,
      source: { key: "mercari" },
      images: [{ url: "https://static.mercdn.net/item/photo1.jpg", perceptualHash: "h1" }],
      extractionEvidence: null,
    };
    const linkedRow = {
      ...primaryRow,
      id: "item-r",
      sourceItemId: "r-1",
      priceCurrent: 29_000,
      priceTotalEst: 29_000,
      source: { key: "rakuma" },
    };

    db.itemFindUnique
      .mockResolvedValueOnce(primaryRow)
      .mockResolvedValueOnce(linkedRow);

    const created = await createReversiblePhysicalUnitLink({
      primaryItemId: "item-m",
      linkedItemId: "item-r",
      actor: "wang",
      config: { enabled: true, shadowMode: true, relistWindowDays: 45 },
    });

    expect("link" in created).toBe(true);
    if (!("link" in created) || !created.link) throw new Error("expected link");
    expect(created.shadowOnly).toBe(true);
    expect(created.physicallyDeleted).toBe(false);

    // Now revoke the link and verify price + alert rebuild
    const activeLink = { ...created.link, shadowOnly: false };
    const storedLayering = {
      __entityLayering: {
        contractVersion: "k10-v1",
        shadowOnly: false,
        rejectedNeighbors: [],
        physicalUnitLinks: [activeLink],
        setContainments: [],
      },
    };
    db.itemFindUnique
      .mockResolvedValueOnce({ ...primaryRow, extractionEvidence: storedLayering })
      .mockResolvedValueOnce({ ...linkedRow, extractionEvidence: storedLayering });
    db.itemFindMany.mockResolvedValueOnce([
      { ...primaryRow, extractionEvidence: storedLayering },
      { ...linkedRow, extractionEvidence: storedLayering },
      {
        id: "item-3",
        priceCurrent: 31_000,
        shippingFee: 0,
        priceTotalEst: 31_000,
        status: "sold",
        lastSeenAt: new Date(),
        detectedAt: new Date(),
        extractionEvidence: null,
      },
    ]);

    const alertRebuildSpy = vi.fn();
    const revoked = await revokePhysicalUnitLinkAndRebuild({
      linkId: activeLink.linkId,
      primaryItemId: "item-m",
      linkedItemId: "item-r",
      actor: "long",
      reason: "confirmed_two_separate_units",
      onAlertRebuild: alertRebuildSpy,
    });

    expect("revokedLinkId" in revoked).toBe(true);
    if (!("revokedLinkId" in revoked)) throw new Error("expected revocation");
    expect(revoked.physicallyDeleted).toBe(false);
    expect(revoked.rebuiltPriceSamples[0]?.independentUnitCount).toBe(3);
    expect(revoked.rebuiltPriceSamples[0]?.medianPriceJpy).toBe(29_000);
    expect(db.marketSnapshotUpsert).toHaveBeenCalledTimes(1);
    expect(db.crossMarketUpdateMany).toHaveBeenCalledTimes(1);
    expect(alertRebuildSpy).toHaveBeenCalledWith(["item-m", "item-r"], ["prod-1"]);
  });
});
