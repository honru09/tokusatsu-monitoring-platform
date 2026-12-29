"use client";

import React from "react";

export type EntityLayeringLinkView = {
  linkId: string;
  groupId: string;
  primaryItemId: string;
  linkedItemId: string;
  linkKind: "relist" | "cross_platform_same_unit";
  status: "active" | "revoked";
  shadowOnly: boolean;
  confidence: number;
  evidence: string[];
  createdAt: string;
  revokedAt?: string | null;
  revokeReason?: string | null;
};

export type EntityLayeringNeighborView = {
  id: string;
  titleRaw: string;
  sourceName: string;
  priceCurrent: number;
  conditionGrade: string;
  status: string;
  relation: "same_product_edition" | "same_physical_unit_link" | "set_contains_component";
};

export type EntityLayeringReviewPanelProps = {
  itemId: string;
  shadowMode: boolean;
  sameProductNeighbors: EntityLayeringNeighborView[];
  physicalUnitLinks: EntityLayeringLinkView[];
  rejectedNeighborIds: string[];
  onRejectNeighbor?: (targetId: string, targetKind: "product" | "item") => void;
  onRevokeLink?: (linkId: string, linkedItemId: string) => void;
  onLinkPhysicalUnit?: (linkedItemId: string) => void;
};

export function EntityLayeringReviewPanel({
  itemId,
  shadowMode,
  sameProductNeighbors,
  physicalUnitLinks,
  rejectedNeighborIds,
  onRejectNeighbor,
  onRevokeLink,
  onLinkPhysicalUnit,
}: EntityLayeringReviewPanelProps) {
  const rejectedSet = new Set(rejectedNeighborIds);
  const visibleNeighbors = sameProductNeighbors.filter(
    (neighbor) => neighbor.id !== itemId && !rejectedSet.has(neighbor.id),
  );
  const activeLinks = physicalUnitLinks.filter((link) => link.status === "active");
  const revokedLinks = physicalUnitLinks.filter((link) => link.status === "revoked");

  return (
    <section
      aria-label="同款与同一实物分层复核"
      data-testid="entity-layering-review-panel"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "12px",
        padding: "12px",
        borderRadius: "10px",
        border: "1px solid rgba(0, 0, 0, 0.1)",
      }}
    >
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <strong>同款与同一实物分层</strong>
        <span data-testid="entity-layering-mode">
          {shadowMode ? "影子模式（不物理删除）" : "生效模式（可撤销关联）"}
        </span>
      </header>

      <div>
        <div style={{ fontWeight: 600, marginBottom: "6px" }}>
          同一实物关联（计价去重，共 {activeLinks.length} 条生效）
        </div>
        {activeLinks.length === 0 ? (
          <p style={{ margin: 0, opacity: 0.7 }}>当前为独立实物，无跨平台/重挂合并。</p>
        ) : (
          <ul style={{ margin: 0, paddingLeft: "16px", display: "grid", gap: "6px" }}>
            {activeLinks.map((link) => {
              const peerId =
                link.primaryItemId === itemId ? link.linkedItemId : link.primaryItemId;
              return (
                <li key={link.linkId} data-testid={`physical-link-${link.linkId}`}>
                  <span>
                    {link.linkKind === "relist" ? "重挂" : "跨平台同物"} · 关联 {peerId}
                    {link.shadowOnly ? "（影子）" : ""}
                  </span>
                  {onRevokeLink && (
                    <button
                      type="button"
                      onClick={() => onRevokeLink(link.linkId, peerId)}
                      style={{ marginLeft: "8px" }}
                    >
                      撤销关联并重建行情
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div>
        <div style={{ fontWeight: 600, marginBottom: "6px" }}>
          同款近邻候选（允许同款多件，可拒选）
        </div>
        {visibleNeighbors.length === 0 ? (
          <p style={{ margin: 0, opacity: 0.7 }}>暂无待复核近邻。</p>
        ) : (
          <ul style={{ margin: 0, paddingLeft: "16px", display: "grid", gap: "6px" }}>
            {visibleNeighbors.map((neighbor) => (
              <li key={neighbor.id} data-testid={`neighbor-${neighbor.id}`}>
                <span>
                  [{neighbor.sourceName}] {neighbor.titleRaw} · ¥
                  {neighbor.priceCurrent.toLocaleString("ja-JP")} ({neighbor.conditionGrade})
                </span>
                {onRejectNeighbor && (
                  <button
                    type="button"
                    onClick={() => onRejectNeighbor(neighbor.id, "item")}
                    style={{ marginLeft: "8px" }}
                  >
                    拒选近邻
                  </button>
                )}
                {onLinkPhysicalUnit && neighbor.relation !== "set_contains_component" && (
                  <button
                    type="button"
                    onClick={() => onLinkPhysicalUnit(neighbor.id)}
                    style={{ marginLeft: "6px" }}
                  >
                    关联同一实物
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      {revokedLinks.length > 0 && (
        <div data-testid="revoked-links-history" style={{ fontSize: "12px", opacity: 0.75 }}>
          已撤销关联历史：{revokedLinks.length} 条（原始记录均已保留）
        </div>
      )}
    </section>
  );
}
