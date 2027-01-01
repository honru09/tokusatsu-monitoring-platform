import { ServiceUnavailableException } from "@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaService } from "../prisma.service.js";
import {
  AiGatewayService,
  GatewayTokenBucket,
  httpRetryDelayMs,
  modelTimeoutForTask,
  resolveGatewayDeadlineBudget,
  resolveModelTimeoutMs,
  resolveRequestPriority,
} from "./ai-gateway.service.js";
import { MEGASEEK_BROWSER_USER_AGENT } from "./ai-provider-registry.js";
import { MEGASEEK_MODEL, ZHIPU_MODEL } from "./ai-config.js";
import { recordResponseSchema } from "./ai-response-schema.js";

const TEST_RESPONSE_SCHEMA = recordResponseSchema(
  "record.assistant_chat",
  1,
  (value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? {
          success: true as const,
          value: value as Record<string, unknown>,
        }
      : {
          success: false as const,
          issues: [{ path: "$", code: "type" }],
        },
);

function canonicalAnswerSchema(id: string, version: number) {
  return recordResponseSchema(id, version, (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return {
        success: false as const,
        issues: [{ path: "$", code: "type" }],
      };
    const record = value as Record<string, unknown>;
    if (typeof record.answerZh !== "string" || !record.answerZh.trim())
      return {
        success: false as const,
        issues: [{ path: "answerZh", code: "required" }],
      };
    if (
      typeof record.confidence !== "number" ||
      !Number.isFinite(record.confidence) ||
      record.confidence < 0 ||
      record.confidence > 1
    )
      return {
        success: false as const,
        issues: [{ path: "confidence", code: "range" }],
      };
    return {
      success: true as const,
      value: {
        answerZh: record.answerZh.trim(),
        confidence: record.confidence,
      },
    };
  });
}

function prismaMock() {
  let runNumber = 0;
  const mock = {
    aiCache: {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({}),
    },
    aiRun: {
      create: vi.fn().mockImplementation(async () => ({
        id: `run-${++runNumber}`,
      })),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      aggregate: vi.fn().mockResolvedValue({ _sum: { quotaReservation: 0 } }),
    },
    aiModelState: {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      create: vi.fn().mockResolvedValue({}),
    },
    aiProviderState: {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      create: vi.fn().mockResolvedValue({}),
    },
    $executeRaw: vi.fn().mockResolvedValue(0),
    $transaction: vi.fn(),
  };
  mock.$transaction.mockImplementation(
    async (callback: (tx: unknown) => unknown) => callback(mock),
  );
  return mock;
}

type ProviderCase = {
  provider: "megaseek" | "zhipu";
  key: string;
  urlKey: string;
  customEndpointAuthorizationKey: string;
  url: string;
  model: string;
  tierKey?: string;
};

const megaseekCase: ProviderCase = {
  provider: "megaseek",
  key: "MEGASEEK_API_KEY",
  urlKey: "MEGASEEK_API_URL",
  customEndpointAuthorizationKey: "MEGASEEK_CUSTOM_ENDPOINT_AUTHORIZED",
  url: "https://api.megaseek.dev/v1",
  model: MEGASEEK_MODEL,
};

const zhipuCase: ProviderCase = {
  provider: "zhipu",
  key: "ZHIPU_API_KEY",
  urlKey: "ZHIPU_API_URL",
  customEndpointAuthorizationKey: "ZHIPU_CUSTOM_ENDPOINT_AUTHORIZED",
  url: "https://open.bigmodel.cn/api/paas/v4",
  model: ZHIPU_MODEL,
};

const providerCases: readonly ProviderCase[] = [megaseekCase, zhipuCase];

const originalEnvironment = { ...process.env };

function clearProviderEnvironment() {
  for (const name of [
    "MEGASEEK_API_KEY",
    "MEGASEEK_API_URL",
    "MEGASEEK_API_TIER",
    "MEGASEEK_CUSTOM_ENDPOINT_AUTHORIZED",
    "MEGASEEK_PRIVATE_DATA_AUTHORIZED",
    "MEGASEEK_DAILY_TOKEN_LIMIT",
    "ZHIPU_API_KEY",
    "ZHIPU_API_URL",
    "ZHIPU_API_TIER",
    "ZHIPU_CUSTOM_ENDPOINT_AUTHORIZED",
    "ZHIPU_PRIVATE_DATA_AUTHORIZED",
    "ZHIPU_FREE_RESOURCE_EXPIRES_AT",
    "AI_ALLOW_CUSTOM_PROVIDER_ENDPOINTS",
    "AI_PROVIDER_ORDER",
    "AI_HTTP_RETRIES",
    "AI_429_RETRY_DELAY_MS",
    "AI_MODEL_TIMEOUT_MS",
    "AI_BACKGROUND_MODEL_TIMEOUT_MS",
    "AI_GATEWAY_DEADLINE_MS",
    "AI_CATALOG_TIMEOUT_MS",
    "AI_ALLOW_PAID_MODELS",
    "AI_COST_POLICY",
    "AI_PROVIDER_5XX_COOLDOWN_MS",
    "BACKGROUND_AI_MAX_CONCURRENCY",
    "AI_IDLE_SLOT_BORROW_ENABLED",
    "AI_IDLE_SLOT_BORROW_IDLE_MS",
    "AI_IDLE_SLOT_BORROW_429_COOLDOWN_MS",
    "AI_BACKGROUND_RPM_LIMIT",
    "AI_EGRESS_DISABLED",
    "AI_BACKGROUND_DISABLED",
    "AI_ADOPT_DISABLED",
    "AI_SPRINT_DISABLED",
    "AI_PUBLISH_DISABLED",
    "AI_GLOBAL_ADMISSION_REDIS_REQUIRED",
    "AI_ADMISSION_CLEAN_WINDOW_MS",
    "AI_ADMISSION_CLEAN_SUCCESSES_PER_STEP",
    "AI_DEADLINE_BUDGET_SPLIT_ENABLED",
    "AI_GATEWAY_QUEUE_BUDGET_MS",
    "AI_GATEWAY_REALTIME_QUEUE_BUDGET_MS",
    "AI_GATEWAY_EXECUTION_HEADROOM_MS",
    "AI_GATEWAY_TOTAL_DEADLINE_CEILING_MS",
    "AI_429_STEPPED_RECOVERY_ENABLED",
    "AI_IDLE_SLOT_BORROW_429_SHORT_COOLDOWN_MS",
    "AI_IDLE_SLOT_BORROW_429_PROBE_CLEAN_STREAK",
    "AI_IDLE_SLOT_BORROW_429_FULL_CLEAN_STREAK",
    "AI_IDLE_SLOT_BORROW_429_PROBE_BG_RPM",
    "AI_IDLE_SLOT_BORROW_429_PROBE_MIN_SPACING_MS",
    "AI_DISPATCH_PACING_ENABLED",
    "AI_DISPATCH_MIN_SPACING_MS",
    "AI_CONCURRENCY_RAMP_ENABLED",
    "AI_CONCURRENCY_RAMP_STAGGER_MS",
    "AI_CONCURRENCY_CAP_LEARNING_ENABLED",
    "AI_CONCURRENCY_CAP_HOLD_MS",
    "AI_CONCURRENCY_CAP_MAX_HOLD_MS",
    "AI_CONCURRENCY_CAP_CLEAN_PROBE_MS",
    "AI_TPM_PACING_ENABLED",
    "AI_TPM_PACING_BUDGET_PER_MIN",
  ])
    delete process.env[name];
}

function configure(
  provider: ProviderCase,
  tier: "free" | "promotion" | "paid" | "unknown" = "free",
) {
  process.env[provider.key] = `test-${provider.provider}-key`;
  process.env[provider.urlKey] = provider.url;
  const prefix = provider.provider.toUpperCase();
  const tierEnv = provider.tierKey ?? `${prefix}_API_TIER`;
  process.env[tierEnv] = tier;
}

function success(model: string, answer = "可用") {
  return Response.json({
    model,
    choices: [{ message: { content: JSON.stringify({ answerZh: answer }) } }],
    usage: { prompt_tokens: 4, completion_tokens: 2 },
  });
}

function service(prisma = prismaMock()) {
  return {
    prisma,
    gateway: new AiGatewayService(prisma as unknown as PrismaService),
  };
}

function request(
  message: string,
  overrides: Partial<Parameters<AiGatewayService["executeJson"]>[0]> = {},
) {
  return {
    task: "assistant_chat" as const,
    messages: [{ role: "user" as const, content: message }],
    maxTokens: 100,
    responseSchema: TEST_RESPONSE_SCHEMA,
    bypassCache: true,
    dataClass: "public_market" as const,
    costPolicy: "free_only" as const,
    ...overrides,
  };
}

describe("AiGatewayService", () => {
  beforeEach(() => {
    clearProviderEnvironment();
    process.env.NODE_ENV = "test";
    process.env.AI_HTTP_RETRIES = "0";
    process.env.AI_MODEL_TIMEOUT_MS = "30000";
    process.env.AI_GATEWAY_DEADLINE_MS = "240000";
    process.env.AI_CATALOG_TIMEOUT_MS = "5000";
    process.env.AI_ALLOW_PAID_MODELS = "false";
    process.env.AI_COST_POLICY = "free_only";
    // Legacy real-clock unit tests assert instant concurrent dispatch without
    // pacing/ramp sleeps; dedicated R16 tests below explicitly enable both with fake clocks.
    process.env.AI_DISPATCH_PACING_ENABLED = "false";
    process.env.AI_CONCURRENCY_RAMP_ENABLED = "false";
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnvironment)) delete process.env[key];
    }
    Object.assign(process.env, originalEnvironment);
  });

  it("recovers AI runs orphaned by an API restart after the gateway deadline", async () => {
    const prisma = prismaMock();
    prisma.aiRun.updateMany.mockResolvedValue({ count: 64 });
    const gateway = new AiGatewayService(prisma as unknown as PrismaService);
    const now = new Date("2026-08-31T05:00:00.000Z");

    await expect(gateway.reconcileInterruptedRuns(now)).resolves.toEqual({
      count: 64,
    });
    expect(prisma.aiRun.updateMany).toHaveBeenCalledWith({
      where: {
        status: "running",
        startedAt: { lt: new Date("2026-08-31T04:55:00.000Z") },
      },
      data: {
        status: "failed",
        errorCode: "PROCESS_INTERRUPTED",
        errorMessage: "API 进程中断，已在启动时自动回收",
        completedAt: now,
      },
    });
  });

  it.each(providerCases)(
    "works when only $provider is configured",
    async (provider) => {
      if (provider.provider === "zhipu") {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-10-15T00:00:00.000Z"));
      }
      configure(provider, provider.provider === "megaseek" ? "free" : "promotion");
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          expect(init?.redirect).toBe("error");
          const url = String(input);
          if (url.includes("/models"))
            return Response.json({ data: [{ id: provider.model }] });
          return success(provider.model);
        }),
      );
      const { gateway } = service();

      const result = await gateway.executeJson(request(provider.provider));

      expect(result.provider).toBe(provider.provider);
      expect(result.model).toBe(provider.model);
    },
  );

  it("sends browser UA, omits response_format/thinking, and strips ```json fences for MegaSeek", async () => {
    configure(megaseekCase, "free");
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers["user-agent"]).toBe(MEGASEEK_BROWSER_USER_AGENT);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body.model).toBe(MEGASEEK_MODEL);
      expect(body.stream).toBe(false);
      expect(body).not.toHaveProperty("response_format");
      expect(body).not.toHaveProperty("thinking");
      expect(body).not.toHaveProperty("reasoning_effort");
      return Response.json({
        model: MEGASEEK_MODEL,
        choices: [
          {
            message: {
              content: '```json\n{"answerZh":"已剥离围栏"}\n```',
            },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { gateway, prisma } = service();

    const result = await gateway.executeJson(request("fenced json"));

    expect(result.provider).toBe("megaseek");
    expect(result.data).toEqual({ answerZh: "已剥离围栏" });
    expect(prisma.aiRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          quotaReservation: 150,
          inputTokens: 100,
          outputTokens: 50,
        }),
      }),
    );
  });

  it("degrades product_identification with images to text-only on MegaSeek without sending image_url", async () => {
    configure(megaseekCase, "free");
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ content: unknown }>;
      };
      expect(JSON.stringify(body)).not.toContain("image_url");
      expect(typeof body.messages[0]?.content).toBe("string");
      return success(MEGASEEK_MODEL, "纯文本识别完成");
    });
    vi.stubGlobal("fetch", fetchMock);
    const { gateway } = service();

    const result = await gateway.executeJson(
      request("带图商品识别", {
        task: "complex_analysis",
        purpose: "product_reading",
        imageUrls: ["https://images.example.test/item-1.jpg"],
      }),
    );

    expect(result.provider).toBe("megaseek");
    expect(result.data).toEqual({ answerZh: "纯文本识别完成" });
  });

  it("soft-fails image_analysis with AI_VISION_DEFERRED when only text-only MegaSeek is configured", async () => {
    configure(megaseekCase, "free");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { gateway } = service();

    const error = await gateway
      .executeJson(
        request("必须看图", {
          task: "image_analysis",
          purpose: "product_reading",
          imageUrls: ["https://images.example.test/item-1.jpg"],
        }),
      )
      .catch((value: unknown) => value);

    expect(
      (error as { getResponse(): Record<string, unknown> }).getResponse(),
    ).toMatchObject({
      code: "AI_VISION_DEFERRED",
      deferred: true,
      reason: "no_vision_provider",
      retryable: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("hard-blocks user_private data on MegaSeek even when MEGASEEK_PRIVATE_DATA_AUTHORIZED=true (K02)", async () => {
    configure(megaseekCase, "free");
    const fetchMock = vi.fn(async () => success(MEGASEEK_MODEL, "已授权"));
    vi.stubGlobal("fetch", fetchMock);
    const { gateway } = service();

    const blocked = await gateway
      .executeJson(request("私密数据", { dataClass: "user_private" }))
      .catch((value: unknown) => value);
    expect(
      (blocked as { getResponse(): Record<string, unknown> }).getResponse(),
    ).toMatchObject({
      code: "AI_GATEWAY_DATA_POLICY_BLOCKED",
      deferred: true,
      retryable: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();

    process.env.MEGASEEK_PRIVATE_DATA_AUTHORIZED = "true";
    const stillBlocked = await gateway
      .executeJson(request("私密数据", { dataClass: "user_private" }))
      .catch((value: unknown) => value);
    expect(
      (stillBlocked as { getResponse(): Record<string, unknown> }).getResponse(),
    ).toMatchObject({
      code: "AI_GATEWAY_DATA_POLICY_BLOCKED",
      deferred: true,
      retryable: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retries HTTP 429 once after backoff on MegaSeek and succeeds on recovery", async () => {
    configure(megaseekCase, "free");
    process.env.AI_429_RETRY_DELAY_MS = "10";
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "60" },
        }),
      )
      .mockResolvedValueOnce(success(MEGASEEK_MODEL, "429重试成功"));
    vi.stubGlobal("fetch", fetchMock);
    const { gateway } = service();

    const result = await gateway.executeJson(request("retry-429"));

    expect(result.data).toEqual({ answerZh: "429重试成功" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries 5xx up to 2 times (3 attempts total) on MegaSeek before soft-failing", async () => {
    configure(megaseekCase, "free");
    delete process.env.AI_HTTP_RETRIES; // default 2 retries
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ error: "bad gateway" }, { status: 502 }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const { gateway } = service();

    const error = await gateway
      .executeJson(request("retry-5xx"))
      .catch((value: unknown) => value);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(
      (error as { getResponse(): { code: string } }).getResponse().code,
    ).toBe("AI_GATEWAY_UNAVAILABLE");
  });

  it("slows background at 80% quota, stops background at 95% while keeping realtime active, and auto-recovers after UTC reset", async () => {
    configure(megaseekCase, "free");
    const prisma = prismaMock();
    // 1) 80% daily quota: degraded mode (background slows down, does NOT hard-stop)
    prisma.aiRun.aggregate.mockResolvedValue({
      _sum: { quotaReservation: 80_000_000 },
    });
    const fetchMock = vi.fn(async () => success(MEGASEEK_MODEL, "正常响应"));
    vi.stubGlobal("fetch", fetchMock);
    const { gateway } = service(prisma);

    const degradedBg = await gateway.executeJson(
      request("background at 80%", {
        task: "translation",
        priority: "background",
      }),
    );
    expect(degradedBg.provider).toBe("megaseek");
    expect(gateway.tokenBucketSnapshot().quotaState).toBe("degraded");
    expect(gateway.tokenBucketSnapshot().effectiveBackgroundRpm).toBe(3);

    // 2) 95% daily quota: background stops cleanly with AI_BACKGROUND_QUOTA_STOPPED
    prisma.aiProviderState.updateMany.mockClear();
    prisma.aiRun.aggregate.mockResolvedValue({
      _sum: { quotaReservation: 95_000_000 },
    });
    const bgStopped = await gateway
      .executeJson(
        request("background at 95%", {
          task: "translation",
          priority: "background",
        }),
      )
      .catch((value: unknown) => value);

    expect(
      (bgStopped as { getResponse(): Record<string, unknown> }).getResponse(),
    ).toMatchObject({
      code: "AI_BACKGROUND_QUOTA_STOPPED",
      deferred: true,
    });
    // Provider must NOT be placed in cooldown by background quota stop.
    expect(prisma.aiProviderState.updateMany).not.toHaveBeenCalled();

    // Realtime chat and high-priority seller analysis still run cleanly in the reserved 5%!
    const chatResult = await gateway.executeJson(
      request("realtime chat", { task: "assistant_chat" }),
    );
    expect(chatResult.provider).toBe("megaseek");
    const sellerResult = await gateway.executeJson(
      request("high priority seller", { task: "seller_analysis" }),
    );
    expect(sellerResult.provider).toBe("megaseek");

    // 3) UTC midnight reset: todayUsed drops to 0 and background automatically recovers!
    prisma.aiRun.aggregate.mockResolvedValue({
      _sum: { quotaReservation: 0 },
    });
    const recoveredBg = await gateway.executeJson(
      request("background after utc reset", {
        task: "translation",
        priority: "background",
      }),
    );
    expect(recoveredBg.provider).toBe("megaseek");
    expect(gateway.tokenBucketSnapshot().quotaState).toBe("normal");
  });

  it("reserves 1 of 3 MegaSeek concurrency slots for realtime even when background is saturated", async () => {
    configure(megaseekCase, "free");
    process.env.BACKGROUND_AI_MAX_CONCURRENCY = "2";
    const resolvers: Array<() => void> = [];
    const started: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: Array<{ content?: string }>;
        };
        const label = body.messages?.[0]?.content ?? "unknown";
        started.push(label);
        return new Promise<Response>((resolve) => {
          resolvers.push(() => resolve(success(MEGASEEK_MODEL, `done:${label}`)));
        });
      }),
    );
    const { gateway } = service();

    // Start 3 background requests -> only 2 may run concurrently (leaving 1 slot for realtime!)
    const bg1 = gateway.executeJson(
      request("bg-1", { task: "classification", priority: "background" }),
    );
    const bg2 = gateway.executeJson(
      request("bg-2", { task: "classification", priority: "background" }),
    );
    const bg3 = gateway.executeJson(
      request("bg-3", { task: "classification", priority: "background" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(started).toEqual(["bg-1", "bg-2"]);

    // Realtime chat arrives and IMMEDIATELY acquires the 3rd slot ahead of bg-3!
    const rt = gateway.executeJson(
      request("rt-chat", { task: "assistant_chat", priority: "realtime" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(started).toEqual(["bg-1", "bg-2", "rt-chat"]);

    while (resolvers.length || started.length < 4) {
      resolvers.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    await Promise.all([bg1, bg2, bg3, rt]);
    expect(started).toEqual(["bg-1", "bg-2", "rt-chat", "bg-3"]);
  });

  it("reports MegaSeek UTC daily status, per-task usage, projection, and token bucket in resourceStatus()", async () => {
    configure(megaseekCase, "free");
    const prisma = {
      ...prismaMock(),
      aiRun: {
        ...prismaMock().aiRun,
        aggregate: vi.fn().mockResolvedValue({
          _sum: { quotaReservation: 25_000_000 },
        }),
        groupBy: vi.fn().mockResolvedValue([
          {
            task: "translation",
            _sum: {
              quotaReservation: 15_000_000,
              inputTokens: 9_000_000,
              outputTokens: 6_000_000,
            },
            _count: { _all: 1200 },
          },
          {
            task: "assistant_chat",
            _sum: {
              quotaReservation: 10_000_000,
              inputTokens: 7_000_000,
              outputTokens: 3_000_000,
            },
            _count: { _all: 200 },
          },
        ]),
      },
    };
    const { gateway } = service(prisma as never);

    const status = await gateway.resourceStatus();
    expect(status).toMatchObject({
      provider: "megaseek",
      group: "megaseek-daily",
      dailyTokenLimit: 100_000_000,
      todayTokens: 25_000_000,
      remainingDailyBudget: 75_000_000,
      expiresAt: null,
      quotaState: "normal",
      backgroundDegraded: false,
      backgroundStopped: false,
      available: true,
      todayTokensByTask: {
        translation: {
          tokens: 15_000_000,
          inputTokens: 9_000_000,
          outputTokens: 6_000_000,
          requests: 1200,
        },
        assistant_chat: {
          tokens: 10_000_000,
          inputTokens: 7_000_000,
          outputTokens: 3_000_000,
          requests: 200,
        },
      },
    });
    expect("projectedDailyTokens" in status && status.projectedDailyTokens).toBeGreaterThanOrEqual(
      25_000_000,
    );
    expect("tokenBucket" in status && status.tokenBucket.hardRpmLimit).toBe(10);
  });

  it("allows up to 3 concurrent requests on MegaSeek", async () => {
    configure(megaseekCase, "free");
    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: Array<() => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            resolvers.push(() => {
              inFlight -= 1;
              resolve(success(MEGASEEK_MODEL, "并发完成"));
            });
          }),
      ),
    );
    const { gateway } = service();

    const p1 = gateway.executeJson(request("c1"));
    const p2 = gateway.executeJson(request("c2"));
    const p3 = gateway.executeJson(request("c3"));
    const p4 = gateway.executeJson(request("c4"));

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(maxInFlight).toBe(3);
    expect(resolvers).toHaveLength(3);

    while (resolvers.length) {
      resolvers.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const results = await Promise.all([p1, p2, p3, p4]);
    expect(results).toHaveLength(4);
    expect(maxInFlight).toBe(3);
  });

  it("reports OUTPUT_SCHEMA_INVALID when every called model violates the contract", async () => {
    configure(megaseekCase, "free");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          model: MEGASEEK_MODEL,
          choices: [
            {
              message: {
                content: JSON.stringify({ answerZh: "invalid" }),
              },
            },
          ],
        }),
      ),
    );
    const { gateway, prisma } = service();

    const error = await gateway
      .executeJson(
        request("all schema invalid", {
          responseSchema: canonicalAnswerSchema("assistant.all-invalid", 1),
          bypassCache: false,
        }),
      )
      .catch((value: unknown) => value);
    const response = (
      error as {
        getResponse(): { attempts: Array<{ code: string }> };
      }
    ).getResponse();

    expect(response.attempts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "OUTPUT_SCHEMA_INVALID" }),
      ]),
    );
    expect(prisma.aiCache.upsert).not.toHaveBeenCalled();
  });

  it("stops on a validator fault without persisting provider output", async () => {
    const providerOutputMarker = "provider-output-must-not-leak";
    configure(megaseekCase, "free");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          model: MEGASEEK_MODEL,
          choices: [
            {
              message: {
                content: JSON.stringify({ answerZh: providerOutputMarker }),
              },
            },
          ],
        }),
      ),
    );
    const throwingSchema = recordResponseSchema(
      "assistant.throwing-validator",
      1,
      () => {
        throw new Error("validator internals");
      },
    );
    const { gateway, prisma } = service();

    const error = await gateway
      .executeJson(
        request("validator fault", {
          responseSchema: throwingSchema,
          bypassCache: false,
        }),
      )
      .catch((value: unknown) => value);
    const response = (
      error as {
        getResponse(): { attempts: Array<{ code: string }> };
      }
    ).getResponse();

    expect(response.attempts).toEqual([
      expect.objectContaining({ code: "RESPONSE_VALIDATOR_ERROR" }),
    ]);
    expect(prisma.aiCache.upsert).not.toHaveBeenCalled();
    expect(JSON.stringify(prisma.aiRun.update.mock.calls)).not.toContain(
      providerOutputMarker,
    );
    expect(prisma.aiRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          errorCode: "RESPONSE_VALIDATOR_ERROR",
          errorMessage: "服务端响应校验器执行失败",
        }),
      }),
    );
  });

  it("serves a valid public cache while its provider is cooling down", async () => {
    configure(megaseekCase, "free");
    const rows = new Map<string, Record<string, unknown>>();
    const prisma = prismaMock();
    prisma.aiCache.findUnique.mockImplementation(
      async ({ where }: { where: { key: string } }) =>
        rows.get(where.key) ?? null,
    );
    prisma.aiCache.upsert.mockImplementation(
      async ({ where, create }: { where: { key: string }; create: object }) => {
        rows.set(where.key, create as Record<string, unknown>);
        return create;
      },
    );
    let providerCooling = false;
    prisma.aiProviderState.findUnique.mockImplementation(async () =>
      providerCooling
        ? {
            cooldownUntil: new Date(Date.now() + 10 * 60_000),
            lastErrorCode: "MODEL_NOT_AVAILABLE",
          }
        : null,
    );
    let chatCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        chatCalls += 1;
        return Response.json({
          model: MEGASEEK_MODEL,
          choices: [
            {
              message: {
                content: JSON.stringify({
                  answerZh: "缓存可用",
                  confidence: 0.8,
                }),
              },
            },
          ],
        });
      }),
    );
    const gateway = new AiGatewayService(prisma as unknown as PrismaService);
    const input = request("cached provider cooldown", {
      responseSchema: canonicalAnswerSchema("assistant.cooldown-cache", 1),
      bypassCache: false,
    });

    await gateway.executeJson(input);
    providerCooling = true;
    const cached = await gateway.executeJson(input);

    expect(cached).toMatchObject({
      data: { answerZh: "缓存可用" },
      cached: true,
    });
    expect(chatCalls).toBe(1);
  });

  it("classifies ordinary network failures without persisting their message", async () => {
    const sensitiveText = "synthetic-secret-must-never-be-persisted";
    configure(megaseekCase, "free");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error(`socket failed with ${sensitiveText}`);
      }),
    );
    const { gateway, prisma } = service();

    const error = await gateway
      .executeJson(request("network-redaction"))
      .catch((value: unknown) => value);
    const response = (
      error as { getResponse(): Record<string, unknown> }
    ).getResponse();
    const serialized = JSON.stringify({
      response,
      updates: prisma.aiRun.update.mock.calls,
    });

    expect(prisma.aiRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          errorCode: "NETWORK",
          errorMessage: "模型服务网络请求失败",
        }),
      }),
    );
    expect(serialized).not.toContain(sensitiveText);
  });

  it("puts a 503 provider outage into a long circuit cooldown", async () => {
    configure(megaseekCase, "free");
    process.env.AI_PROVIDER_5XX_COOLDOWN_MS = "900000";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ error: "service unavailable" }, { status: 503 }),
      ),
    );
    const { gateway, prisma } = service();
    const startedAt = Date.now();

    await gateway.executeJson(request("provider-503")).catch(() => undefined);

    const failure = prisma.aiProviderState.updateMany.mock.calls.find(
      ([input]) => input.data?.lastErrorCode === "PROVIDER_ERROR",
    )?.[0];
    expect(failure?.data.cooldownUntil).toBeInstanceOf(Date);
    expect(failure?.data.cooldownUntil.getTime()).toBeGreaterThanOrEqual(
      startedAt + 899_000,
    );
  });

  it("retains both failures when another request creates each health-state row first", async () => {
    configure(megaseekCase, "free");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ error: "service unavailable" }, { status: 503 }),
      ),
    );
    type FailureState = Record<string, unknown> & {
      consecutiveFailures: number;
    };
    let providerState: FailureState | null = null;
    let modelState: FailureState | null = null;
    const updateState = (
      current: FailureState | null,
      data: Record<string, unknown> & {
        consecutiveFailures?: { increment?: number };
      },
    ) => ({
      ...(current ?? {}),
      ...data,
      consecutiveFailures:
        (current?.consecutiveFailures ?? 0) +
        Number(data.consecutiveFailures?.increment ?? 0),
    });
    const prisma = prismaMock();
    prisma.aiProviderState.findUnique.mockImplementation(
      async () => providerState,
    );
    prisma.aiProviderState.updateMany.mockImplementation(async (input) => {
      if (!providerState) return { count: 0 };
      providerState = updateState(providerState, input.data);
      return { count: 1 };
    });
    prisma.aiProviderState.create.mockImplementation(async (input) => {
      providerState = input.data as FailureState;
      throw { code: "P2002" };
    });
    prisma.aiModelState.findUnique.mockImplementation(async () => modelState);
    prisma.aiModelState.updateMany.mockImplementation(async (input) => {
      if (!modelState) return { count: 0 };
      modelState = updateState(modelState, input.data);
      return { count: 1 };
    });
    prisma.aiModelState.create.mockImplementation(async (input) => {
      modelState = input.data as FailureState;
      throw { code: "P2002" };
    });
    const { gateway } = service(prisma);

    const error = await gateway
      .executeJson(
        request("concurrent-state-create", { costPolicy: "free_only" }),
      )
      .catch((value: unknown) => value);

    expect(
      (error as { getResponse(): { code: string } }).getResponse().code,
    ).toBe("AI_GATEWAY_UNAVAILABLE");
    expect((providerState as FailureState | null)?.consecutiveFailures).toBe(2);
    expect((modelState as FailureState | null)?.consecutiveFailures).toBe(2);
    expect(prisma.aiProviderState.upsert).not.toHaveBeenCalled();
    expect(prisma.aiModelState.upsert).not.toHaveBeenCalled();
  });

  it("adds deterministic bounded jitter to short HTTP retry delays", () => {
    expect(httpRetryDelayMs(1, 0)).toBe(400);
    expect(httpRetryDelayMs(1, 0.5)).toBe(500);
    expect(httpRetryDelayMs(1, 1)).toBe(600);
    expect(httpRetryDelayMs(2, 0)).toBe(800);
    expect(httpRetryDelayMs(2, 1)).toBe(1_200);
    expect(httpRetryDelayMs(99, 99)).toBe(1_200);
  });

  it("keeps the absolute gateway deadline capped at 240 seconds", () => {
    process.env.AI_GATEWAY_DEADLINE_MS = "999999";
    const { gateway } = service();

    expect(
      (
        gateway as unknown as { gatewayDeadlineMs(): number }
      ).gatewayDeadlineMs(),
    ).toBe(240_000);
  });

  it("recovers globalAdmission rateMultiplier & backgroundSlotPenalty on clean gateway successes after 429 and re-backs off on repeat 429", async () => {
    vi.useFakeTimers();
    const startMs = Date.UTC(2026, 11, 30, 3, 0, 0);
    vi.setSystemTime(startMs);
    configure(megaseekCase, "free");
    process.env.AI_429_RETRY_DELAY_MS = "100";
    process.env.AI_ADMISSION_CLEAN_WINDOW_MS = "10000";
    process.env.AI_ADMISSION_CLEAN_SUCCESSES_PER_STEP = "2";

    let should429 = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        should429
          ? Response.json(
              { error: { type: "rate_limit_error", message: "rate limit" } },
              { status: 429, headers: { "retry-after": "1" } },
            )
          : success(MEGASEEK_MODEL, "恢复成功"),
      ),
    );
    const { gateway } = service();

    // 1. Trigger 429 -> gateway retries once after 100ms, both hit 429 -> rateMultiplier drops to 0.64 and backgroundSlotPenalty=1
    const failedPromise = gateway
      .executeJson(request("trigger-429"))
      .catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(200);
    await failedPromise;
    expect(gateway.globalAdmission.effectiveLimits("normal", Date.now())).toMatchObject({
      rateMultiplier: 0.64,
      backgroundSlotPenalty: 1,
      backgroundMaxConcurrency: 1,
    });

    // 2. Upstream recovers: 2 clean windows of 2 successes each restore 0.64 -> 0.8 -> 1.0 & backgroundSlotPenalty=0
    should429 = false;
    await vi.advanceTimersByTimeAsync(11_000);
    await gateway.executeJson(request("clean-1a"));
    await gateway.executeJson(request("clean-1b"));
    expect(gateway.globalAdmission.effectiveLimits("normal", Date.now()).rateMultiplier).toBe(0.8);

    await vi.advanceTimersByTimeAsync(11_000);
    await gateway.executeJson(request("clean-2a"));
    await gateway.executeJson(request("clean-2b"));
    expect(gateway.globalAdmission.effectiveLimits("normal", Date.now())).toMatchObject({
      rateMultiplier: 1,
      totalRpmLimit: 9,
      backgroundRpmLimit: 8,
      backgroundSlotPenalty: 0,
      backgroundMaxConcurrency: 2,
    });

    // 3. Repeat 429 backs off again
    should429 = true;
    const secondFail = gateway
      .executeJson(request("repeat-429"))
      .catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(200);
    await secondFail;
    expect(gateway.globalAdmission.effectiveLimits("normal", Date.now()).rateMultiplier).toBeLessThan(1);
    expect(gateway.globalAdmission.effectiveLimits("normal", Date.now()).backgroundSlotPenalty).toBe(1);
  });

  it("reports unified backgroundMaxConcurrency across policy, switches, admission, and baseline while keeping sprintDisabled=true", async () => {
    configure(megaseekCase, "free");
    const { gateway } = service();

    const defaultStatus = await gateway.resourceStatus();
    expect(defaultStatus.provider).toBe("megaseek");
    if (defaultStatus.provider === "megaseek") {
      expect(defaultStatus.backgroundMaxConcurrency).toBe(2);
      expect(defaultStatus.switches.backgroundMaxConcurrency).toBe(2);
      expect(defaultStatus.admission.limits.backgroundMaxConcurrency).toBe(2);
      expect(defaultStatus.baseline.limits.backgroundMaxConcurrency).toBe(2);
      expect(defaultStatus.switches.sprintDisabled).toBe(true);
    }

    // Operator rollback via env BACKGROUND_AI_MAX_CONCURRENCY=1 aligns all four fields to 1
    process.env.BACKGROUND_AI_MAX_CONCURRENCY = "1";
    const { gateway: rolledBackGateway } = service();
    const rolledBackStatus = await rolledBackGateway.resourceStatus();
    if (rolledBackStatus.provider === "megaseek") {
      expect(rolledBackStatus.backgroundMaxConcurrency).toBe(1);
      expect(rolledBackStatus.switches.backgroundMaxConcurrency).toBe(1);
      expect(rolledBackStatus.admission.limits.backgroundMaxConcurrency).toBe(1);
      expect(rolledBackStatus.baseline.limits.backgroundMaxConcurrency).toBe(1);
    }
  });
});

describe("GatewayTokenBucket", () => {
  it("caps total traffic at 9/min, background at 7/min, and reserves 2/min for realtime", () => {
    const start = 1_000_000;
    const bucket = new GatewayTokenBucket(9, 7, 60_000, start);

    // Background can burst 7 requests, then must wait.
    for (let i = 0; i < 7; i += 1) {
      expect(bucket.tryAcquire("background", start)).toEqual({
        acquired: true,
      });
    }
    const bg8 = bucket.tryAcquire("background", start);
    expect(bg8.acquired).toBe(false);

    // Realtime still has 2 reserved tokens immediately available!
    expect(bucket.tryAcquire("realtime", start)).toEqual({ acquired: true });
    expect(bucket.tryAcquire("realtime", start)).toEqual({ acquired: true });
    const rt3 = bucket.tryAcquire("realtime", start);
    expect(rt3.acquired).toBe(false);

    // After 60 seconds, full capacity refills.
    const later = start + 60_000;
    expect(bucket.snapshot(later)).toMatchObject({
      totalTokens: 9,
      backgroundTokens: 7,
    });
  });

  it("supports idle borrowing up to 9/min without ever exceeding the 10 RPM hard cap, yields to realtime, and enforces 80%/95% limits", () => {
    const start = 10_000_000;
    const bucket = new GatewayTokenBucket(9.5, 7, 60_000, start, {
      idleBorrowEnabled: true,
      realtimeIdleWindowMs: 30_000,
      idleRealtimeReserve: 1,
      degradedBackgroundCapacity: 3,
      hardRpmLimit: 10,
    });

    // Simulate 3 minutes of aggressive background + realtime traffic and verify
    // no rolling 60-second window ever exceeds 10 total or 9 background requests.
    const dispatches: Array<{ at: number; priority: "realtime" | "background" }> = [];
    for (let sec = 0; sec < 180; sec += 1) {
      const t = start + sec * 1_000;
      if (sec === 20 || sec === 95) {
        const rt = bucket.tryAcquire("realtime", t, "normal");
        expect(rt).toEqual({ acquired: true });
        dispatches.push({ at: t, priority: "realtime" });
      }
      const bg = bucket.tryAcquire("background", t, "normal");
      if (bg.acquired) {
        dispatches.push({ at: t, priority: "background" });
      }
      const windowAll = dispatches.filter((d) => d.at > t - 60_000);
      const windowBg = windowAll.filter((d) => d.priority === "background");
      expect(windowAll.length).toBeLessThanOrEqual(10);
      expect(windowBg.length).toBeLessThanOrEqual(9);
    }

    // Idle borrowing must yield > 7 background reqs in an idle 60s window (approaching 9/min).
    const idleMinuteBg = dispatches.filter(
      (d) =>
        d.priority === "background" &&
        d.at >= start + 120_000 &&
        d.at < start + 180_000,
    );
    expect(idleMinuteBg.length).toBeGreaterThanOrEqual(8);
    expect(idleMinuteBg.length).toBeLessThanOrEqual(9);

    // At 80% degraded state: background is strictly capped at 3 req/min.
    const degradedStart = start + 300_000;
    let degradedCount = 0;
    for (let sec = 0; sec < 60; sec += 1) {
      if (bucket.tryAcquire("background", degradedStart + sec * 1_000, "degraded").acquired) {
        degradedCount += 1;
      }
    }
    expect(degradedCount).toBe(3);
    expect(bucket.snapshot(degradedStart, "degraded").effectiveBackgroundRpm).toBe(3);

    // At 95% stopped state: background acquires 0, realtime still acquires immediately.
    const stoppedStart = start + 400_000;
    expect(bucket.tryAcquire("background", stoppedStart, "stopped").acquired).toBe(false);
    expect(bucket.tryAcquire("realtime", stoppedStart, "stopped")).toEqual({
      acquired: true,
    });
  });

  it("maps realtime, high, and background request priorities correctly", () => {
    expect(resolveRequestPriority({ task: "assistant_chat" })).toBe("realtime");
    expect(resolveRequestPriority({ task: "complex_analysis" })).toBe(
      "realtime",
    );
    expect(resolveRequestPriority({ task: "translation" })).toBe("realtime");
    expect(
      resolveRequestPriority({ task: "translation", priority: "background" }),
    ).toBe("background");
    expect(resolveRequestPriority({ task: "seller_analysis" })).toBe("high");
    expect(resolveRequestPriority({ task: "bundle_negotiation" })).toBe("high");
    expect(resolveRequestPriority({ task: "bulk_filter" })).toBe("background");
    expect(resolveRequestPriority({ task: "classification" })).toBe(
      "background",
    );
  });
});

describe("AI task timeout budgets", () => {
  it("gives complete background translation and batch analysis tasks generous time without slowing public chat fallback", () => {
    delete process.env.AI_BACKGROUND_MODEL_TIMEOUT_MS;
    process.env.AI_MODEL_TIMEOUT_MS = "30000";

    expect(modelTimeoutForTask("translation")).toBe(45_000);
    expect(modelTimeoutForTask("classification")).toBe(90_000);
    expect(modelTimeoutForTask("bulk_filter")).toBe(90_000);
    expect(modelTimeoutForTask("cross_validation")).toBe(90_000);
    expect(modelTimeoutForTask("market_analysis")).toBe(90_000);
    expect(modelTimeoutForTask("assistant_chat")).toBe(30_000);

    process.env.AI_BACKGROUND_MODEL_TIMEOUT_MS = "110000";
    expect(modelTimeoutForTask("classification")).toBe(110_000);
    expect(modelTimeoutForTask("market_analysis")).toBe(110_000);
    expect(modelTimeoutForTask("assistant_chat")).toBe(30_000);
  });

  it("R4: does not place the sole primary model into cooldown on per-request INVALID_JSON truncation", async () => {
    configure(megaseekCase, "free");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          model: "deepseek-v4.1-flash",
          choices: [{ message: { content: '{"items":[{"itemId":"1"' } }],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        }),
      ),
    );
    const { gateway, prisma } = service();

    const err = await gateway
      .executeJson(request("truncated-json-no-cooldown"))
      .catch((value: unknown) => value);
    const response = (
      err as { getResponse(): { attempts?: Array<{ code: string; message?: string }> } }
    ).getResponse();
    expect(response.attempts?.[0]).toMatchObject({
      code: "INVALID_JSON",
    });
    expect(response.attempts?.[0]?.message).toContain("TRUNCATED_JSON");

    const modelUpdate = prisma.aiModelState.updateMany.mock.calls.find(
      ([input]) => input.data?.lastErrorCode === "INVALID_JSON",
    )?.[0];
    expect(modelUpdate?.data.cooldownUntil).toBeUndefined();
  });

  it("R6: clears quotaReservation to 0 on non-billed/pre-dispatch failures and bounds uncertain timeout holds", async () => {
    configure(megaseekCase, "free");
    // 1) HTTP 400 non-billed failure -> quotaReservation must be cleared to 0
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('{"error":{"message":"bad request"}}', { status: 400 })),
    );
    const { gateway, prisma } = service();
    await expect(
      gateway.executeJson({
        ...request("non-billed-400"),
        priority: "background",
      }),
    ).rejects.toThrow();

    const failedUpdate400 = prisma.aiRun.update.mock.calls.find(
      ([arg]) => arg.data?.status === "failed",
    )?.[0];
    expect(failedUpdate400?.data.quotaReservation).toBe(0);

    // 2) Background TIMEOUT -> skips identical in-gateway retries (only 1 fetch attempt)
    // and saves bounded uncertain hold (smaller than raw 3x UTF-8 reservation)
    const longJpText = "仮面ライダー変身ベルト".repeat(600); // 6,600 JP chars = 19,800 UTF-8 bytes
    const fetchTimeout = vi.fn(async () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    });
    vi.stubGlobal("fetch", fetchTimeout);
    const { gateway: gw2, prisma: prisma2 } = service();
    await expect(
      gw2.executeJson({
        task: "classification",
        priority: "background",
        dataClass: "public_market",
        costPolicy: "free_only",
        maxTokens: 16_384,
        messages: [{ role: "user", content: longJpText }],
        responseSchema: TEST_RESPONSE_SCHEMA,
      }),
    ).rejects.toThrow();

    expect(fetchTimeout).toHaveBeenCalledTimes(1);
    const reserveCall = prisma2.aiRun.update.mock.calls.find(
      ([arg]) => arg.data?.quotaGroup === "megaseek-daily",
    )?.[0];
    const timeoutUpdate = prisma2.aiRun.update.mock.calls.find(
      ([arg]) => arg.data?.status === "failed",
    )?.[0];
    expect(timeoutUpdate?.data.quotaReservation).toBeGreaterThan(0);
    expect(timeoutUpdate?.data.quotaReservation).toBeLessThan(
      reserveCall?.data.quotaReservation,
    );
  });

  it("R6: excludes expired Zhipu from MegaSeek background/fallback path (no FREE_RESOURCE_EXPIRED)", async () => {
    configure(megaseekCase, "free");
    configure(zhipuCase, "promotion");
    process.env.AI_PROVIDER_ORDER = "megaseek,zhipu";
    process.env.ZHIPU_FREE_RESOURCE_EXPIRES_AT = "2026-11-09T00:00:00Z";

    const fetchMock = vi.fn(async (url: string) => {
      expect(String(url)).toContain("megaseek.dev");
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    });
    vi.stubGlobal("fetch", fetchMock);
    const { gateway } = service();

    const err = await gateway
      .executeJson({
        ...request("no-expired-zhipu-fallback"),
        task: "classification",
        priority: "background",
      })
      .catch((v: unknown) => v);
    const resp = (
      err as { getResponse(): { attempts?: Array<{ provider: string; code: string }> } }
    ).getResponse();
    expect(resp.attempts?.every((a) => a.provider === "megaseek")).toBe(true);
    expect(resp.attempts?.some((a) => a.code === "FREE_RESOURCE_EXPIRED")).toBe(false);
  });

  it("R6: separates settled vs uncertain tokens in resourceStatus() and syncs quotaLedger accurately", async () => {
    configure(megaseekCase, "free");
    const prisma = {
      ...prismaMock(),
      aiRun: {
        ...prismaMock().aiRun,
        aggregate: vi.fn().mockResolvedValue({
          _sum: { quotaReservation: 1_500_000 },
        }),
        groupBy: vi
          .fn()
          .mockResolvedValueOnce([
            {
              task: "classification",
              status: "succeeded",
              _sum: { quotaReservation: 350_000, inputTokens: 200_000, outputTokens: 150_000 },
              _count: { _all: 20 },
            },
            {
              task: "classification",
              status: "failed",
              _sum: { quotaReservation: 1_150_000, inputTokens: 0, outputTokens: 0 },
              _count: { _all: 30 },
            },
          ])
          .mockResolvedValueOnce([
            {
              status: "succeeded",
              _sum: { quotaReservation: 150_000, inputTokens: 90_000, outputTokens: 60_000 },
              _count: { _all: 10 },
            },
          ])
          .mockResolvedValueOnce([
            { errorCode: "TIMEOUT", _count: { _all: 25 } },
            { errorCode: "RATE_LIMIT", _count: { _all: 5 } },
          ]),
      },
    };
    const { gateway } = service(prisma as never);
    const status = (await gateway.resourceStatus()) as Record<string, unknown>;
    expect(status.todaySettledTokens).toBe(350_000);
    expect(status.todayUncertainTokens).toBe(1_150_000);
    expect(status.todayReservedTokens).toBe(0);
    expect(status.todayUpstreamAttempts).toBe(50);
    expect(status.todaySucceededRequests).toBe(20);
    expect(status.todayFailedRequests).toBe(30);
    expect(status.todayTimeoutRequests).toBe(25);
    expect(status.todayRateLimit429Requests).toBe(5);
    expect(status.todaySuccessRate).toBe(0.4);
    expect(status.todayTimeoutRate).toBe(0.5);
    expect(status.todayRateLimit429Rate).toBe(0.1);
    expect(status.recentHourSettledTokens).toBe(150_000);
    expect(typeof status.todaySettledTokensPerHour).toBe("number");
    expect(typeof status.projectedSettledDailyTokens).toBe("number");
    expect(status.uncertainToSettledRatio).toBeCloseTo(1_150_000 / 350_000, 3);
    const dashboards = status.dashboards as {
      utilizationAndStability: { verifiedDailyTokens: number };
    };
    expect(dashboards.utilizationAndStability.verifiedDailyTokens).toBe(350_000);
    const ledger = status.ledger as { settledTokens: number; uncertainTokens: number };
    expect(ledger.settledTokens).toBe(350_000);
    expect(ledger.uncertainTokens).toBe(1_150_000);
  });

  it("R7: raises background timeout ceiling to 180s (env-configurable up to 240s)", () => {
    process.env.AI_BACKGROUND_MODEL_TIMEOUT_MS = "165000";
    delete process.env.AI_BACKGROUND_MODEL_TIMEOUT_CEILING_MS;
    expect(modelTimeoutForTask("classification")).toBe(165_000);
    expect(modelTimeoutForTask("bulk_filter")).toBe(165_000);

    process.env.AI_BACKGROUND_MODEL_TIMEOUT_MS = "220000";
    expect(modelTimeoutForTask("classification")).toBe(180_000);

    process.env.AI_BACKGROUND_MODEL_TIMEOUT_CEILING_MS = "210000";
    expect(modelTimeoutForTask("classification")).toBe(210_000);
    delete process.env.AI_BACKGROUND_MODEL_TIMEOUT_CEILING_MS;
  });

  it("R7: passes bounded uncertainTokens to quotaLedger on TIMEOUT and reconciles aged uncertain holds cleanly", async () => {
    configure(megaseekCase, "free");
    const longAsciiJson = JSON.stringify({
      items: Array.from({ length: 6 }, (_, i) => ({
        itemId: `item-${i}`,
        titleRaw: "仮面ライダー CSM ファイズギア",
        descriptionRaw: "status ok ".repeat(60),
      })),
    });
    const fetchTimeout = vi.fn(async () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    });
    vi.stubGlobal("fetch", fetchTimeout);
    const { gateway, prisma } = service();
    await expect(
      gateway.executeJson({
        task: "classification",
        priority: "background",
        dataClass: "public_market",
        costPolicy: "free_only",
        maxTokens: 7_168,
        messages: [{ role: "user", content: longAsciiJson }],
        responseSchema: TEST_RESPONSE_SCHEMA,
      }),
    ).rejects.toThrow();

    const failedUpdate = prisma.aiRun.update.mock.calls.find(
      ([arg]) => arg.data?.status === "failed",
    )?.[0];
    const boundedHold = Number(failedUpdate?.data.quotaReservation ?? 0);
    // In-memory quotaLedger must match the bounded hold, NOT the raw UTF-8 pre-reservation.
    expect(gateway.quotaLedger.snapshot().uncertainTokens).toBe(boundedHold);
    expect(boundedHold).toBeLessThan(8_000);

    // Reconcile aged uncertain runs: TIMEOUT settles 35% + releases 65%; PROCESS_INTERRUPTED (<2s) releases to 0.
    const updates: Array<{ id: string; data: Record<string, unknown> }> = [];
    const reconcilePrisma = {
      ...prismaMock(),
      aiRun: {
        ...prismaMock().aiRun,
        findMany: vi.fn().mockResolvedValue([
          { id: "aged-timeout", errorCode: "TIMEOUT", latencyMs: 90_000, quotaReservation: 10_000 },
          { id: "aged-interrupt", errorCode: "PROCESS_INTERRUPTED", latencyMs: 500, quotaReservation: 20_000 },
        ]),
        update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
          updates.push({ id: args.where.id, data: args.data });
          return {};
        }),
      },
    };
    const { gateway: gwReconcile } = service(reconcilePrisma as never);
    const rec = await gwReconcile.reconcileAgedUncertainRuns(
      new Date("2026-12-30T12:00:00.000Z"),
      { force: true },
    );
    expect(rec).toEqual({
      reconciledCount: 2,
      releasedTokens: 26_500,
      settledEstimatedTokens: 3_500,
    });
    expect(updates).toEqual([
      {
        id: "aged-timeout",
        data: { quotaReservation: 3_500, inputTokens: 3_500, outputTokens: 0 },
      },
      {
        id: "aged-interrupt",
        data: { quotaReservation: 0 },
      },
    ]);

    // Authoritative DB sync shrinks in-memory uncertainTokens when DB holds were reconciled
    gwReconcile.quotaLedger.syncFromDatabase({
      utcDay: "2026-12-30",
      settledTokens: 10_000,
      uncertainTokens: 50_000,
    });
    expect(
      gwReconcile.quotaLedger.snapshot({ now: new Date("2026-12-30T12:00:00.000Z") }).uncertainTokens,
    ).toBe(50_000);
    gwReconcile.quotaLedger.syncFromDatabase({
      utcDay: "2026-12-30",
      settledTokens: 13_500,
      uncertainTokens: 0,
      authoritativeUncertain: true,
    });
    expect(
      gwReconcile.quotaLedger.snapshot({ now: new Date("2026-12-30T12:00:00.000Z") }).uncertainTokens,
    ).toBe(0);
  });

  it("R7: baselineStatus() exposes real 7d recommendation telemetry baseline alongside 24h funnel", async () => {
    configure(megaseekCase, "free");
    const prisma = {
      ...prismaMock(),
      recommendationTelemetryEvent: {
        findMany: vi.fn().mockResolvedValue([
          {
            eventType: "impression",
            surface: "search_result",
            board: "all",
            itemId: "item-1",
            physicalUnitGroupId: null,
            accountId: "wang",
            rejectReason: null,
            reviewDurationMs: null,
            searchExperimentId: null,
            rankPosition: 1,
            createdAt: new Date("2026-12-30T09:00:00Z"),
          },
          {
            eventType: "click",
            surface: "search_result",
            board: "all",
            itemId: "item-1",
            physicalUnitGroupId: null,
            accountId: "wang",
            rejectReason: null,
            reviewDurationMs: null,
            searchExperimentId: null,
            rankPosition: 1,
            createdAt: new Date("2026-12-30T09:01:00Z"),
          },
        ]),
      },
    };
    const { gateway } = service(prisma as never);
    const snap = await gateway.baselineStatus(new Date("2026-12-30T10:00:00Z"));
    expect(snap.telemetry.impressions).toBe(1);
    expect(snap.telemetry.clicks).toBe(1);
    expect(snap.telemetry.ctr).toBe(1);
    expect(snap.baseline.limits.batchSizes.fillerBackfill).toBe(14);
    expect(snap.baseline.limits.batchSizes.fillerDeepAnalysis).toBe(14);
    expect(snap.baseline.limits.batchSizes.fillerDuplicateGroup).toBe(16);
    expect(snap.baseline.limits.backgroundModelTimeoutCeilingMs).toBe(180_000);
  });

  it("R9: resourceStatus() reports effectiveBgConcurrency, borrowedSlot, recentHourSettledRatePerDay, and true 15m 429 count independent of stale earlier-day 429s", async () => {
    vi.useFakeTimers();
    try {
      const start = new Date("2026-12-30T12:00:00.000Z");
      vi.setSystemTime(start);
      configure(megaseekCase, "free");

      const prisma = {
        ...prismaMock(),
        aiRun: {
          ...prismaMock().aiRun,
          aggregate: vi.fn().mockResolvedValue({
            _sum: { quotaReservation: 20_000_000 },
          }),
          groupBy: vi
            .fn()
            .mockImplementation(async (args?: { by?: string[] }) => {
              const by = args?.by ?? [];
              if (by.includes("task")) {
                return [
                  {
                    task: "classification",
                    status: "succeeded",
                    _sum: {
                      quotaReservation: 20_000_000,
                      inputTokens: 12_000_000,
                      outputTokens: 8_000_000,
                    },
                    _count: { _all: 2000 },
                  },
                ];
              }
              if (by.includes("status")) {
                return [
                  {
                    status: "succeeded",
                    _sum: {
                      quotaReservation: 2_600_000,
                      inputTokens: 1_500_000,
                      outputTokens: 1_100_000,
                    },
                    _count: { _all: 250 },
                  },
                ];
              }
              // Stale 5x RATE_LIMIT earlier today (hours ago)
              return [{ errorCode: "RATE_LIMIT", _count: { _all: 5 } }];
            }),
          count: vi.fn().mockResolvedValue(0),
          findFirst: vi.fn().mockResolvedValue(null),
        },
      };

      const { gateway } = service(prisma as never);
      // Advance 61s with no realtime and 0 recent-15m 429s -> borrows 3rd slot!
      vi.advanceTimersByTime(61_000);
      const status = await gateway.resourceStatus();
      expect(status.provider).toBe("megaseek");
      if (status.provider === "megaseek") {
        expect(status.backgroundRpmLimit).toBe(8);
        expect(status.backgroundMaxConcurrency).toBe(2);
        expect(status.effectiveBgConcurrency).toBe(3);
        expect(status.borrowedSlot).toBe(true);
        expect(status.borrowBlockedReason).toBeNull();
        expect(status.admission.limits.effectiveBgConcurrency).toBe(3);
        expect(status.admission.limits.borrowedSlot).toBe(true);
        // 2,600,000 settled in last 1h -> * 24 = 62,400,000/day
        expect(status.recentHourSettledTokens).toBe(2_600_000);
        expect(status.recentHourSettledRatePerDay).toBe(62_400_000);
        // Stale earlier-day 429s remain in todayRateLimit429Requests=5, while 15m window is 0
        expect(status.todayRateLimit429Requests).toBe(5);
        expect(status.recent15mRateLimit429Requests).toBe(0);
        expect(status.sprintGate.blockers).not.toContain("burst_429_rate_limit");
      }

      // If DB reports a recent RATE_LIMIT within 15m (e.g. from before restart), borrowing pauses!
      prisma.aiRun.count.mockResolvedValue(2);
      prisma.aiRun.findFirst.mockResolvedValue({
        startedAt: new Date(Date.now() - 2 * 60_000),
      });
      const afterRecent429 = await gateway.resourceStatus();
      if (afterRecent429.provider === "megaseek") {
        expect(afterRecent429.recent15mRateLimit429Requests).toBe(2);
        expect(afterRecent429.effectiveBgConcurrency).toBe(2);
        expect(afterRecent429.borrowedSlot).toBe(false);
        expect(afterRecent429.borrowBlockedReason).toBe("recent_rate_limit_429");
        expect(afterRecent429.sprintGate.blockers).toContain("burst_429_rate_limit");
      }

      // Env rollback AI_IDLE_SLOT_BORROW_ENABLED=false + AI_BACKGROUND_RPM_LIMIT=7
      process.env.AI_IDLE_SLOT_BORROW_ENABLED = "false";
      process.env.AI_BACKGROUND_RPM_LIMIT = "7";
      const rolledBack = await gateway.resourceStatus();
      if (rolledBack.provider === "megaseek") {
        expect(rolledBack.backgroundRpmLimit).toBe(7);
        expect(rolledBack.admission.limits.backgroundRpmLimit).toBe(7);
        expect(rolledBack.effectiveBgConcurrency).toBe(2);
        expect(rolledBack.borrowedSlot).toBe(false);
        expect(rolledBack.borrowBlockedReason).toBe("disabled");
        // R10: slotUtilization15m is exposed both top-level and inside admission
        expect(rolledBack.slotUtilization15m).toBeDefined();
        expect(rolledBack.slotUtilization15m).toEqual(
          rolledBack.admission.slotUtilization15m,
        );
        expect(rolledBack.slotUtilization15m.windowSeconds).toBe(900);
      }

      // R10: lightweight fillerQuotaSnapshot caches for 5s and avoids full resourceStatus queries
      prisma.aiRun.aggregate.mockClear();
      const snap1 = await gateway.fillerQuotaSnapshot(new Date());
      const snap2 = await gateway.fillerQuotaSnapshot(new Date());
      expect(snap1.quotaState).toBe("normal");
      expect(snap2.quotaState).toBe("normal");
      expect(prisma.aiRun.aggregate).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("R11: clamps per-tier model timeout overrides to background/realtime ceilings and tags finish_reason=length empty responses", async () => {
    expect(resolveModelTimeoutMs("classification", 150_000, {})).toBe(150_000);
    expect(resolveModelTimeoutMs("bulk_filter", 180_000, {})).toBe(180_000);
    expect(resolveModelTimeoutMs("cross_validation", 300_000, {})).toBe(180_000);
    expect(resolveModelTimeoutMs("assistant_chat", 150_000, {})).toBe(30_000);
    expect(
      resolveModelTimeoutMs("classification", 200_000, {
        AI_BACKGROUND_MODEL_TIMEOUT_CEILING_MS: "160000",
      }),
    ).toBe(160_000);

    configure(megaseekCase, "free");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          model: "deepseek-v4.1-flash",
          choices: [{ finish_reason: "length", message: { content: "" } }],
          usage: { prompt_tokens: 4000, completion_tokens: 16384, total_tokens: 20384 },
        }),
      ),
    );
    const { gateway } = service();
    const err = await gateway
      .executeJson(request("r11-length-empty"))
      .catch((value: unknown) => value);
    const response = (
      err as { getResponse(): { attempts?: Array<{ code: string; message?: string }> } }
    ).getResponse();
    expect(response.attempts?.[0]).toMatchObject({ code: "EMPTY_RESPONSE" });
    expect(response.attempts?.[0]?.message).toContain("TRUNCATED_EMPTY");
    expect(response.attempts?.[0]?.message).toContain("finish_reason=length");
  });

  it("R12: exposes actual usage tokens and split admissionWaitMs/upstreamMs timing on AiGatewayResult for per-kind tok/req & gap telemetry", async () => {
    configure(megaseekCase, "free");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          model: "deepseek-v4.1-flash",
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify({ titleZh: "假面骑士测试" }) },
            },
          ],
          usage: {
            prompt_tokens: 5_400,
            completion_tokens: 6_200,
            total_tokens: 11_600,
          },
        }),
      ),
    );
    const { gateway } = service();
    const res = await gateway.executeJson(request("r12-usage-timing"));
    expect(res.usage).toEqual({
      inputTokens: 5_400,
      outputTokens: 6_200,
      totalTokens: 11_600,
    });
    expect(res.timing).toBeDefined();
    expect(res.timing!.admissionWaitMs).toBeGreaterThanOrEqual(0);
    expect(res.timing!.upstreamMs).toBeGreaterThanOrEqual(0);
  });

  it("R13: splits queue wait budget from execution budget, refreshes execution deadline on dispatch so queue wait never starves execution, and exposes deadlineBudget/rateLimitRecovery in resourceStatus()", async () => {
    const bgBudget = resolveGatewayDeadlineBudget({
      task: "classification",
      priority: "background",
      gatewayDeadlineMs: 240_000,
      timeoutMs: 150_000,
      estimatedExecutionMs: 130_000,
      env: {
        AI_DEADLINE_BUDGET_SPLIT_ENABLED: "true",
        AI_GATEWAY_QUEUE_BUDGET_MS: "90000",
        AI_GATEWAY_EXECUTION_HEADROOM_MS: "15000",
        AI_GATEWAY_TOTAL_DEADLINE_CEILING_MS: "330000",
      },
    });
    expect(bgBudget).toMatchObject({
      splitEnabled: true,
      queueWaitBudgetMs: 90_000,
      executionBudgetMs: 175_500,
      executionHeadroomMs: 15_000,
      totalBudgetMs: 280_500,
    });

    const legacyBudget = resolveGatewayDeadlineBudget({
      task: "classification",
      priority: "background",
      gatewayDeadlineMs: 240_000,
      timeoutMs: 150_000,
      env: { AI_DEADLINE_BUDGET_SPLIT_ENABLED: "false" },
    });
    expect(legacyBudget).toMatchObject({
      splitEnabled: false,
      queueWaitBudgetMs: 240_000,
      executionBudgetMs: 150_000,
      totalBudgetMs: 240_000,
    });

    vi.useFakeTimers();
    const startMs = Date.UTC(2026, 11, 31, 3, 0, 0);
    vi.setSystemTime(startMs);
    configure(megaseekCase, "free");
    process.env.AI_DEADLINE_BUDGET_SPLIT_ENABLED = "true";
    process.env.AI_GATEWAY_QUEUE_BUDGET_MS = "90000";
    // Isolate per-kind queue wait stats from R16 pacing spacing (tested separately below).
    process.env.AI_DISPATCH_PACING_ENABLED = "false";
    process.env.AI_GATEWAY_TOTAL_DEADLINE_CEILING_MS = "330000";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: { signal?: AbortSignal }) => {
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(
              Response.json(
                {
                  model: MEGASEEK_MODEL,
                  choices: [
                    {
                      finish_reason: "stop",
                      message: { content: JSON.stringify({ titleZh: "长尾成功" }) },
                    },
                  ],
                  usage: { prompt_tokens: 4_500, completion_tokens: 6_200, total_tokens: 10_700 },
                },
                { status: 200 },
              ),
            );
          }, 140_000);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }),
    );

    const { gateway } = service();
    await gateway.globalAdmission.setCooldown(startMs + 70_000);

    const execPromise = gateway.executeJson({
      ...request("r13-split-budget"),
      task: "classification",
      priority: "background",
      timeoutMs: 150_000,
    });
    await vi.advanceTimersByTimeAsync(70_000 + 140_000 + 500);
    const result = await execPromise;
    expect(result.data).toEqual({ titleZh: "长尾成功" });
    expect(result.timing).toMatchObject({
      queueWaitBudgetMs: 90_000,
      executionBudgetMs: 150_000,
      executionDeadlineRefreshed: true,
    });
    expect(result.timing!.admissionWaitMs).toBeGreaterThanOrEqual(70_000);
    expect(result.timing!.upstreamMs).toBeGreaterThanOrEqual(140_000);

    const status = await gateway.resourceStatus();
    expect(status.provider).toBe("megaseek");
    if (status.provider === "megaseek") {
      expect(status.deadlineBudget).toMatchObject({
        splitEnabled: true,
        samples15m: 1,
        refreshedExecutionDeadlines15m: 1,
        queueDeadlineTimeouts15m: 0,
        executionDeadlineTimeouts15m: 0,
      });
      expect(status.rateLimitRecovery).toMatchObject({
        enabled: true,
        stage: "normal",
      });
    }
  });

  it("R44: default background queue budget is 180s so pacing-queue waits drain instead of splitting before dispatch", () => {
    const budget = resolveGatewayDeadlineBudget({
      task: "classification",
      priority: "background",
      gatewayDeadlineMs: 240_000,
      timeoutMs: 150_000,
      env: { AI_DEADLINE_BUDGET_SPLIT_ENABLED: "true" },
    });
    expect(budget.queueWaitBudgetMs).toBe(180_000);
    expect(budget.totalBudgetMs).toBeLessThanOrEqual(330_000);
    const rolledBack = resolveGatewayDeadlineBudget({
      task: "classification",
      priority: "background",
      gatewayDeadlineMs: 240_000,
      timeoutMs: 150_000,
      env: {
        AI_DEADLINE_BUDGET_SPLIT_ENABLED: "true",
        AI_GATEWAY_QUEUE_BUDGET_MS: "90000",
      },
    });
    expect(rolledBack.queueWaitBudgetMs).toBe(90_000);
  });

  it("R13: fails fast with [QUEUE_WAIT_DEADLINE] before upstream dispatch when queue wait exceeds queueBudgetMs (zero billed fetch)", async () => {
    vi.useFakeTimers();
    const startMs = Date.UTC(2026, 11, 31, 4, 0, 0);
    vi.setSystemTime(startMs);
    configure(megaseekCase, "free");
    process.env.AI_DEADLINE_BUDGET_SPLIT_ENABLED = "true";
    process.env.AI_GATEWAY_QUEUE_BUDGET_MS = "10000";

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { gateway } = service();
    await gateway.globalAdmission.setCooldown(startMs + 45_000);

    const errPromise = gateway
      .executeJson({
        ...request("r13-queue-timeout"),
        task: "classification",
        priority: "background",
        queueBudgetMs: 10_000,
        timeoutMs: 120_000,
      })
      .catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(11_000);
    const err = await errPromise;
    expect(fetchMock).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    const body = (err as ServiceUnavailableException).getResponse() as {
      code?: string;
      attempts?: Array<{ code?: string; message?: string }>;
    };
    expect(body.code).toBe("AI_GATEWAY_DEADLINE_EXCEEDED");
    expect(body.attempts?.[0]?.message).toContain("[QUEUE_WAIT_DEADLINE]");
    const snap = gateway.deadlineBudgetSnapshot(Date.now());
    expect(snap.queueDeadlineTimeouts15m).toBe(1);
    expect(snap.byKind.backfill).toMatchObject({
      samples15m: 1,
      queueDeadlineTimeouts15m: 1,
      executionDeadlineTimeouts15m: 0,
    });
    expect(snap.byKind.deep_analysis.samples15m).toBe(0);
  });

  it("R14: tracks per-kind queueWait stats in deadlineBudgetSnapshot().byKind across backfill, deep_analysis, and duplicate_detection", async () => {
    vi.useFakeTimers();
    const startMs = Date.UTC(2026, 11, 31, 5, 0, 0);
    vi.setSystemTime(startMs);
    configure(megaseekCase, "free");
    process.env.AI_DEADLINE_BUDGET_SPLIT_ENABLED = "true";
    process.env.AI_GATEWAY_QUEUE_BUDGET_MS = "90000";
    // Isolate per-kind queue wait stats from R16 pacing spacing (tested separately below).
    process.env.AI_DISPATCH_PACING_ENABLED = "false";

    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () =>
        JSON.stringify({
          model: MEGASEEK_MODEL,
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 1_000, completion_tokens: 500, total_tokens: 1_500 },
        }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const { gateway } = service();

    // 1. backfill (classification) waits 12s in cooldown then succeeds
    await gateway.globalAdmission.setCooldown(startMs + 12_000);
    const p1 = gateway.executeJson({
      ...request("r14-bykind-bf"),
      task: "classification",
      priority: "background",
    });
    await vi.advanceTimersByTimeAsync(12_500);
    await p1;

    // 2. deep_analysis (bulk_filter) succeeds with 0ms queue wait
    await gateway.executeJson({
      ...request("r14-bykind-deep"),
      task: "bulk_filter",
      priority: "background",
    });

    // 3. duplicate_detection (cross_validation) succeeds with 0ms queue wait
    await gateway.executeJson({
      ...request("r14-bykind-dup"),
      task: "cross_validation",
      priority: "background",
    });

    const snap = gateway.deadlineBudgetSnapshot(Date.now());
    expect(snap.samples15m).toBe(3);
    expect(snap.byKind.backfill.samples15m).toBe(1);
    expect(snap.byKind.backfill.avgQueueWaitMs).toBeGreaterThanOrEqual(12_000);
    expect(snap.byKind.backfill.p95QueueWaitMs).toBeGreaterThanOrEqual(12_000);
    expect(snap.byKind.deep_analysis).toMatchObject({
      samples15m: 1,
      queueDeadlineTimeouts15m: 0,
      avgQueueWaitMs: 0,
    });
    expect(snap.byKind.duplicate_detection).toMatchObject({
      samples15m: 1,
      queueDeadlineTimeouts15m: 0,
      avgQueueWaitMs: 0,
    });
  });

  it("R16: enforces default dispatch pacing + concurrency ramp stagger in AiGatewayService, records pacingWaitMs15m, and exposes dispatchPacing/rampState/dispatchBurst15m in resourceStatus()", async () => {
    vi.useFakeTimers();
    const startMs = Date.UTC(2026, 11, 31, 9, 0, 0);
    vi.setSystemTime(startMs);
    configure(megaseekCase, "free");
    // Unset legacy test overrides to verify production defaults (pacing ON=4500ms, ramp ON=10000ms, probe=8000ms)
    delete process.env.AI_DISPATCH_PACING_ENABLED;
    delete process.env.AI_CONCURRENCY_RAMP_ENABLED;
    delete process.env.AI_DISPATCH_MIN_SPACING_MS;
    delete process.env.AI_CONCURRENCY_RAMP_STAGGER_MS;
    delete process.env.AI_IDLE_SLOT_BORROW_429_PROBE_MIN_SPACING_MS;

    const dispatchTimestamps: number[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        dispatchTimestamps.push(Date.now());
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () =>
            JSON.stringify({
              model: MEGASEEK_MODEL,
              choices: [{ message: { content: '{"answerZh":"ok"}' } }],
              usage: { prompt_tokens: 500, completion_tokens: 200, total_tokens: 700 },
            }),
        };
      }),
    );

    const prisma = {
      ...prismaMock(),
      aiRun: {
        ...prismaMock().aiRun,
        groupBy: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
        findFirst: vi.fn().mockResolvedValue(null),
      },
    };
    const { gateway } = service(prisma);

    // At t=0s, startup ramp holds effBg=1 -> fire 2 sequential background requests rapidly
    const p1 = gateway.executeJson(
      request("r16-gw-1", { task: "classification", priority: "background" }),
    );
    await vi.advanceTimersByTimeAsync(10);
    await p1;

    // 2nd background request immediately at t=10ms MUST wait ~4490ms for dispatch pacing!
    const p2 = gateway.executeJson(
      request("r16-gw-2", { task: "classification", priority: "background" }),
    );
    await vi.advanceTimersByTimeAsync(4_600);
    await p2;

    expect(dispatchTimestamps).toHaveLength(2);
    expect(dispatchTimestamps[1]! - dispatchTimestamps[0]!).toBeGreaterThanOrEqual(4_500);

    // Realtime request bypasses background pacing immediately!
    const rtStart = Date.now();
    const pRt = gateway.executeJson(
      request("r16-gw-rt", { task: "assistant_chat", priority: "realtime" }),
    );
    await vi.advanceTimersByTimeAsync(10);
    await pRt;
    expect(dispatchTimestamps).toHaveLength(3);
    expect(dispatchTimestamps[2]! - rtStart).toBeLessThan(100);

    const status = await gateway.resourceStatus();
    expect(status.provider).toBe("megaseek");
    if (status.provider === "megaseek") {
      expect(status.switches.dispatchPacingEnabled).toBe(true);
      expect(status.switches.dispatchMinSpacingMs).toBe(4_500);
      expect(status.switches.concurrencyRampEnabled).toBe(true);
      expect(status.switches.concurrencyRampStaggerMs).toBe(10_000);
      expect(status.switches.idleSlotBorrow429ProbeMinSpacingMs).toBe(8_000);
      expect(status.dispatchPacing).toMatchObject({
        enabled: true,
        minSpacingMs: 4_500,
        probeMinSpacingMs: 8_000,
        effectiveMinSpacingMs: 4_500,
      });
      expect(status.rampState).toMatchObject({
        enabled: true,
        staggerMs: 10_000,
      });
      expect(status.dispatchBurst15m).toMatchObject({
        dispatches15m: 3,
        pacingDenials15m: 1,
      });
      expect(status.dispatchBurst15m.pacingWaitMs15m).toBeGreaterThanOrEqual(4_400);
      expect(status.dispatchBurst15m.minDispatchGapMs15m).toBeGreaterThanOrEqual(0);
    }
  });

  it("R16b: resourceStatus surfaces learnedConcurrencyCap, capReason, capUntil, probeState, concurrencyCap & tpmPacing, and tracks settled token usage", async () => {
    vi.useFakeTimers();
    const startMs = Date.UTC(2026, 11, 31, 11, 0, 0);
    vi.setSystemTime(startMs);
    // Hermetic: earlier tests in this file may leave concurrency/ramp env behind.
    clearProviderEnvironment();
    process.env.MEGASEEK_API_KEY = "ms-r16b-key";
    process.env.AI_CONCURRENCY_RAMP_ENABLED = "false";
    process.env.AI_PROVIDER_ORDER = "megaseek";

    const prisma = prismaMock();
    const gateway = new AiGatewayService(prisma as never);
    // Simulate 3 concurrent background leases followed by 429 at peakConcurrency=3
    vi.advanceTimersByTime(15_000);
    const l1 = await gateway.globalAdmission.tryAcquire({
      priority: "background",
      estimatedTokens: 15_000,
    });
    vi.advanceTimersByTime(4_600);
    const l2 = await gateway.globalAdmission.tryAcquire({
      priority: "background",
      estimatedTokens: 15_000,
    });
    vi.advanceTimersByTime(10_000);
    const l3 = await gateway.globalAdmission.tryAcquire({
      priority: "background",
      estimatedTokens: 15_000,
    });
    expect(l1.granted && l2.granted && l3.granted).toBe(true);
    await gateway.globalAdmission.recordRateLimitBackoff({
      cooldownUntilMs: Date.now() + 60_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    if (l1.granted) await l1.lease.release();
    if (l2.granted) await l2.lease.release();
    if (l3.granted) await l3.lease.release();

    const status = await gateway.resourceStatus();
    expect(status.provider).toBe("megaseek");
    if (status.provider === "megaseek") {
      expect(status.learnedConcurrencyCap).toBe(2);
      expect(status.capReason).toBe("rate_limit_429_at_peak_concurrency_3");
      expect(status.capUntil).toBeTruthy();
      expect(status.probeState).toBe("capped");
      expect(status.concurrencyCap).toMatchObject({
        enabled: true,
        learnedConcurrencyCap: 2,
        probeState: "capped",
      });
      // R30: reserved estimates (15k*1.3*3=58.5k) are far from the 85k TPM
      // budget line, so this conc3 429 learns only the concurrency cap —
      // TPM budget is not cut and pacing stays off (no learned budget).
      expect(status.tpmPacing).toMatchObject({
        enabled: false,
        budgetPerMin: 85_000,
        tpmEstimateSafetyFactor: 1.3,
        tpmRelearnFarFromLineSkippedCount: 1,
      });
      expect(status.tpmPacing.rollingTpm60s).toBeGreaterThanOrEqual(45_000);
      expect(status.switches.concurrencyCapLearningEnabled).toBe(true);
      expect(status.switches.concurrencyCapHoldMs).toBe(5_400_000);
      expect(status.switches.concurrencyCapCleanProbeMs).toBe(1_800_000);
    }
  });
});
