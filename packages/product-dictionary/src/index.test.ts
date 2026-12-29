import { describe, expect, it } from "vitest";
import {
  lookupBilingualCatalog,
  normalizeCatalogText,
  resolveCatalogEntry,
} from "./index.js";

describe("product dictionary", () => {
  it("normalizes full-width and multilingual aliases", () => {
    expect(normalizeCatalogText("ＫＡＭＥＮ　ＲＩＤＥＲ・ＦＡＩＺ")).toBe(
      "kamen rider faiz",
    );
  });

  it("maps Faiz aliases to one canonical series", () => {
    for (const title of [
      "仮面ライダー555 DX",
      "ファイズ ソフビ",
      "Kamen Rider Faiz figure",
    ]) {
      expect(resolveCatalogEntry("series", title)?.value.key).toBe(
        "KAMEN_RIDER_FAIZ",
      );
    }
  });

  it("does not invent a result when no alias is visible", () => {
    expect(resolveCatalogEntry("series", "特撮 おもちゃ まとめ")).toBeNull();
  });

  it("does not confuse Kamen Rider Zeronos with Ultraman Zero", () => {
    expect(resolveCatalogEntry("series", "仮面ライダー ゼロノス")).toBeNull();
    expect(resolveCatalogEntry("series", "仮面ライダー ゼロワン")).toEqual(
      expect.objectContaining({
        value: expect.objectContaining({ key: "KAMEN_RIDER_ZERO_ONE" }),
      }),
    );
    expect(
      resolveCatalogEntry("series", "ウルトラマンゼロ ソフビ")?.value.key,
    ).toBe("ULTRAMAN_ZERO");
  });

  it("resolves every physical-toy franchise used by the catalogue", () => {
    expect(
      resolveCatalogEntry("franchise", "スーパー戦隊 ロボ玩具")?.value.key,
    ).toBe("SUPER_SENTAI");
    expect(resolveCatalogEntry("franchise", "ゴジラ ソフビ")?.value.key).toBe(
      "GODZILLA",
    );
  });

  it("supports bidirectional JA/ZH/EN alias lookup for series and edition lines (K09)", () => {
    expect(lookupBilingualCatalog("假面骑士空我")[0]?.entry.key).toBe(
      "KAMEN_RIDER_KUUGA",
    );
    expect(lookupBilingualCatalog("真骨雕", "edition_line")[0]?.entry.key).toBe(
      "shf_shinkocchou",
    );
    expect(lookupBilingualCatalog("真骨彫製法", "edition_line")[0]?.entry.key).toBe(
      "shf_shinkocchou",
    );
    expect(lookupBilingualCatalog("CSM", "edition_line")[0]?.entry.key).toBe(
      "csm",
    );
    expect(lookupBilingualCatalog("再版", "edition_line")[0]?.entry.key).toBe(
      "reissue_edition",
    );
    expect(lookupBilingualCatalog("初版", "edition_line")[0]?.entry.key).toBe(
      "first_edition",
    );
    expect(lookupBilingualCatalog("魂限", "edition_line")[0]?.entry.key).toBe(
      "tamashii_web",
    );
  });
});
