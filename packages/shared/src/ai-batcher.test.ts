import { describe, expect, it } from "vitest";
import {
  BatchTelemetryRecorder,
  classifyDeadlineBucket,
  classifyLengthTier,
  detectRiskTier,
  detectTextLanguage,
  evaluateSurgeAndPreemption,
  planUnifiedBatches,
  pruneDetailTextForBatch,
  unifiedBatcherConfigFromEnv,
  verifyProtectedTokensPreserved,
} from "./ai-batcher.js";

describe("K08 unified batcher", () => {
  it("groups homogeneous batches by deadline, language, length tier, and risk tier; realtime never waits for 30", () => {
    const now = Date.parse("2026-12-29T12:00:00.000Z");
    const freshTime = new Date(now - 2 * 60_000); // 2 min ago -> fresh_micro
    const urgentEnd = new Date(now + 10 * 60_000); // ends in 10 min -> immediate
    const oldTime = new Date(now - 3 * 60 * 60_000); // 3 hours ago -> backlog

    const items = [
      // Urgent auction ending soon -> immediate (size 1)
      {
        id: "urgent-1",
        text: "CSM ファイズドライバー",
        payload: { id: "urgent-1" },
        detectedAt: oldTime,
        auctionEndAt: urgentEnd,
      },
      // 4 fresh Japanese normal titles -> fresh_micro (batches of 3 and 1, NOT waiting for 30)
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `fresh-ja-${i + 1}`,
        text: `仮面ライダー DX ベルト ${i + 1}`,
        payload: { id: `fresh-ja-${i + 1}` },
        detectedAt: freshTime,
      })),
      // 1 fresh high-risk title with trailing negation -> immediate (size 1)
      {
        id: "fresh-risk-1",
        text: "CSM ダブルドライバー 箱のみ",
        payload: { id: "fresh-risk-1" },
        detectedAt: freshTime,
      },
      // 35 backlog Japanese normal titles -> packed as 30 + 5
      ...Array.from({ length: 35 }, (_, i) => ({
        id: `stock-ja-${i + 1}`,
        text: `ウルトラマン ソフビ ${i + 1}`,
        payload: { id: `stock-ja-${i + 1}` },
        detectedAt: oldTime,
      })),
      // 2 backlog English titles -> separate language bucket
      {
        id: "stock-en-1",
        text: "Kamen Rider Kuuga Figure",
        payload: { id: "stock-en-1" },
        detectedAt: oldTime,
      },
      {
        id: "stock-en-2",
        text: "Ultraman Tiga Sofubi",
        payload: { id: "stock-en-2" },
        detectedAt: oldTime,
      },
    ];

    const plan = planUnifiedBatches(items, {
      task: "title",
      nowMs: now,
    });

    // Immediate batches come first
    expect(plan.batches[0]?.deadlineBucket).toBe("immediate");
    expect(plan.batches[0]?.items).toHaveLength(1);

    // Fresh micro batches cap at 3 (never waiting for 30)
    const freshBatches = plan.batches.filter(
      (b) => b.deadlineBucket === "fresh_micro",
    );
    expect(freshBatches.map((b) => b.items.length)).toEqual([3, 1]);

    // Backlog JA titles pack into 30 + 5
    const stockJaBatches = plan.batches.filter(
      (b) => b.deadlineBucket === "backlog" && b.language === "ja",
    );
    expect(stockJaBatches.map((b) => b.items.length)).toEqual([30, 5]);

    // Backlog EN titles stay isolated in their own language bucket
    const stockEnBatches = plan.batches.filter(
      (b) => b.deadlineBucket === "backlog" && b.language === "en",
    );
    expect(stockEnBatches).toHaveLength(1);
    expect(stockEnBatches[0]?.items).toHaveLength(2);
  });

  it("supports configurable realtime (1/3/8) and backlog (15/30/50) title tiers and detail (1/3/4/8/12) tiers", () => {
    const now = Date.parse("2026-12-29T12:00:00.000Z");
    const oldTime = new Date(now - 4 * 60 * 60_000);
    const items = Array.from({ length: 50 }, (_, i) => ({
      id: `item-${i + 1}`,
      text: `仮面ライダー ソフビ ${i + 1}`,
      payload: { id: `item-${i + 1}` },
      detectedAt: oldTime,
    }));

    for (const tier of [15, 30, 50] as const) {
      const plan = planUnifiedBatches(items, {
        task: "title",
        nowMs: now,
        backlogBatchSizeOverride: tier,
      });
      expect(plan.batches[0]?.items.length).toBe(tier);
    }

    for (const detailTier of [1, 3, 4, 8, 12] as const) {
      const plan = planUnifiedBatches(items.slice(0, 12), {
        task: "detail",
        nowMs: now,
        backlogBatchSizeOverride: detailTier,
      });
      expect(plan.batches[0]?.items.length).toBe(detailTier);
    }
  });

  it("handles 90-item wave and 300-item spike surges by pausing backlog and disclosing delay", () => {
    const wave90 = evaluateSurgeAndPreemption({
      freshPendingCount: 90,
      backgroundRpm: 7,
    });
    expect(wave90.state).toBe("elevated_wave");
    expect(wave90.pauseBacklog).toBe(true);
    expect(wave90.pauseDeepAnalysis).toBe(true);
    expect(wave90.estimatedTitleRequests).toBe(3); // 90 / 30
    expect(wave90.estimatedDetailRequests).toBe(12); // ceil(90 / 8)
    expect(wave90.publicDelayNoticeZh).toContain("90 件");

    const spike300 = evaluateSurgeAndPreemption({
      freshPendingCount: 300,
      backgroundRpm: 7,
    });
    expect(spike300.state).toBe("spike_surge");
    expect(spike300.pauseBacklog).toBe(true);
    expect(spike300.pauseDeepAnalysis).toBe(true);
    expect(spike300.estimatedTitleRequests).toBe(10); // 300 / 30
    expect(spike300.estimatedDetailRequests).toBe(38); // ceil(300 / 8)
    // 48 reqs / 7 RPM ≈ 412s (~6.9 min) — must never falsely promise 5 min
    expect(spike300.estimatedDelaySeconds).toBeGreaterThanOrEqual(410);
    expect(spike300.publicDelayNoticeZh).toContain("已暂停存量回填");

    // Verify planner actually defers backlog items during 90-item surge
    const now = Date.parse("2026-12-29T12:00:00.000Z");
    const mixed = [
      ...Array.from({ length: 90 }, (_, i) => ({
        id: `fresh-${i}`,
        text: `仮面ライダー DX ${i}`,
        payload: { id: `fresh-${i}` },
        detectedAt: new Date(now - 60_000),
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `backlog-${i}`,
        text: `ウルトラマン 中古 ${i}`,
        payload: { id: `backlog-${i}` },
        detectedAt: new Date(now - 5 * 60 * 60_000),
      })),
    ];
    const plan = planUnifiedBatches(mixed, { task: "title", nowMs: now });
    expect(plan.surgePolicy.state).toBe("elevated_wave");
    expect(plan.deferredBacklogItems).toHaveLength(10);
    expect(plan.batches.map((b) => b.items.length)).toEqual([30, 30, 30]);
  });

  it("pauses backlog immediately under foreground preemption while allowing realtime items", () => {
    const now = Date.parse("2026-12-29T12:00:00.000Z");
    const plan = planUnifiedBatches(
      [
        {
          id: "rt-1",
          text: "CSM ファイズギア",
          payload: { id: "rt-1" },
          priorityHint: "realtime",
        },
        {
          id: "bg-1",
          text: "ソフビ 中古 1",
          payload: { id: "bg-1" },
          detectedAt: new Date(now - 5 * 60 * 60_000),
        },
        {
          id: "bg-2",
          text: "ソフビ 中古 2",
          payload: { id: "bg-2" },
          detectedAt: new Date(now - 5 * 60 * 60_000),
        },
      ],
      { task: "title", nowMs: now, foregroundActive: true },
    );

    expect(plan.surgePolicy.foregroundPreempted).toBe(true);
    expect(plan.surgePolicy.pauseBacklog).toBe(true);
    expect(plan.deferredBacklogItems).toHaveLength(2);
    expect(plan.batches).toHaveLength(1);
    expect(plan.batches[0]?.items[0]?.id).toBe("rt-1");
  });

  it("isolates ultra-long Japanese titles and descriptions into single-item batches", () => {
    const now = Date.parse("2026-12-29T12:00:00.000Z");
    const oldTime = new Date(now - 3 * 60 * 60_000);
    const ultraLongTitle = `仮面ライダー ${"変身ベルトセット".repeat(50)} 箱のみ`;
    const ultraLongDetail = `仮面ライダーDX説明文\n${"通常の商品説明テキストです。".repeat(420)}\n※本体なし・箱のみ`;

    expect(classifyLengthTier("title", ultraLongTitle.length)).toBe("ultra_long");
    expect(classifyLengthTier("detail", ultraLongDetail.length)).toBe("ultra_long");

    const titlePlan = planUnifiedBatches(
      [
        { id: "short-1", text: "仮面ライダー DX", payload: 1, detectedAt: oldTime },
        { id: "ultra-1", text: ultraLongTitle, payload: 2, detectedAt: oldTime },
        { id: "ultra-2", text: `${ultraLongTitle} 2`, payload: 3, detectedAt: oldTime },
      ],
      { task: "title", nowMs: now },
    );
    const isolated = titlePlan.batches.filter((b) => b.isolatedUltraLong);
    expect(isolated).toHaveLength(2);
    expect(isolated.every((b) => b.items.length === 1)).toBe(true);

    const pruned = pruneDetailTextForBatch(
      `ご覧いただきありがとうございます。\nプロフィール必読\n${"一般的な説明文です。".repeat(250)}\nベルト止め欠品あり。\n${"梱包についてのご案内。".repeat(200)}\n※本体なし・箱のみ`,
      1_200,
    );
    expect(pruned.strippedBoilerplate).toBe(true);
    expect(pruned.truncated).toBe(true);
    expect(pruned.preservedTrailingNegation).toBe(true);
    expect(pruned.text).toContain("本体なし・箱のみ");
    expect(pruned.text).toContain("ベルト止め欠品あり");
  });

  it("detects and verifies protected model codes, quantities, and trailing negations", () => {
    const source = "CSM ファイズドライバー ver.2 2点セット 本体なし 箱のみ";
    expect(detectRiskTier(source)).toMatchObject({
      tier: "high",
      hasTrailingNegation: true,
    });

    const goodZh = "CSM 555驱动器 ver.2 2件套装 无本体 仅外盒";
    expect(verifyProtectedTokensPreserved(source, goodZh)).toEqual({
      ok: true,
      missingModelCodes: [],
      missingTrailingNegations: [],
      missingQuantities: [],
    });

    const droppedNegationZh = "CSM 555驱动器 ver.2 2件套装";
    const check = verifyProtectedTokensPreserved(source, droppedNegationZh);
    expect(check.ok).toBe(false);
    expect(check.missingTrailingNegations).toContain("box_only");
    expect(check.missingTrailingNegations).toContain("main_body_missing");
  });

  it("tracks per-group telemetry metrics and pass rates, and reads K19 env switches", () => {
    const recorder = new BatchTelemetryRecorder();
    recorder.record({
      groupKey: "title:fresh_micro:ja:short:normal:mercari",
      task: "title",
      deadlineBucket: "fresh_micro",
      language: "ja",
      lengthTier: "short",
      riskTier: "normal",
      plannedItems: 3,
      sentItems: 3,
      passedItems: 3,
      failedItems: 0,
      retriedBadItems: 1,
      cacheHits: 0,
      durationMs: 1_200,
    });
    const metrics = recorder.snapshot();
    expect(metrics).toHaveLength(1);
    expect(metrics[0]).toMatchObject({
      sentItems: 3,
      passedItems: 3,
      retriedBadItems: 1,
      passRate: 1,
    });

    const cfg = unifiedBatcherConfigFromEnv({
      AI_UNIFIED_BATCHER_ENABLED: "false",
      AI_UNIFIED_BATCHER_SHADOW: "true",
      TITLE_TRANSLATION_REALTIME_BATCH_SIZE: "8",
      TITLE_TRANSLATION_BACKLOG_BATCH_SIZE: "50",
      DETAIL_TRANSLATION_BACKLOG_BATCH_SIZE: "12",
    });
    expect(cfg).toMatchObject({
      enabled: false,
      shadowMode: true,
      titleRealtimeBatchSize: 8,
      titleBacklogBatchSize: 50,
      detailBacklogBatchSize: 12,
    });

    expect(detectTextLanguage("仮面ライダー")).toBe("ja");
    expect(detectTextLanguage("假面骑士空我")).toBe("zh");
    expect(detectTextLanguage("Kamen Rider DX")).toBe("en");
    expect(
      classifyDeadlineBucket({ priorityHint: "realtime", riskTier: "normal" }),
    ).toBe("immediate");
  });
});
