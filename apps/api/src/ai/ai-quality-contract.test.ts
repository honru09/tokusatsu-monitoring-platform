import { describe, expect, it } from "vitest";
import {
  extractNormalizedQuantities,
  extractSingleJsonObject,
  verifyBatchQualityContract,
} from "./ai-quality-contract.js";
import { applyManualLock, readItemVersioningState } from "./ai-result-versioning.js";

describe("K06 Quality Contracts, Evidence Grounding & Conflict Detection", () => {
  it("extracts strictly one JSON object and rejects empty, truncated, unclosed fence, multi-object, and duplicate-key payloads", () => {
    expect(extractSingleJsonObject("")).toMatchObject({ ok: false, code: "EMPTY_RESPONSE" });
    expect(extractSingleJsonObject('```json\n{"a": 1}\n```')).toEqual({
      ok: true,
      value: { a: 1 },
    });
    expect(
      extractSingleJsonObject('```json\n{"a": 1}\n```\n以上为分析结果'),
    ).toEqual({
      ok: true,
      value: { a: 1 },
    });
    expect(
      extractSingleJsonObject('```json\n{"a": 1}\n```\n{"b": 2}'),
    ).toMatchObject({
      ok: false,
      code: "MULTIPLE_JSON_OBJECTS",
    });
    expect(extractSingleJsonObject('```json\n{"a": 1')).toMatchObject({
      ok: false,
      code: "TRUNCATED_JSON",
    });
    expect(extractSingleJsonObject('{"a": 1, "b": "cut')).toMatchObject({
      ok: false,
      code: "TRUNCATED_JSON",
    });
    expect(extractSingleJsonObject('{"a": 1}\n{"b": 2}')).toMatchObject({
      ok: false,
      code: "MULTIPLE_JSON_OBJECTS",
    });
    expect(extractSingleJsonObject('{"a": 1, "a": 2}')).toMatchObject({
      ok: false,
      code: "DUPLICATE_JSON_KEY",
    });
  });

  it("rejects duplicate, unknown, or missing IDs and handles out-of-order IDs strictly by ID mapping", () => {
    const inputs = [
      { id: "id-1", titleRaw: "仮面ライダー クウガ １０個セット" },
      { id: "id-2", titleRaw: "ウルトラマン ティガ ソフビ 3体" },
    ];

    // Unknown ID rejected
    const unknownRes = verifyBatchQualityContract({
      inputs,
      outputs: [
        { id: "id-1", fields: { titleZh: "空我" } },
        { id: "id-999", fields: { titleZh: "陌生商品" } },
      ],
    });
    expect(unknownRes.ok).toBe(false);
    expect(unknownRes.batchIssues).toContain("unknown_id:id-999");
    expect(unknownRes.batchIssues).toContain("missing_id:id-2");

    // Duplicate ID rejected
    const dupRes = verifyBatchQualityContract({
      inputs,
      outputs: [
        { id: "id-1", fields: { titleZh: "空我" } },
        { id: "id-1", fields: { titleZh: "空我重复" } },
      ],
    });
    expect(dupRes.ok).toBe(false);
    expect(dupRes.batchIssues).toContain("duplicate_id:id-1");

    // Out-of-order IDs mapped strictly by verified ID (never positional!), flagged reordered
    const reorderedRes = verifyBatchQualityContract({
      inputs,
      outputs: [
        { id: "id-2", fields: { titleZh: "迪迦软胶 3体", quantityEst: 3 }, evidenceQuotes: { titleZh: "ティガ" } },
        { id: "id-1", fields: { titleZh: "空我 10个套装", quantityEst: 10 }, evidenceQuotes: { titleZh: "１０個" } },
      ],
    });
    expect(reorderedRes.ok).toBe(true);
    expect(reorderedRes.itemsById.get("id-1")?.reordered).toBe(true);
    expect(reorderedRes.itemsById.get("id-1")?.adoptablePatch).toEqual({
      titleZh: "空我 10个套装",
      quantityEst: 10,
    });
    expect(extractNormalizedQuantities("１０個セット ３体")).toEqual([10, 3]);
  });

  it("blocks cross-item evidence contamination, surfaces title/desc & text/image conflicts, and protects raw/locked/disabled fields", () => {
    const inputs = [
      {
        id: "item-a",
        titleRaw: "仮面ライダー CSM ファイズギア 未開封 美品",
        descriptionRaw: "注意：箱のみ・本体なし ジャンク扱い 3個セット",
      },
      {
        id: "item-b",
        titleRaw: "ウルトラマン ゼロ DX変身セット 希少品",
        descriptionRaw: "動作確認済み 完品",
      },
    ];

    const manualState = applyManualLock(readItemVersioningState(null), {
      actor: "long",
      fields: { titleZh: "【人工锁定】CSM 555 空箱" },
    });

    const result = verifyBatchQualityContract({
      inputs,
      outputs: [
        {
          id: "item-a",
          textCondition: "new_sealed",
          visionCondition: "junk",
          fields: {
            titleZh: "AI尝试覆盖人工标题",
            titleRaw: "AI尝试改写原始标题", // immutable!
            priceCurrent: 100, // immutable!
            conditionGrade: "new_sealed", // conflicts with desc + vision!
            quantityEst: 10, // conflicts with source 3個!
            categoryIp: "kamen_rider", // disabled by switch below!
            manufacturer: "bandai", // missing required evidence!
            normalizedTitle: "CSM 555 空箱",
          },
          evidenceQuotes: {
            // Cross-item contamination: quoting item-b's unique phrase!
            normalizedTitle: "ウルトラマン ゼロ DX変身セット",
          },
        },
        {
          id: "item-b",
          fields: {
            titleZh: "奥特曼赛罗 DX 变身套装",
            categoryIp: "ultraman",
          },
          evidenceQuotes: {
            titleZh: "ウルトラマン ゼロ",
            categoryIp: "ウルトラマン",
          },
        },
      ],
      manualStatesById: new Map([["item-a", manualState]]),
      requireEvidenceForFields: ["manufacturer"],
      env: { AI_ADOPT_FIELD_CATEGORY_IP: "false" },
    });

    expect(result.ok).toBe(false);
    const auditA = result.itemsById.get("item-a")!;
    expect(auditA.valid).toBe(false);
    expect(auditA.fieldStatuses.titleRaw).toBe("rejected_immutable");
    expect(auditA.fieldStatuses.priceCurrent).toBe("rejected_immutable");
    expect(auditA.fieldStatuses.titleZh).toBe("locked_by_manual");
    expect(auditA.fieldStatuses.conditionGrade).toBe("conflict");
    expect(auditA.fieldStatuses.quantityEst).toBe("conflict");
    expect(auditA.fieldStatuses.categoryIp).toBe("disabled_by_switch");
    expect(auditA.fieldStatuses.manufacturer).toBe("insufficient_evidence");
    expect(auditA.fieldStatuses.normalizedTitle).toBe("cross_item_contamination");
    expect(auditA.conflicts).toContain("title_description_conflict:condition_or_completeness");
    expect(auditA.conflicts).toContain("text_image_conflict:new_sealed_vs_junk");
    // On hard error (immutable / cross-item contamination), zero fields are adopted!
    expect(auditA.adoptablePatch).toEqual({});

    // Item B remains valid and respects independent per-field switch (categoryIp disabled, titleZh verified)
    const auditB = result.itemsById.get("item-b")!;
    expect(auditB.valid).toBe(true);
    expect(auditB.fieldStatuses.titleZh).toBe("verified");
    expect(auditB.fieldStatuses.categoryIp).toBe("disabled_by_switch");
    expect(auditB.adoptablePatch).toEqual({ titleZh: "奥特曼赛罗 DX 变身套装" });
  });
});
