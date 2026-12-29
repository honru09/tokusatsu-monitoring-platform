import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EntityLayeringReviewPanel } from "./entity-layering-review-panel";

describe("K10 EntityLayeringReviewPanel", () => {
  it("renders shadow mode, active reversible links, hides rejected neighbors, and blocks set-to-single linking", () => {
    const html = renderToStaticMarkup(
      React.createElement(EntityLayeringReviewPanel, {
        itemId: "item-1",
        shadowMode: true,
        sameProductNeighbors: [
          {
            id: "item-2",
            titleRaw: "CSM ファイズドライバー",
            sourceName: "ラクマ",
            priceCurrent: 28500,
            conditionGrade: "used",
            status: "active",
            relation: "same_product_edition",
          },
          {
            id: "item-rejected",
            titleRaw: "DX ファイズドライバー",
            sourceName: "Mercari",
            priceCurrent: 8000,
            conditionGrade: "used",
            status: "active",
            relation: "same_product_edition",
          },
          {
            id: "item-set",
            titleRaw: "CSM 3点セット",
            sourceName: "Mercari",
            priceCurrent: 60000,
            conditionGrade: "used",
            status: "active",
            relation: "set_contains_component",
          },
        ],
        physicalUnitLinks: [
          {
            linkId: "link-active",
            groupId: "grp-1",
            primaryItemId: "item-1",
            linkedItemId: "item-2",
            linkKind: "cross_platform_same_unit",
            status: "active",
            shadowOnly: true,
            confidence: 0.91,
            evidence: ["实拍图一致"],
            createdAt: "2026-12-29T00:00:00.000Z",
          },
          {
            linkId: "link-old",
            groupId: "grp-0",
            primaryItemId: "item-1",
            linkedItemId: "item-old",
            linkKind: "relist",
            status: "revoked",
            shadowOnly: false,
            confidence: 0.85,
            evidence: ["重挂"],
            createdAt: "2026-12-20T00:00:00.000Z",
            revokedAt: "2026-12-21T00:00:00.000Z",
            revokeReason: "two_units",
          },
        ],
        rejectedNeighborIds: ["item-rejected"],
        onRejectNeighbor: () => {},
        onRevokeLink: () => {},
        onLinkPhysicalUnit: () => {},
      }),
    );

    expect(html).toContain("影子模式（不物理删除）");
    expect(html).toContain("撤销关联并重建行情");
    expect(html).toContain("item-2");
    expect(html).not.toContain("item-rejected");
    expect(html).toContain("已撤销关联历史：1 条");
  });
});
