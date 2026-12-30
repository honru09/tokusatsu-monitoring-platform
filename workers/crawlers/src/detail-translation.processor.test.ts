import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchTranslationWithRetry,
  DetailTranslationUnavailableError,
  processDetailTranslationBatch,
} from "./detail-translation.processor.js";
import { resetAutomaticAiGuardForTests } from "./background-ai-guard.js";

afterEach(() => {
  resetAutomaticAiGuardForTests();
  vi.unstubAllEnvs();
});

describe("historical item detail translation", () => {
  it("does not inspect the backlog or fetch when background automation is disabled", async () => {
    vi.stubEnv("BACKGROUND_AI_FREE_AUTOMATION_ENABLED", "false");
    vi.stubEnv("BACKGROUND_AI_PAID_AUTOMATION_ENABLED", "false");
    const findPending = vi.fn(async () => [{ id: "must-not-run" }]);
    const countPending = vi.fn(async () => 1);
    const fetcher = vi.fn(async () => Response.json({ translation: {} }));

    await expect(
      processDetailTranslationBatch({
        findPending,
        countPending,
        fetcher,
        apiBaseUrl: "http://api:3001",
      }),
    ).resolves.toEqual({ skipped: "background_automation_not_authorized" });

    expect(findPending).not.toHaveBeenCalled();
    expect(countPending).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("submits every pending historical item in the batch and reports the remaining backlog", async () => {
    const fetcher = vi.fn(
      async (_url: string) =>
        new Response(JSON.stringify({ translation: { id: "translated" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const result = await processDetailTranslationBatch({
      findPending: async (limit) => {
        expect(limit).toBe(4);
        return [{ id: "item-old-1" }, { id: "item-old-2" }];
      },
      countPending: async () => 91,
      fetcher,
      apiBaseUrl: "http://api:3001",
      batchSize: 4,
      wait: async () => undefined,
    });

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      "http://api:3001/analysis/item/item-old-1?costPolicy=free_only",
      "http://api:3001/analysis/item/item-old-2?costPolicy=free_only",
    ]);
    expect(result).toEqual({ translated: 2, failed: 0, remaining: 91 });
  });

  it("defaults to 8 items per detail translation batch", async () => {
    const findPending = vi.fn(async (limit: number) => {
      expect(limit).toBe(8);
      return [];
    });
    const result = await processDetailTranslationBatch({
      findPending,
      countPending: async () => 0,
      fetcher: vi.fn(),
      apiBaseUrl: "http://api:3001",
      wait: async () => undefined,
    });

    expect(findPending).toHaveBeenCalledWith(8);
    expect(result).toEqual({ translated: 0, failed: 0, remaining: 0 });
  });

  it("skips items that stopped being eligible after the backlog query", async () => {
    const fetcher = vi.fn(
      async (_url: string) =>
        new Response(JSON.stringify({ translation: { id: "translated" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const result = await processDetailTranslationBatch({
      findPending: async () => [{ id: "item-live" }, { id: "item-sold" }],
      countPending: async () => 1,
      revalidateItem: async (item) => item.id === "item-live",
      fetcher,
      apiBaseUrl: "http://api:3001",
      batchSize: 2,
      wait: async () => undefined,
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      "http://api:3001/analysis/item/item-live?costPolicy=free_only",
    ]);
    expect(result).toEqual({
      translated: 1,
      failed: 0,
      remaining: 1,
      skippedItems: 1,
    });
  });

  it("does not multiply a provider-side 503 already handled by the Gateway", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response("busy", { status: 503 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ translation: { id: "item-1" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    const waits: number[] = [];

    const response = fetchTranslationWithRetry(
      "http://api:3001/analysis/item/item-1",
      fetcher,
      async (milliseconds) => {
        waits.push(milliseconds);
      },
    );

    await expect(response).rejects.toBeInstanceOf(
      DetailTranslationUnavailableError,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(waits).toEqual([]);
  });

  it("stops the rest of a batch after the first shared-capacity failure", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response('{"code":"AI_GATEWAY_CAPACITY_COOLDOWN"}', {
          status: 503,
          headers: { "content-type": "application/json" },
        }),
    );

    const result = await processDetailTranslationBatch({
      findPending: async () => [
        { id: "item-capacity-1" },
        { id: "item-capacity-2" },
        { id: "item-capacity-3" },
      ],
      countPending: async () => 3,
      fetcher,
      apiBaseUrl: "http://api:3001",
      batchSize: 3,
      wait: async () => undefined,
    });

    // With default BACKGROUND_AI_MAX_CONCURRENCY=2, at most 2 concurrent calls may
    // enter flight before the shared cooldown halts the remaining item(s).
    expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(fetcher.mock.calls.length).toBeLessThanOrEqual(2);
    expect(result).toMatchObject({ translated: 0, failed: 3, remaining: 3 });
  });

  it("does not retry a Gateway outage already handled by backend fallback", async () => {
    const fetcher = vi.fn(
      async (_url: string) =>
        new Response(
          JSON.stringify({
            message: "当前免费 AI 路由均不可用，任务已保留等待后续重试",
            code: "AI_GATEWAY_UNAVAILABLE",
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        ),
    );
    const waits: number[] = [];

    await expect(
      fetchTranslationWithRetry(
        "http://api:3001/analysis/item/item-1",
        fetcher,
        async (milliseconds) => {
          waits.push(milliseconds);
        },
      ),
    ).rejects.toBeInstanceOf(DetailTranslationUnavailableError);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(waits).toEqual([]);
  });

  it("pauses immediately when the free provider pool is cooling down", async () => {
    const fetcher = vi.fn(
      async (_url: string) =>
        new Response(
          JSON.stringify({
            message: "免费额度或请求频率正在恢复",
            code: "AI_GATEWAY_CAPACITY_COOLDOWN",
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        ),
    );
    const waits: number[] = [];

    await expect(
      fetchTranslationWithRetry(
        "http://api:3001/analysis/item/item-1",
        fetcher,
        async (milliseconds) => {
          waits.push(milliseconds);
        },
      ),
    ).rejects.toMatchObject({
      name: "DetailTranslationUnavailableError",
      code: "AI_GATEWAY_UNAVAILABLE",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(waits).toEqual([]);
  });

  it("K08: packs fresh micro-batches ahead of backlog, isolates ultra-long Japanese, and reports per-group telemetry", async () => {
    vi.stubEnv("BACKGROUND_AI_FREE_AUTOMATION_ENABLED", "true");
    const now = Date.parse("2026-12-29T12:00:00.000Z");
    const callOrder: Array<{ url: string; priority: string | null }> = [];
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      callOrder.push({ url, priority: headers.get("x-ai-priority") });
      return new Response(JSON.stringify({ translation: { id: url }, cached: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const ultraLongDesc = `仮面ライダーDX説明文\n${"通常説明テキスト。".repeat(600)}\n※本体なし・箱のみ`;
    const result = await processDetailTranslationBatch({
      findPending: async () => [
        {
          id: "stock-1",
          titleRaw: "ウルトラマン ソフビ",
          descriptionRaw: "中古美品",
          detectedAt: new Date(now - 5 * 60 * 60_000),
        },
        {
          id: "fresh-urgent-1",
          titleRaw: "CSM ファイズドライバー 箱のみ",
          descriptionRaw: "外箱のみ",
          detectedAt: new Date(now - 60_000),
        },
        {
          id: "ultra-1",
          titleRaw: "仮面ライダー DX ベルト",
          descriptionRaw: ultraLongDesc,
          detectedAt: new Date(now - 5 * 60 * 60_000),
        },
      ],
      countPending: async () => 0,
      fetcher,
      apiBaseUrl: "http://api:3001",
      batchSize: 8,
      nowMs: now,
      includeTelemetry: true,
      wait: async () => undefined,
    });

    expect(result).toMatchObject({
      translated: 3,
      failed: 0,
      remaining: 0,
    });
    // Fresh high-risk item runs FIRST with realtime priority
    expect(callOrder[0]?.url).toContain("/analysis/item/fresh-urgent-1");
    expect(callOrder[0]?.priority).toBe("realtime");
    // Telemetry has per-group passRate = 1
    expect("telemetry" in result && result.telemetry?.length).toBeGreaterThanOrEqual(2);
    if ("telemetry" in result && result.telemetry) {
      expect(result.telemetry.every((g) => g.passRate === 1)).toBe(true);
    }
  });

  it("K08: pauses backlog under foreground preemption and 90/300-item surges while disclosing delay", async () => {
    vi.stubEnv("BACKGROUND_AI_FREE_AUTOMATION_ENABLED", "true");
    const now = Date.parse("2026-12-29T12:00:00.000Z");
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ translation: { id: "ok" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const preempted = await processDetailTranslationBatch({
      findPending: async () => [
        {
          id: "rt-1",
          titleRaw: "CSM ダブルドライバー",
          priorityHint: "realtime",
        },
        {
          id: "bg-1",
          titleRaw: "ソフビ 中古",
          detectedAt: new Date(now - 6 * 60 * 60_000),
        },
      ],
      countPending: async () => 1,
      fetcher,
      apiBaseUrl: "http://api:3001",
      nowMs: now,
      foregroundActive: true,
      includeTelemetry: true,
      wait: async () => undefined,
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(preempted).toMatchObject({
      translated: 1,
      deferredBacklogCount: 1,
    });
    if ("surgePolicy" in preempted) {
      expect(preempted.surgePolicy?.foregroundPreempted).toBe(true);
    }

    // 300-item spike pauses backlog and surfaces explicit delay notice
    const spike = await processDetailTranslationBatch({
      findPending: async () => [
        {
          id: "fresh-1",
          titleRaw: "DX ゼロワン",
          detectedAt: new Date(now - 30_000),
        },
        {
          id: "bg-2",
          titleRaw: "ウルトラマン 中古",
          detectedAt: new Date(now - 6 * 60 * 60_000),
        },
      ],
      countPending: async () => 299,
      fetcher,
      apiBaseUrl: "http://api:3001",
      nowMs: now,
      freshPendingCountOverride: 300,
      includeTelemetry: true,
      wait: async () => undefined,
    });

    expect(spike).toMatchObject({
      translated: 1,
      deferredBacklogCount: 1,
    });
    if ("surgePolicy" in spike) {
      expect(spike.surgePolicy?.state).toBe("spike_surge");
      expect(spike.surgePolicy?.publicDelayNoticeZh).toContain("已暂停存量回填");
    }
  });

  it("K08: on partial detail failure, retains verified siblings and retries ONLY the bad item", async () => {
    vi.stubEnv("BACKGROUND_AI_FREE_AUTOMATION_ENABLED", "true");
    let badItemAttempts = 0;
    const calls: string[] = [];
    const fetcher = vi.fn(async (url: string) => {
      calls.push(url);
      if (url.includes("item-bad")) {
        badItemAttempts += 1;
        if (badItemAttempts === 1) {
          // Non-outage malformed payload for only this item
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
      }
      return new Response(JSON.stringify({ translation: { id: url } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const result = await processDetailTranslationBatch({
      findPending: async () => [
        { id: "item-good-1", titleRaw: "仮面ライダー クウガ" },
        { id: "item-bad", titleRaw: "仮面ライダー アギト" },
        { id: "item-good-2", titleRaw: "仮面ライダー 龍騎" },
      ],
      countPending: async () => 0,
      fetcher,
      apiBaseUrl: "http://api:3001",
      batchSize: 8,
      maxBadItemRetries: 1,
      includeTelemetry: true,
      wait: async () => undefined,
    });

    expect(result).toMatchObject({
      translated: 3,
      failed: 0,
      retriedBadItems: 1,
    });
    // Good items called once each, ONLY item-bad called twice
    expect(calls.filter((u) => u.includes("item-good-1"))).toHaveLength(1);
    expect(calls.filter((u) => u.includes("item-good-2"))).toHaveLength(1);
    expect(calls.filter((u) => u.includes("item-bad"))).toHaveLength(2);
  });
});
