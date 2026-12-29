import { afterEach, describe, expect, it, vi } from "vitest";

const dbMock = vi.hoisted(() => ({
  findMany: vi.fn(),
  count: vi.fn(),
}));

vi.mock("@tokusatsu/db", () => ({
  prisma: {
    item: {
      findMany: dbMock.findMany,
      count: dbMock.count,
    },
  },
}));

import {
  processTitleTranslation,
  processTitleTranslationBatch,
} from "./title-translation.processor.js";
import { resetAutomaticAiGuardForTests } from "./background-ai-guard.js";

afterEach(() => {
  resetAutomaticAiGuardForTests();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("automatic title translation", () => {
  it("does not inspect the backlog or fetch when background automation is disabled", async () => {
    vi.stubEnv("BACKGROUND_AI_FREE_AUTOMATION_ENABLED", "false");
    vi.stubEnv("BACKGROUND_AI_PAID_AUTOMATION_ENABLED", "false");
    dbMock.findMany.mockResolvedValue([
      { id: "item-disabled", titleRaw: "仮面ライダー" },
    ]);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(processTitleTranslation()).resolves.toEqual({
      skipped: "background_automation_not_authorized",
    });
    expect(dbMock.findMany).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forces authorized historical title translation through the free-only route with 60-item default batches", async () => {
    vi.stubEnv("BACKGROUND_AI_FREE_AUTOMATION_ENABLED", "true");
    vi.stubEnv("BACKGROUND_AI_PAID_AUTOMATION_ENABLED", "false");
    vi.stubEnv("API_INTERNAL_URL", "http://api:3001");
    dbMock.findMany.mockResolvedValue([
      { id: "item-free", titleRaw: "仮面ライダー まとめ売り" },
    ]);
    dbMock.count.mockResolvedValue(0);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ translations: ["假面骑士整批出售"] }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(processTitleTranslation()).resolves.toEqual({
      translated: 1,
      remaining: 0,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://api:3001/analysis/translate?costPolicy=free_only",
      expect.objectContaining({ method: "POST" }),
    );
    expect(dbMock.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ deletedAt: null }),
        take: 60,
      }),
    );
    expect(dbMock.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ deletedAt: null }),
      }),
    );
  });

  it("K08: dispatches fresh micro-batches (never waiting for 30), packs backlog in 30s, and isolates ultra-long Japanese titles", async () => {
    vi.stubEnv("BACKGROUND_AI_FREE_AUTOMATION_ENABLED", "true");
    const now = Date.parse("2026-12-29T12:00:00.000Z");
    const freshTime = new Date(now - 60_000);
    const oldTime = new Date(now - 6 * 60 * 60_000);

    const dispatched: Array<{ count: number; priority: string | null }> = [];
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as { texts: string[] };
      dispatched.push({
        count: body.texts.length,
        priority: headers.get("x-ai-priority"),
      });
      return Response.json({
        translations: body.texts.map(
          (t, i) =>
            `${t.includes("DX") ? "DX " : ""}假面骑士译文${i}${t.includes("箱のみ") ? " 仅外盒" : ""}`,
        ),
      });
    });

    const items = [
      // 4 fresh normal items -> micro-batches of 3 and 1 (never waiting for 30)
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `fresh-${i + 1}`,
        titleRaw: `仮面ライダー DX ベルト ${i + 1}`,
        detectedAt: freshTime,
      })),
      // 1 ultra-long Japanese title -> isolated size 1
      {
        id: "ultra-1",
        titleRaw: `仮面ライダー ${"変身ベルト限定セット".repeat(40)}`,
        detectedAt: oldTime,
      },
      // 32 stock items -> 30 + 2
      ...Array.from({ length: 32 }, (_, i) => ({
        id: `stock-${i + 1}`,
        titleRaw: `ウルトラマン ソフビ ${i + 1}`,
        detectedAt: oldTime,
      })),
    ];

    const result = await processTitleTranslationBatch({
      items,
      countPending: async () => 0,
      apiBaseUrl: "http://api:3001",
      fetcher,
      nowMs: now,
      includeTelemetry: true,
    });

    expect(result.translated).toBe(37);
    expect(result.failed).toBe(0);
    // Fresh micro-batches execute FIRST with high priority (3, 1), then stock (30, 2) + isolated ultra-long (1)
    expect(dispatched[0]).toEqual({ count: 3, priority: "high" });
    expect(dispatched[1]).toEqual({ count: 1, priority: "high" });
    expect(result.batchSizes).toContain(30);
    expect(result.batchSizes).toContain(1);
    expect(result.telemetry?.every((g) => g.passRate === 1)).toBe(true);
  });

  it("K08: retries ONLY the bad item when trailing negation is dropped and reuses shared cache", async () => {
    vi.stubEnv("BACKGROUND_AI_FREE_AUTOMATION_ENABLED", "true");
    const now = Date.parse("2026-12-29T12:00:00.000Z");
    const sharedCache = new Map<string, string>([
      ["ウルトラマン ティガ ソフビ", "迪迦奥特曼软胶"],
    ]);

    const calls: string[][] = [];
    let attempt = 0;
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      attempt += 1;
      const body = JSON.parse(String(init?.body)) as { texts: string[] };
      calls.push(body.texts);
      if (attempt === 1) {
        // First item drops trailing "箱のみ" -> fails negation preservation!
        // Second item keeps "箱のみ" -> passes!
        return Response.json({
          translations: [
            "CSM 555驱动器", // BAD: dropped 箱のみ!
            "CSM W驱动器 仅外盒", // GOOD!
          ],
        });
      }
      // Retry receives ONLY the bad item and fixes it
      return Response.json({
        translations: ["CSM 555驱动器 仅外盒"],
      });
    });

    const result = await processTitleTranslationBatch({
      items: [
        {
          id: "cached-1",
          titleRaw: "ウルトラマン ティガ ソフビ",
          detectedAt: new Date(now - 5 * 60 * 60_000),
        },
        {
          id: "neg-bad",
          titleRaw: "CSM ファイズドライバー 箱のみ",
          detectedAt: new Date(now - 5 * 60 * 60_000),
        },
        {
          id: "neg-good",
          titleRaw: "CSM ダブルドライバー 箱のみ",
          detectedAt: new Date(now - 5 * 60 * 60_000),
        },
      ],
      countPending: async () => 0,
      apiBaseUrl: "http://api:3001",
      fetcher,
      nowMs: now,
      sharedTextCache: sharedCache,
      includeTelemetry: true,
    });

    expect(result.translated).toBe(3);
    expect(result.cachedHits).toBe(1);
    expect(result.retriedBadItems).toBe(1);
    expect(calls).toEqual([
      ["CSM ファイズドライバー 箱のみ", "CSM ダブルドライバー 箱のみ"],
      ["CSM ファイズドライバー 箱のみ"],
    ]);
  });

  it("K08: pauses backlog on 90/300-item surges and foreground preemption", async () => {
    vi.stubEnv("BACKGROUND_AI_FREE_AUTOMATION_ENABLED", "true");
    const now = Date.parse("2026-12-29T12:00:00.000Z");
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { texts: string[] };
      return Response.json({
        translations: body.texts.map((_, i) => `假面骑士译文 ${i}`),
      });
    });

    // Foreground preemption defers backlog immediately
    const preempted = await processTitleTranslationBatch({
      items: [
        {
          id: "rt-1",
          titleRaw: "仮面ライダー クウガ",
          priorityHint: "realtime",
        },
        {
          id: "bg-1",
          titleRaw: "ウルトラマン 中古",
          detectedAt: new Date(now - 6 * 60 * 60_000),
        },
      ],
      countPending: async () => 1,
      apiBaseUrl: "http://api:3001",
      fetcher,
      nowMs: now,
      foregroundActive: true,
      includeTelemetry: true,
    });
    expect(preempted.translated).toBe(1);
    expect(preempted.deferredBacklogCount).toBe(1);
    expect(preempted.surgePolicy?.foregroundPreempted).toBe(true);

    // 90-item wave packs safe short fresh titles in 30s (3 batches) and defers backlog
    const wave90Items = [
      ...Array.from({ length: 90 }, (_, i) => ({
        id: `wave-${i}`,
        titleRaw: `仮面ライダー ソフビ ${i}`,
        detectedAt: new Date(now - 60_000),
      })),
      {
        id: "old-stock-1",
        titleRaw: "ゴジラ 中古",
        detectedAt: new Date(now - 6 * 60 * 60_000),
      },
    ];
    const waveResult = await processTitleTranslationBatch({
      items: wave90Items,
      countPending: async () => 1,
      apiBaseUrl: "http://api:3001",
      fetcher,
      nowMs: now,
      includeTelemetry: true,
    });
    expect(waveResult.surgePolicy?.state).toBe("elevated_wave");
    expect(waveResult.deferredBacklogCount).toBe(1);
    expect(waveResult.batchSizes).toEqual([30, 30, 30]);
    expect(waveResult.translated).toBe(90);
  });
});
