import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaService } from "../prisma.service.js";
import { MEGASEEK_MODEL } from "./ai-config.js";
import { AiGatewayService } from "./ai-gateway.service.js";
import {
  AccountQuotaLedger,
  classify429Response,
  extractActualUsageTokens,
  parseUpstreamQuotaHeaders,
} from "./ai-quota-ledger.js";
import { recordResponseSchema } from "./ai-response-schema.js";

const TEST_SCHEMA = recordResponseSchema("test.quota", 1, (value) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? { success: true as const, value: value as Record<string, unknown> }
    : { success: false as const, issues: [{ path: "$", code: "type" }] },
);

describe("K04 Quota Accounting Ledger & Dual 429 Routing", () => {
  it("separates settled, reserved, uncertain, and buffer buckets and handles missing usage & duplicate settlement", () => {
    const ledger = new AccountQuotaLedger({
      accountId: "megaseek-daily",
      configuredLimit: 100_000_000,
    });
    const t0 = new Date("2026-12-29T10:00:00Z");

    // In-flight reservation
    ledger.reserve("att-1", 12_000, t0);
    ledger.reserve("att-2", 8_000, t0);
    let snap = ledger.snapshot({ now: t0, realtimeDemandReserveTokens: 500_000 });
    expect(snap.settledTokens).toBe(0);
    expect(snap.reservedTokens).toBe(20_000);
    expect(snap.uncertainTokens).toBe(0);
    expect(snap.bufferTokens).toBe(1_500_000); // 1% safety margin (1M) + 500K realtime reserve

    // Settle att-1 with actual total_tokens (4,500)
    const s1 = ledger.settle({
      attemptId: "att-1",
      actualTokens: extractActualUsageTokens({ total_tokens: 4_500, prompt_tokens: 3_000, completion_tokens: 1_500 }),
      now: t0,
    });
    expect(s1.duplicate).toBe(false);

    // Duplicate settlement of att-1 MUST be ignored (idempotent)
    const s1Dup = ledger.settle({ attemptId: "att-1", actualTokens: 4_500, now: t0 });
    expect(s1Dup.duplicate).toBe(true);

    // Stream interruption / missing usage on att-2 -> moves into uncertainTokens (never 0!)
    ledger.settle({ attemptId: "att-2", actualTokens: undefined, now: t0 });

    snap = ledger.snapshot({ now: t0, realtimeDemandReserveTokens: 500_000 });
    expect(snap.settledTokens).toBe(4_500);
    expect(snap.reservedTokens).toBe(0);
    expect(snap.uncertainTokens).toBe(8_000);
    expect(snap.conservativeCommittedTokens).toBe(12_500);
    expect(snap.safeAvailableTokens).toBe(100_000_000 - 12_500 - 1_500_000);
  });

  it("handles 23:59:59 UTC rollover, late old-day responses, mid-day checkpointing, and sudden limit drops", () => {
    const ledger = new AccountQuotaLedger({
      accountId: "megaseek-daily",
      configuredLimit: 100_000_000,
    });
    const beforeMidnight = new Date("2026-12-29T23:59:59Z");
    const afterMidnight = new Date("2026-12-30T00:00:02Z");

    // Mid-day restart: pre-request x-quota-used=40M establishes checkpoint without double-counting
    ledger.reserve("att-pre", 10_000, beforeMidnight);
    ledger.settle({
      attemptId: "att-pre",
      actualTokens: 5_000,
      upstreamHeaders: parseUpstreamQuotaHeaders(
        {
          "x-quota-used": "40000000",
          "x-quota-limit": "100000000",
          "x-quota-reset": "2026-12-30T00:00:00Z",
        },
        beforeMidnight,
      ),
      now: beforeMidnight,
    });
    const snapBefore = ledger.snapshot({ now: beforeMidnight });
    expect(snapBefore.checkpointEstablished).toBe(true);
    expect(snapBefore.checkpointBaseUsed).toBe(40_000_000);
    expect(snapBefore.conservativeCommittedTokens).toBe(40_005_000);

    // Request started at 23:59:59 finishes at 00:00:02 (old-day response arriving after UTC reset)
    ledger.reserve("att-cross-day", 20_000, beforeMidnight);
    ledger.settle({
      attemptId: "att-cross-day",
      actualTokens: 6_000,
      upstreamHeaders: parseUpstreamQuotaHeaders(
        {
          "x-quota-used": "40005000",
          "x-quota-reset": "2026-12-30T00:00:00Z",
        },
        afterMidnight,
      ),
      now: afterMidnight,
    });

    // New UTC day (2026-12-30) MUST remain clean (0 settled, 0 upstream floor)!
    const snapNewDay = ledger.snapshot({ now: afterMidnight });
    expect(snapNewDay.utcDay).toBe("2026-12-30");
    expect(snapNewDay.settledTokens).toBe(0);
    expect(snapNewDay.upstreamUsedFloor).toBe(0);

    // Sudden upstream limit drop (100M -> 10M) takes effect immediately; unconfirmed increase waits for 2nd confirmation
    ledger.reconcileUpstreamHeaders(
      { quotaLimit: 10_000_000, quotaUsed: 1_000_000 },
      "2026-12-30",
      afterMidnight,
    );
    expect(ledger.snapshot({ now: afterMidnight }).effectiveLimit).toBe(10_000_000);

    // Single sudden jump up to 50M -> held pending confirmation
    ledger.reconcileUpstreamHeaders(
      { quotaLimit: 50_000_000 },
      "2026-12-30",
      afterMidnight,
    );
    expect(ledger.snapshot({ now: afterMidnight }).effectiveLimit).toBe(10_000_000);

    // Second matching 50M observation confirms increase
    ledger.reconcileUpstreamHeaders(
      { quotaLimit: 50_000_000 },
      "2026-12-30",
      afterMidnight,
    );
    expect(ledger.snapshot({ now: afterMidnight }).effectiveLimit).toBe(50_000_000);

    // Reconciliation drift > 1% flags sprintBlockedByDrift
    ledger.reconcileUpstreamHeaders(
      { quotaUsed: 3_000_000 },
      "2026-12-30",
      afterMidnight,
    );
    expect(ledger.snapshot({ now: afterMidnight }).sprintBlockedByDrift).toBe(true);
  });

  it("classifies insufficient_quota vs rate_limit_error vs unknown 429 cleanly", () => {
    const now = new Date("2026-12-29T18:00:00Z");

    const quota429 = classify429Response({
      responseText: JSON.stringify({ error: { type: "insufficient_quota", message: "Daily free token limit reached" } }),
      headers: { "x-quota-remaining": "0", "x-quota-reset": "2026-12-30T00:00:00Z" },
      now,
    });
    expect(quota429.kind).toBe("insufficient_quota");
    expect(quota429.maxRetries).toBe(0);
    expect(quota429.cooldownUntil.toISOString()).toBe("2026-12-30T00:00:00.000Z");

    // Missing x-quota-reset falls back to next UTC midnight
    const quotaMissingHeader = classify429Response({
      responseText: JSON.stringify({ error: { code: "insufficient_quota" } }),
      headers: {},
      now,
    });
    expect(quotaMissingHeader.kind).toBe("insufficient_quota");
    expect(quotaMissingHeader.cooldownUntil.toISOString()).toBe("2026-12-30T00:00:00.000Z");

    // Rate-limit error applies Retry-After + positive jitter + 0.8x backoff + -1 bg slot
    const rpm429 = classify429Response({
      responseText: JSON.stringify({ error: { type: "rate_limit_error", message: "10 RPM exceeded" } }),
      headers: { "retry-after": "12" },
      now,
      jitterSample: 0.5,
    });
    expect(rpm429.kind).toBe("rate_limit_error");
    expect(rpm429.maxRetries).toBe(1);
    expect(rpm429.throttleMultiplier).toBe(0.8);
    expect(rpm429.dropBackgroundSlot).toBe(true);
    expect(rpm429.retryAfterMs).toBeGreaterThan(12_000);

    // Unknown 429 pauses conservatively without blind retries
    const unknown429 = classify429Response({
      responseText: "unexpected throttle",
      headers: {},
      now,
    });
    expect(unknown429.kind).toBe("unknown_429");
    expect(unknown429.maxRetries).toBe(0);
  });

  describe("AiGatewayService integration for 429 insufficient_quota", () => {
    const origEnv = { ...process.env };
    beforeEach(() => {
      process.env.MEGASEEK_API_KEY = "ms-test-key-0000000000000000";
      process.env.MEGASEEK_API_URL = "https://api.megaseek.dev/v1";
      process.env.MEGASEEK_API_TIER = "free";
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      for (const k of Object.keys(process.env)) {
        if (!(k in origEnv)) delete process.env[k];
      }
      Object.assign(process.env, origEnv);
    });

    it("executes 0 retries on insufficient_quota and blocks subsequent calls until UTC reset", async () => {
      const resetAt = new Date(Date.now() + 3_600_000).toISOString();
      const fetchMock = vi.fn(async () =>
        new Response(
          JSON.stringify({ error: { type: "insufficient_quota", message: "daily quota exceeded" } }),
          { status: 429, headers: { "x-quota-remaining": "0", "x-quota-reset": resetAt } },
        ),
      );
      vi.stubGlobal("fetch", fetchMock);

      const prisma = {
        aiCache: { findUnique: vi.fn().mockResolvedValue(null), upsert: vi.fn().mockResolvedValue({}) },
        aiProviderState: { findUnique: vi.fn().mockResolvedValue(null), updateMany: vi.fn().mockResolvedValue({ count: 1 }), create: vi.fn().mockResolvedValue({}) },
        aiModelState: { findUnique: vi.fn().mockResolvedValue(null), updateMany: vi.fn().mockResolvedValue({ count: 1 }), create: vi.fn().mockResolvedValue({}) },
        aiRun: {
          create: vi.fn().mockResolvedValue({ id: "run-q1" }),
          update: vi.fn().mockResolvedValue({}),
          aggregate: vi.fn().mockResolvedValue({ _sum: { quotaReservation: 0 } }),
        },
        $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
          fn({
            $executeRaw: vi.fn().mockResolvedValue(1),
            aiRun: {
              aggregate: vi.fn().mockResolvedValue({ _sum: { quotaReservation: 0 } }),
              update: vi.fn().mockResolvedValue({}),
            },
          }),
        ),
      };

      const gateway = new AiGatewayService(prisma as unknown as PrismaService);

      await expect(
        gateway.executeJson({
          task: "translation",
          dataClass: "public_market",
          maxTokens: 1000,
          responseSchema: TEST_SCHEMA,
          messages: [{ role: "user", content: "DX ベルト 1" }],
        }),
      ).rejects.toThrow();

      // Exactly 1 upstream call — ZERO retries!
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Second request before reset does NOT hit upstream at all
      await expect(
        gateway.executeJson({
          task: "translation",
          dataClass: "public_market",
          maxTokens: 1000,
          responseSchema: TEST_SCHEMA,
          messages: [{ role: "user", content: "DX ベルト 2" }],
        }),
      ).rejects.toThrow();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});
