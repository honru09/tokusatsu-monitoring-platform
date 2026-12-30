import { afterEach, describe, expect, it, vi } from "vitest";
import {
  aiFillerPauseState,
  processAiFiller,
  resetAiFillerPauseForTests,
  resolveAiFillerTransportBackoffMs,
  resolveAiFillerWorkerConfig,
} from "./ai-filler.processor.js";

afterEach(() => {
  resetAiFillerPauseForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("ai-filler worker processor", () => {
  it("skips when AI_FILLER_ENABLED is false or free background automation is off", async () => {
    vi.stubEnv("BACKGROUND_AI_FREE_AUTOMATION_ENABLED", "true");
    vi.stubEnv("AI_FILLER_ENABLED", "false");
    const fetcher = vi.fn();

    await expect(processAiFiller({ fetcher })).resolves.toEqual({
      skipped: "ai_filler_disabled",
    });
    expect(fetcher).not.toHaveBeenCalled();

    vi.stubEnv("AI_FILLER_ENABLED", "true");
    vi.stubEnv("BACKGROUND_AI_FREE_AUTOMATION_ENABLED", "false");
    vi.stubEnv("BACKGROUND_AI_PAID_AUTOMATION_ENABLED", "false");
    await expect(processAiFiller({ fetcher })).resolves.toEqual({
      skipped: "ai_filler_disabled",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("executes filler cycle against internal API endpoint and reports progress", async () => {
    vi.stubEnv("BACKGROUND_AI_FREE_AUTOMATION_ENABLED", "true");
    vi.stubEnv("AI_FILLER_ENABLED", "true");
    vi.stubEnv("AI_INTERNAL_TOKEN", "secret-token");
    vi.stubEnv("API_INTERNAL_URL", "http://api:3001");

    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({
        kind: "auto",
        executedKind: "backfill",
        quotaState: "normal",
        processed: 24,
        failed: 0,
        splits: 0,
        requests: 1,
        interrupted: false,
      }),
    );

    const res = await processAiFiller({ fetcher });
    expect(res).toMatchObject({
      executedKind: "backfill",
      processed: 24,
      quotaState: "normal",
    });
    expect(fetcher).toHaveBeenCalledWith(
      "http://api:3001/ai/internal/filler/run",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "x-ai-internal-token": "secret-token",
        }),
        body: JSON.stringify({ kind: "auto", maxBatches: 6 }),
      }),
    );

    vi.stubEnv("AI_FILLER_MAX_BATCHES_PER_CYCLE", "4");
    await processAiFiller({ fetcher });
    expect(fetcher).toHaveBeenLastCalledWith(
      "http://api:3001/ai/internal/filler/run",
      expect.objectContaining({
        body: JSON.stringify({ kind: "auto", maxBatches: 4 }),
      }),
    );
  });

  it("pauses until UTC midnight reset when 95% stop is returned and auto-resumes afterwards", async () => {
    vi.stubEnv("BACKGROUND_AI_FREE_AUTOMATION_ENABLED", "true");
    vi.stubEnv("AI_FILLER_ENABLED", "true");
    vi.stubEnv("AI_INTERNAL_TOKEN", "secret-token");
    vi.stubEnv("API_INTERNAL_URL", "http://api:3001");

    let now = Date.parse("2026-12-29T23:50:00.000Z");
    const resetIso = "2026-12-30T00:00:00.000Z";
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          kind: "auto",
          stopped: true,
          skipped: "quota_95_stopped",
          quotaState: "stopped",
          quotaResetAt: resetIso,
          processed: 0,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          kind: "auto",
          executedKind: "deep_analysis",
          quotaState: "normal",
          processed: 28,
        }),
      );

    const stopped = await processAiFiller({ fetcher, now: () => now });
    expect(stopped).toMatchObject({
      stopped: true,
      deferred: true,
    });
    expect(aiFillerPauseState(now)?.reason).toBe("quota_95_stopped");

    // Still before UTC midnight: does not hit API again
    now = Date.parse("2026-12-29T23:55:00.000Z");
    const stillPaused = await processAiFiller({ fetcher, now: () => now });
    expect(stillPaused).toMatchObject({
      skipped: "quota_95_stopped",
      deferred: true,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Past UTC midnight (+5s buffer): automatically resumes!
    now = Date.parse("2026-12-30T00:00:10.000Z");
    const resumed = await processAiFiller({ fetcher, now: () => now });
    expect(resumed).toMatchObject({
      executedKind: "deep_analysis",
      processed: 28,
      quotaState: "normal",
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("applies gentle pacing when gateway reports 80% degraded state", async () => {
    vi.stubEnv("BACKGROUND_AI_FREE_AUTOMATION_ENABLED", "true");
    vi.stubEnv("AI_FILLER_ENABLED", "true");
    vi.stubEnv("AI_INTERNAL_TOKEN", "secret-token");
    vi.stubEnv("API_INTERNAL_URL", "http://api:3001");

    let now = Date.parse("2026-12-29T18:00:00.000Z");
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({
        kind: "auto",
        executedKind: "deep_analysis",
        quotaState: "degraded",
        processed: 28,
      }),
    );

    await processAiFiller({ fetcher, now: () => now });
    expect(aiFillerPauseState(now)?.reason).toBe("quota_80_degraded_pacing");

    // 5 seconds later: paced
    now += 5_000;
    const paced = await processAiFiller({ fetcher, now: () => now });
    expect(paced).toMatchObject({
      skipped: "quota_80_degraded_pacing",
      deferred: true,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);

    // 21 seconds later: allowed again
    now += 16_000;
    await processAiFiller({ fetcher, now: () => now });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("K08: pauses immediately on foreground preemption or 90/300-item fresh surges without calling API", async () => {
    vi.stubEnv("BACKGROUND_AI_FREE_AUTOMATION_ENABLED", "true");
    vi.stubEnv("AI_FILLER_ENABLED", "true");
    vi.stubEnv("AI_INTERNAL_TOKEN", "secret-token");
    const fetcher = vi.fn();

    await expect(
      processAiFiller({ fetcher, foregroundActive: true }),
    ).resolves.toEqual({
      skipped: "foreground_preempted",
      deferred: true,
    });
    await expect(
      processAiFiller({ fetcher, freshPendingCount: 90 }),
    ).resolves.toEqual({
      skipped: "fresh_surge_pause_backlog",
      deferred: true,
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("R9: defaults worker filler concurrency to 3, RPM to 9, maxBatches to 6, clamps ceilings, and supports env rollback to 2", () => {
    expect(resolveAiFillerWorkerConfig({})).toEqual({
      concurrency: 3,
      rpm: 9,
      maxBatchesPerCycle: 6,
    });
    expect(
      resolveAiFillerWorkerConfig({
        AI_FILLER_CONCURRENCY: "2",
        AI_FILLER_RPM: "7",
        AI_FILLER_MAX_BATCHES_PER_CYCLE: "4",
      }),
    ).toEqual({
      concurrency: 2,
      rpm: 7,
      maxBatchesPerCycle: 4,
    });
    expect(
      resolveAiFillerWorkerConfig({
        AI_FILLER_CONCURRENCY: "10",
        AI_FILLER_RPM: "20",
        AI_FILLER_MAX_BATCHES_PER_CYCLE: "99",
      }),
    ).toEqual({
      concurrency: 3,
      rpm: 9,
      maxBatchesPerCycle: 12,
    });
  });

  it("R10: single filler cycle HTTP timeout does NOT trigger global 60s pause across sibling worker slots, while real transport errors still pause", async () => {
    vi.stubEnv("BACKGROUND_AI_FREE_AUTOMATION_ENABLED", "true");
    vi.stubEnv("AI_FILLER_ENABLED", "true");
    vi.stubEnv("AI_INTERNAL_TOKEN", "secret-token");
    vi.stubEnv("API_INTERNAL_URL", "http://api:3001");

    const now = Date.parse("2026-12-30T13:00:00.000Z");
    const timeoutErr = Object.assign(new Error("The operation was aborted due to timeout"), {
      name: "TimeoutError",
    });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(timeoutErr)
      .mockResolvedValueOnce(
        Response.json({
          kind: "auto",
          executedKind: "backfill",
          quotaState: "normal",
          processed: 14,
          requests: 1,
        }),
      )
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:3001"));

    // 1. TimeoutError returns deferred without setting global pause
    const timedOut = await processAiFiller({ fetcher, now: () => now });
    expect(timedOut).toEqual({
      skipped: "ai_filler_cycle_timeout",
      deferred: true,
    });
    expect(aiFillerPauseState(now)).toBeNull();

    // 2. Sibling worker slot immediately proceeds without waiting 60s!
    const siblingOk = await processAiFiller({ fetcher, now: () => now });
    expect(siblingOk).toMatchObject({ executedKind: "backfill", processed: 14 });

    // 3. Genuine connection refused sets progressive short backoff (5s first attempt, not 60s)
    const connErr = await processAiFiller({ fetcher, now: () => now });
    expect(connErr).toMatchObject({
      skipped: "ai_gateway_transport_error",
      deferred: true,
    });
    expect(aiFillerPauseState(now)?.reason).toBe("ai_gateway_transport_error");
  });

  it("R15: uses progressive transport/503 retry backoff (5s->10s->20s->40s->60s) so API deploy restarts recover in <10s, resets on success, and supports env rollback to 60s", async () => {
    vi.stubEnv("BACKGROUND_AI_FREE_AUTOMATION_ENABLED", "true");
    vi.stubEnv("AI_FILLER_ENABLED", "true");
    vi.stubEnv("AI_INTERNAL_TOKEN", "secret-token");
    vi.stubEnv("API_INTERNAL_URL", "http://api:3001");

    expect(resolveAiFillerTransportBackoffMs(1, {})).toBe(5_000);
    expect(resolveAiFillerTransportBackoffMs(2, {})).toBe(10_000);
    expect(resolveAiFillerTransportBackoffMs(3, {})).toBe(20_000);
    expect(resolveAiFillerTransportBackoffMs(4, {})).toBe(40_000);
    expect(resolveAiFillerTransportBackoffMs(5, {})).toBe(60_000);
    expect(
      resolveAiFillerTransportBackoffMs(1, {
        AI_FILLER_TRANSPORT_RETRY_BASE_MS: "60000",
      }),
    ).toBe(60_000);

    let nowMs = Date.parse("2026-12-31T02:00:00.000Z");
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:3001"))
      .mockResolvedValueOnce(new Response("starting", { status: 503 }))
      .mockResolvedValueOnce(
        Response.json({
          kind: "auto",
          executedKind: "backfill",
          quotaState: "normal",
          processed: 14,
          requests: 1,
        }),
      )
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:3001"));

    // 1st failure -> 5s pause
    const f1 = await processAiFiller({ fetcher, now: () => nowMs });
    expect(f1).toMatchObject({
      skipped: "ai_gateway_transport_error",
      retryAfter: new Date(nowMs + 5_000).toISOString(),
    });

    // 2nd failure (503 after 5s) -> 10s pause
    nowMs += 5_000;
    const f2 = await processAiFiller({ fetcher, now: () => nowMs });
    expect(f2).toMatchObject({
      skipped: "gateway_http_503",
      retryAfter: new Date(nowMs + 10_000).toISOString(),
    });

    // Success after 10s -> resets consecutiveTransportFailures back to 0!
    nowMs += 10_000;
    const ok = await processAiFiller({ fetcher, now: () => nowMs });
    expect(ok).toMatchObject({ executedKind: "backfill", processed: 14 });
    expect(aiFillerPauseState(nowMs)).toBeNull();

    // Subsequent failure starts fresh at 5s again
    nowMs += 1_000;
    const f3 = await processAiFiller({ fetcher, now: () => nowMs });
    expect(f3).toMatchObject({
      skipped: "ai_gateway_transport_error",
      retryAfter: new Date(nowMs + 5_000).toISOString(),
    });
  });
});
