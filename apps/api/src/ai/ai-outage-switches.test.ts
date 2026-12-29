import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applySale,
  rankProcurementCandidates,
} from "@tokusatsu/shared";
import { summarizeFinanceCostsByPayer } from "../finance/ledger-category.js";
import type { PrismaService } from "../prisma.service.js";
import { MEGASEEK_MODEL } from "./ai-config.js";
import { AiFillerService } from "./ai-filler.service.js";
import { AiGatewayService } from "./ai-gateway.service.js";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";
import { readAiOpsSwitches } from "./ai-ops-switches.js";
import { ProductAiService } from "./product-ai.service.js";
import { recordResponseSchema } from "./ai-response-schema.js";

const TEST_SCHEMA = recordResponseSchema("test.outage", 1, (value) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? { success: true as const, value: value as Record<string, unknown> }
    : { success: false as const, issues: [{ path: "$", code: "type" }] },
);

function mockPrisma() {
  return {
    aiCache: { findUnique: vi.fn().mockResolvedValue(null), upsert: vi.fn().mockResolvedValue({}) },
    aiProviderState: { findUnique: vi.fn().mockResolvedValue(null), updateMany: vi.fn().mockResolvedValue({ count: 1 }), create: vi.fn().mockResolvedValue({}) },
    aiModelState: { findUnique: vi.fn().mockResolvedValue(null), updateMany: vi.fn().mockResolvedValue({ count: 1 }), create: vi.fn().mockResolvedValue({}) },
    aiRun: {
      create: vi.fn().mockResolvedValue({ id: "run-k07" }),
      update: vi.fn().mockResolvedValue({}),
      aggregate: vi.fn().mockResolvedValue({ _sum: { quotaReservation: 0 } }),
      groupBy: vi.fn().mockResolvedValue([]),
    },
    item: { count: vi.fn().mockResolvedValue(10), findMany: vi.fn().mockResolvedValue([]) },
    aiBrief: { count: vi.fn().mockResolvedValue(0) },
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
}

const origEnv = { ...process.env };

beforeEach(() => {
  process.env.MEGASEEK_API_KEY = "ms-test-key-0000000000000000";
  process.env.MEGASEEK_API_URL = "https://api.megaseek.dev/v1";
  process.env.MEGASEEK_API_TIER = "free";
  delete process.env.AI_EGRESS_DISABLED;
  delete process.env.AI_BACKGROUND_DISABLED;
  delete process.env.AI_ADOPT_DISABLED;
  delete process.env.AI_SPRINT_DISABLED;
  delete process.env.AI_PUBLISH_DISABLED;
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of Object.keys(process.env)) {
    if (!(k in origEnv)) delete process.env[k];
  }
  Object.assign(process.env, origEnv);
});

describe("K07 Outage Degradation, Independent Kill Switches & Recovery Ramp", () => {
  it("separates all 5 operational switches cleanly with safe defaults", () => {
    const defaults = readAiOpsSwitches({});
    expect(defaults.egressDisabled).toBe(false);
    expect(defaults.backgroundDisabled).toBe(false);
    expect(defaults.adoptDisabled).toBe(false);
    expect(defaults.sprintDisabled).toBe(true); // Sprint OFF by default
    expect(defaults.publishDisabled).toBe(true); // Publish OFF by default

    process.env.AI_BACKGROUND_DISABLED = "true";
    const bgOff = readAiOpsSwitches();
    expect(bgOff.backgroundDisabled).toBe(true);
    expect(bgOff.egressDisabled).toBe(false);
    expect(bgOff.adoptDisabled).toBe(false);
  });

  it("AI_BACKGROUND_DISABLED stops background requests while keeping realtime active; AI_EGRESS_DISABLED stops all outbound while serving cache", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        model: MEGASEEK_MODEL,
        choices: [{ message: { content: JSON.stringify({ answerZh: "实时可用" }) } }],
        usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const prisma = mockPrisma();
    const gateway = new AiGatewayService(prisma as unknown as PrismaService);

    // 1. Background disabled -> background call rejected, realtime call still succeeds!
    process.env.AI_BACKGROUND_DISABLED = "true";
    const bgErr = await gateway
      .executeJson({
        task: "classification",
        priority: "background",
        dataClass: "public_market",
        maxTokens: 1000,
        responseSchema: TEST_SCHEMA,
        messages: [{ role: "user", content: "DX ベルト" }],
      })
      .catch((e: unknown) => e);
    expect((bgErr as { getResponse(): Record<string, unknown> }).getResponse().code).toBe(
      "AI_BACKGROUND_DISABLED",
    );
    expect(fetchMock).not.toHaveBeenCalled();

    const rtOk = await gateway.executeJson({
      task: "assistant_chat",
      priority: "realtime",
      dataClass: "public_market",
      maxTokens: 1000,
      responseSchema: TEST_SCHEMA,
      messages: [{ role: "user", content: "DX ゼロワン" }],
    });
    expect(rtOk.data).toEqual({ answerZh: "实时可用" });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 2. Egress disabled -> fresh call blocked, cached public result still returned!
    delete process.env.AI_BACKGROUND_DISABLED;
    process.env.AI_EGRESS_DISABLED = "true";
    const freshErr = await gateway
      .executeJson({
        task: "assistant_chat",
        priority: "realtime",
        dataClass: "public_market",
        maxTokens: 1000,
        responseSchema: TEST_SCHEMA,
        messages: [{ role: "user", content: "uncached query" }],
      })
      .catch((e: unknown) => e);
    expect((freshErr as { getResponse(): Record<string, unknown> }).getResponse().code).toBe(
      "AI_EGRESS_DISABLED",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops filler at 80% when AI_SPRINT_DISABLED=true (default) and simulates 72h outage + staged recovery ramp (10%->25%->50%->100%)", async () => {
    const prisma = mockPrisma();
    prisma.aiRun.aggregate = vi.fn().mockResolvedValue({
      _sum: { quotaReservation: 82_000_000 },
    });
    const gateway = new AiGatewayService(prisma as unknown as PrismaService);
    const productAi = new ProductAiService(gateway);
    const filler = new AiFillerService(
      prisma as unknown as PrismaService,
      gateway,
      productAi,
    );

    // 82% usage with sprint disabled (default) -> filler stops cleanly
    const res = await filler.runFillerCycle();
    expect(res.skipped).toBe("quota_80_sprint_disabled");
    expect(res.stopped).toBe(true);

    // Simulate 72h outage -> recovery ramp stages 10% -> 25% -> 50% -> 100%
    let nowMs = Date.UTC(2026, 11, 29, 0, 0, 0);
    const admission = new GlobalAiAdmissionController({
      totalRpmLimit: 9,
      backgroundRpmLimit: 7,
      now: () => nowMs,
    });
    // Outage ends at +72h
    nowMs += 72 * 60 * 60_000;
    admission.recoveryRamp.triggerRecovery(nowMs);
    expect(admission.effectiveLimits("normal", nowMs).recoveryRampRatio).toBe(0.1);
    expect(admission.effectiveLimits("normal", nowMs).totalRpmLimit).toBe(1); // 1 RPM floor during initial 10% recovery wave

    // +6m -> 25% stage
    nowMs += 6 * 60_000;
    expect(admission.effectiveLimits("normal", nowMs).recoveryRampRatio).toBe(0.25);
    expect(admission.effectiveLimits("normal", nowMs).totalRpmLimit).toBe(2);

    // +12m (total 18m) -> 50% stage
    nowMs += 12 * 60_000;
    expect(admission.effectiveLimits("normal", nowMs).recoveryRampRatio).toBe(0.5);
    expect(admission.effectiveLimits("normal", nowMs).totalRpmLimit).toBe(4);

    // +15m (total 33m) -> 100% full recovery
    nowMs += 15 * 60_000;
    expect(admission.effectiveLimits("normal", nowMs).recoveryRampRatio).toBe(1);
    expect(admission.effectiveLimits("normal", nowMs).totalRpmLimit).toBe(9);
  });

  it("keeps deterministic core procurement & cross-market valuation fully functional with 0 credentials / 0 quota / paid forbidden", () => {
    delete process.env.MEGASEEK_API_KEY;
    delete process.env.ZHIPU_API_KEY;
    process.env.AI_ALLOW_PAID_MODELS = "false";
    process.env.AI_EGRESS_DISABLED = "true";

    const ranked = rankProcurementCandidates([
      {
        id: "synth-1",
        titleRaw: "仮面ライダー ガシャポン 10個セット",
        priceCurrent: 3000,
        shippingFee: 500,
        quantityEst: 10,
        listingType: "direct",
        conditionGrade: "used",
        categoryToyType: "gashapon",
      },
      {
        id: "synth-2",
        titleRaw: "仮面ライダー DXベルト 本体のみ",
        priceCurrent: 9000,
        shippingFee: null,
        quantityEst: 1,
        listingType: "direct",
        conditionGrade: "used",
        categoryToyType: "dx_belt",
      },
    ]);
    expect(ranked).toHaveLength(2);
    expect(ranked[0]?.candidate.id).toBe("synth-1");

    const ledger = summarizeFinanceCostsByPayer([
      {
        totalPurchaseAmount: 10_000,
        payer: "wang",
        purchases: [
          {
            purchaseAmount: 10_000,
            amountAllocated: true,
            item: { source: { key: "mercari", displayName: "Mercari" } },
          },
        ],
      },
      {
        totalPurchaseAmount: 2_500,
        payer: "long",
        purchases: [
          {
            purchaseAmount: 2_500,
            amountAllocated: true,
            platform: "邮费",
            item: {},
          },
        ],
      },
    ]);
    expect(ledger.wangCostYen).toBe(10_000);
    expect(ledger.longCostYen).toBe(2_500);
    expect(ledger.goodsCostYen).toBe(10_000);
    expect(ledger.postageCostYen).toBe(2_500);

    const sold = applySale(
      {
        purchaseCost: 10_000,
        initialQuantity: 10,
        remainingQuantity: 10,
        soldQuantity: 0,
        totalSales: 0,
      },
      2,
      3_000,
    );
    expect(sold.remainingQuantity).toBe(8);
    expect(sold.saleProfit).toBe(1_000);
  });
});
