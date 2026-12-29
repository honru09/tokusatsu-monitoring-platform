import { describe, expect, it } from "vitest";
import {
  checkAccessoryVersionCompatibility,
  extractAccessoryCandidates,
  guardMissingPartRecommendation,
  reviewAccessoryCandidate,
} from "./accessory-evidence.js";

describe("K17 accessory evidence & version compatibility guards", () => {
  it("extracts candidate-only usually_included and commonly_missing relations without claiming official standard specs", () => {
    const candidates = extractAccessoryCandidates([
      {
        listingId: "l1",
        physicalUnitGroupId: "u1",
        productKey: "kr_faiz_driver",
        editionLine: "csm",
        titleRaw: "CSM ファイズギア ファイズフォン 説明書 ベルト帯",
        mentionedIncludedParts: ["ファイズフォン", "ベルト帯", "説明書"],
        mentionedMissingParts: [],
      },
      {
        listingId: "l1-relist",
        physicalUnitGroupId: "u1", // duplicate physical unit -> must not double count
        productKey: "kr_faiz_driver",
        editionLine: "csm",
        titleRaw: "CSM ファイズギア ファイズフォン 説明書 ベルト帯",
        mentionedIncludedParts: ["ファイズフォン", "ベルト帯", "説明書"],
        mentionedMissingParts: [],
      },
      {
        listingId: "l2",
        physicalUnitGroupId: "u2",
        productKey: "kr_faiz_driver",
        editionLine: "csm",
        titleRaw: "CSM ファイズギア ファイズフォン ベルト帯 説明書欠品",
        mentionedIncludedParts: ["ファイズフォン", "ベルト帯"],
        mentionedMissingParts: ["説明書"],
      },
      {
        listingId: "l3",
        physicalUnitGroupId: "u3",
        productKey: "kr_faiz_driver",
        editionLine: "csm",
        titleRaw: "CSM ファイズギア ファイズフォン サイドバックル欠品",
        mentionedIncludedParts: ["ファイズフォン"],
        mentionedMissingParts: ["説明書", "サイドバックル"],
      },
    ]);

    const phone = candidates.find(
      (c) =>
        c.partCanonicalName === "ファイズフォン" &&
        c.relationKind === "usually_included_candidate",
    );
    expect(phone).toBeDefined();
    expect(phone?.totalIndependentListings).toBe(3); // deduplicated relist!
    expect(phone?.candidateOnly).toBe(true);
    expect(phone?.verificationStatus).toBe("candidate");

    const manualMissing = candidates.find(
      (c) =>
        c.partCanonicalName === "説明書" &&
        c.relationKind === "commonly_missing_candidate",
    );
    expect(manualMissing).toBeDefined();
    expect(manualMissing?.missingMentionCount).toBe(2);

    const approved = reviewAccessoryCandidate(phone!, {
      status: "approved",
      accountId: "wang",
      reason: "人工核对官网配置确认",
    });
    expect(approved.verificationStatus).toBe("approved");
    expect(approved.reviewedBy).toBe("wang");
  });

  it("blocks incompatible versions (DX vs CSM, normal SHF vs Shinkocchou) and missing-part misrecommendations", () => {
    // Version incompatibility: DX vs CSM
    const dxVsCsm = checkAccessoryVersionCompatibility({
      sourceProductKey: "kr_faiz_driver",
      sourceEditionLine: "dx",
      targetProductKey: "kr_faiz_driver",
      targetEditionLine: "csm",
      partName: "ミッションメモリ",
    });
    expect(dxVsCsm.compatible).toBe(false);
    expect(dxVsCsm.reason).toBe("edition_incompatible");

    // Version incompatibility: SHF standard vs Shinkocchou
    const shfVsShinkocchou = checkAccessoryVersionCompatibility({
      sourceProductKey: "kr_kuuga_mighty",
      sourceEditionLine: "shf_standard",
      targetProductKey: "kr_kuuga_mighty",
      targetEditionLine: "shf_shinkocchou",
      partName: "交換用手首",
    });
    expect(shfVsShinkocchou.compatible).toBe(false);
    expect(shfVsShinkocchou.reason).toBe("edition_incompatible");

    // Missing-part misrecommendation guard
    const candidates = extractAccessoryCandidates([
      {
        listingId: "c1",
        productKey: "kr_faiz_driver",
        editionLine: "csm",
        titleRaw: "CSM ファイズギア",
        mentionedIncludedParts: ["ファイズフォン", "ベルト帯"],
        mentionedMissingParts: [],
      },
      {
        listingId: "c2",
        productKey: "kr_faiz_driver",
        editionLine: "csm",
        titleRaw: "CSM ファイズギア",
        mentionedIncludedParts: ["ファイズフォン", "ベルト帯"],
        mentionedMissingParts: [],
      },
      {
        listingId: "c3",
        productKey: "kr_faiz_driver",
        editionLine: "csm",
        titleRaw: "CSM ファイズギア",
        mentionedIncludedParts: ["ファイズフォン", "ベルト帯"],
        mentionedMissingParts: [],
      },
    ]);

    // 1. Listing missing a part + DX donor proposed for CSM target -> both blocked!
    const guarded = guardMissingPartRecommendation({
      listing: {
        listingId: "incomplete-1",
        productKey: "kr_faiz_driver",
        editionLine: "csm",
        titleRaw: "CSM ファイズギア ファイズフォン欠品",
        hasMainBody: true,
        mentionedIncludedParts: ["ベルト帯"],
        mentionedMissingParts: ["ファイズフォン"],
      },
      knownCandidates: candidates,
      proposedComplementaryPart: {
        partName: "ファイズフォン",
        donorProductKey: "kr_faiz_driver",
        donorEditionLine: "dx",
        humanApprovedRelation: true,
      },
    });
    expect(guarded.allowRecommendAsComplete).toBe(false);
    expect(guarded.allowRecommendComplementaryPart).toBe(false);
    expect(guarded.blockReasons).toContain("complementary_edition_incompatible");

    // 2. Listing where seller didn't mention a part -> unmentionedDoesNotProveMissing=true
    const silentSeller = guardMissingPartRecommendation({
      listing: {
        listingId: "silent-1",
        productKey: "kr_faiz_driver",
        editionLine: "csm",
        titleRaw: "CSM ファイズギア 美品",
        hasMainBody: true,
        mentionedIncludedParts: [],
        mentionedMissingParts: [],
      },
      knownCandidates: candidates,
    });
    expect(silentSeller.unmentionedPartsCount).toBe(2);
    expect(silentSeller.unmentionedDoesNotProveMissing).toBe(true);
    expect(silentSeller.allowRecommendAsComplete).toBe(true);
  });
});
