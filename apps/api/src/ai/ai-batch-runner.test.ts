import { ServiceUnavailableException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import {
  extractGatewayErrorDetails,
  extractPrismaErrorSummary,
  executePartialFailureBatch,
  executeSplittableBatch,
  isSplittableBatchError,
  packBatchesByBudget,
} from "./ai-batch-runner.js";

describe("packBatchesByBudget", () => {
  it("packs items respecting both maxItems and maxChars budgets", () => {
    const items = ["a".repeat(30), "b".repeat(30), "c".repeat(30), "d".repeat(10)];
    const byChars = packBatchesByBudget(items, (s) => s.length, {
      maxItems: 10,
      maxChars: 65,
    });
    expect(byChars).toEqual([
      ["a".repeat(30), "b".repeat(30)],
      ["c".repeat(30), "d".repeat(10)],
    ]);

    const byItems = packBatchesByBudget(items, (s) => s.length, {
      maxItems: 2,
      maxChars: 500,
    });
    expect(byItems).toHaveLength(2);
    expect(byItems[0]).toHaveLength(2);
    expect(byItems[1]).toHaveLength(2);
  });
});

describe("executeSplittableBatch", () => {
  it("automatically splits a batch in half on JSON/schema error and reuses succeeded halves", async () => {
    const calls: string[][] = [];
    const executeSlice = vi.fn(async (slice: readonly string[]) => {
      calls.push([...slice]);
      if (slice.length > 2) {
        throw new ServiceUnavailableException({
          code: "AI_GATEWAY_UNAVAILABLE",
          attempts: [{ provider: "megaseek", model: "deepseek-v4.1-flash", attempt: 1, code: "INVALID_JSON" }],
        });
      }
      return slice.map((item) => `zh:${item}`);
    });

    const result = await executeSplittableBatch(
      ["t1", "t2", "t3", "t4"],
      executeSlice,
    );

    expect(result.results).toEqual(["zh:t1", "zh:t2", "zh:t3", "zh:t4"]);
    expect(result.failedItems).toEqual([]);
    expect(result.splits).toBe(1);
    expect(result.requests).toBe(3);
    expect(calls).toEqual([
      ["t1", "t2", "t3", "t4"],
      ["t1", "t2"],
      ["t3", "t4"],
    ]);
  });

  it("isolates a single malformed leaf item without losing sibling items", async () => {
    const executeSlice = vi.fn(async (slice: readonly string[]) => {
      if (slice.includes("bad")) {
        throw new SyntaxError("Unexpected end of JSON input");
      }
      return slice.map((item) => `ok:${item}`);
    });

    const result = await executeSplittableBatch(
      ["a", "b", "bad", "c"],
      executeSlice,
    );

    expect(result.results).toEqual(["ok:a", "ok:b", "ok:c"]);
    expect(result.failedItems).toHaveLength(1);
    expect(result.failedItems[0]?.item).toBe("bad");
    expect(result.splits).toBeGreaterThanOrEqual(2);
  });

  it("never splits on quota-stopped or cooldown errors and rethrows immediately", async () => {
    const quotaStopped = new ServiceUnavailableException({
      code: "AI_BACKGROUND_QUOTA_STOPPED",
      deferred: true,
    });
    expect(isSplittableBatchError(quotaStopped)).toBe(false);

    const executeSlice = vi.fn(async () => {
      throw quotaStopped;
    });

    await expect(
      executeSplittableBatch(["a", "b", "c", "d"], executeSlice),
    ).rejects.toBe(quotaStopped);
    expect(executeSlice).toHaveBeenCalledTimes(1);
  });

  it("stops cleanly when shouldContinue returns false after a split", async () => {
    let keepGoing = true;
    const executeSlice = vi.fn(async (slice: readonly string[]) => {
      if (slice.length > 2) {
        throw new Error("OUTPUT_SCHEMA_INVALID");
      }
      keepGoing = false;
      return slice.map((item) => `ok:${item}`);
    });

    const result = await executeSplittableBatch(
      ["1", "2", "3", "4"],
      executeSlice,
      { shouldContinue: () => keepGoing },
    );

    expect(result.results).toEqual(["ok:1", "ok:2"]);
    expect(result.interrupted).toBe(true);
    expect(executeSlice).toHaveBeenCalledTimes(2);
  });

  it("accepts partial persisted results without throwing length mismatch or splitting when allowPartialResults is true", async () => {
    const executeSlice = vi.fn(async (slice: readonly string[]) =>
      slice.filter((item) => item !== "dropped").map((item) => `ok:${item}`),
    );

    const result = await executeSplittableBatch(
      ["a", "dropped", "b"],
      executeSlice,
      { allowPartialResults: true },
    );

    expect(result.results).toEqual(["ok:a", "ok:b"]);
    expect(result.failedItems).toEqual([]);
    expect(result.splits).toBe(0);
    expect(result.requests).toBe(1);
    expect(executeSlice).toHaveBeenCalledTimes(1);
  });
});

describe("executePartialFailureBatch (K08)", () => {
  it("retains verified items and retries ONLY bad items on partial quality failure", async () => {
    const calls: string[][] = [];
    let attempt = 0;
    const result = await executePartialFailureBatch(
      ["item-1", "item-bad", "item-3"],
      async (slice) => {
        attempt += 1;
        calls.push([...slice]);
        if (attempt === 1) {
          return ["ok:item-1", "BAD", "ok:item-3"];
        }
        return slice.map((item) => `fixed:${item}`);
      },
      (_item, value) =>
        value === "BAD"
          ? { ok: false, reason: "negation_fact_missing" }
          : { ok: true, value },
      { maxBadItemRetries: 1 },
    );

    expect(result.orderedResults).toEqual([
      "ok:item-1",
      "fixed:item-bad",
      "ok:item-3",
    ]);
    expect(result.passedCount).toBe(3);
    expect(result.failedItems).toEqual([]);
    expect(result.retriedBadItems).toBe(1);
    expect(calls).toEqual([["item-1", "item-bad", "item-3"], ["item-bad"]]);
  });

  it("splits immediately without re-running full slice when JSON boundary is unparseable", async () => {
    const calls: string[][] = [];
    const result = await executePartialFailureBatch(
      ["a", "b", "c", "d"],
      async (slice) => {
        calls.push([...slice]);
        if (slice.length > 2) throw new SyntaxError("Unexpected end of JSON");
        return slice.map((s) => `zh:${s}`);
      },
      (_item, value) => ({ ok: true, value }),
    );

    expect(result.orderedResults).toEqual(["zh:a", "zh:b", "zh:c", "zh:d"]);
    expect(result.splits).toBe(1);
    expect(result.requests).toBe(3);
    expect(calls).toEqual([
      ["a", "b", "c", "d"],
      ["a", "b"],
      ["c", "d"],
    ]);
  });
});

describe("extractPrismaErrorSummary (R5)", () => {
  const pgMessage =
    'Invalid `prisma.aiBrief.upsert()` invocation in\n/app/apps/api/src/ai/ai-filler.service.ts:3299:30\n\n→ 3299 await upsert({\nError occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "23514", message: "new row for relation \\"ai_briefs\\" violates check constraint \\"ai_briefs_period_check\\"", severity: "ERROR", detail: Some("Failing row contains (id1, price_guide:x, a@b.co, postgres://u:p@h/db)"), column: None }) })';

  it("extracts the PostgresError core and drops row values, URLs and file paths", () => {
    const err = Object.assign(new Error(pgMessage), { name: "PrismaClientUnknownRequestError" });
    const summary = extractPrismaErrorSummary(err)!;
    expect(summary).toContain("PostgresError(23514)");
    expect(summary).toContain("ai_briefs_period_check");
    expect(summary).not.toMatch(/a@b\.co|postgres:\/\/|\/app\/|Failing row/);
    expect(summary.length).toBeLessThanOrEqual(200);
  });

  it("surfaces known-request-error code and meta without raw values, and ignores non-Prisma errors", () => {
    const known = Object.assign(new Error("Unique constraint failed on the fields: (`period`,`period_start`)"), {
      name: "PrismaClientKnownRequestError",
      code: "P2002",
      meta: { modelName: "AiBrief", target: ["period", "period_start"] },
    });
    const summary = extractPrismaErrorSummary(known)!;
    expect(summary).toContain("Unique constraint failed");
    expect(summary).toContain("modelName=AiBrief");
    expect(extractPrismaErrorSummary(new Error("boom"))).toBeNull();
  });

  it("extractGatewayErrorDetails keeps code and caps Prisma reason at 200 chars", () => {
    const err = Object.assign(new Error("x".repeat(2000)), { name: "PrismaClientUnknownRequestError" });
    const details = extractGatewayErrorDetails(err);
    expect(details.code).toBe("PrismaClientUnknownRequestError");
    expect(details.reason.length).toBeLessThanOrEqual(200);
    expect(extractGatewayErrorDetails(new Error("")).reason).toBe("Error");
  });

  it("R6: treats AI_GATEWAY_DEADLINE_EXCEEDED with GATEWAY_DEADLINE attempt as splittable", () => {
    const deadlineErr = new ServiceUnavailableException({
      code: "AI_GATEWAY_DEADLINE_EXCEEDED",
      message: "AI 模型池已达到本轮时间上限，请重试",
      attempts: [
        {
          provider: "megaseek",
          model: "deepseek-v4.1-flash",
          attempt: 1,
          code: "GATEWAY_DEADLINE",
        },
      ],
    });
    expect(isSplittableBatchError(deadlineErr)).toBe(true);
  });

  it("R7: executes smaller sub-batch first on odd-length splits by default", async () => {
    const calls: string[][] = [];
    const executeSlice = vi.fn(async (slice: readonly string[]) => {
      calls.push([...slice]);
      if (slice.length > 3) {
        throw new ServiceUnavailableException({
          code: "AI_GATEWAY_UNAVAILABLE",
          attempts: [{ provider: "megaseek", model: "deepseek-v4.1-flash", attempt: 1, code: "TIMEOUT" }],
        });
      }
      return slice.map((item) => `ok:${item}`);
    });

    const result = await executeSplittableBatch(
      ["a", "b", "c", "d", "e"],
      executeSlice,
    );
    expect(result.results).toEqual(["ok:a", "ok:b", "ok:c", "ok:d", "ok:e"]);
    expect(calls).toEqual([
      ["a", "b", "c", "d", "e"],
      ["a", "b"],
      ["c", "d", "e"],
    ]);
  });

  it("R12: retries the same slice ONCE on transient EMPTY_RESPONSE before splitting (0 splits when retry succeeds)", async () => {
    let attempts = 0;
    const calls: string[][] = [];
    const executeSlice = vi.fn(async (slice: readonly string[]) => {
      attempts += 1;
      calls.push([...slice]);
      if (attempts === 1) {
        throw new ServiceUnavailableException({
          code: "AI_GATEWAY_UNAVAILABLE",
          attempts: [
            {
              provider: "megaseek",
              model: "deepseek-v4.1-flash",
              attempt: 1,
              code: "EMPTY_RESPONSE",
              message: "模型返回为空",
            },
          ],
        });
      }
      return slice.map((item) => `ok:${item}`);
    });
    const onSameSliceRetry = vi.fn();
    const onSplit = vi.fn();

    const result = await executeSplittableBatch(
      ["a", "b", "c", "d"],
      executeSlice,
      {
        shouldRetrySameSliceOnce: (_slice, err) => {
          const detail = extractGatewayErrorDetails(err);
          return (
            /\bEMPTY_RESPONSE\b/i.test(detail.code) &&
            !/TRUNCATED_EMPTY|finish_reason\s*=\s*length/i.test(detail.reason)
          );
        },
        onSameSliceRetry,
        onSplit,
      },
    );

    expect(result.results).toEqual(["ok:a", "ok:b", "ok:c", "ok:d"]);
    expect(result.splits).toBe(0);
    expect(result.sameSliceRetries).toBe(1);
    expect(result.requests).toBe(2);
    expect(onSameSliceRetry).toHaveBeenCalledTimes(1);
    expect(onSplit).not.toHaveBeenCalled();
    expect(calls).toEqual([
      ["a", "b", "c", "d"],
      ["a", "b", "c", "d"],
    ]);
  });

  it("R12: falls back to split if the single same-slice retry still returns EMPTY_RESPONSE", async () => {
    const calls: string[][] = [];
    const executeSlice = vi.fn(async (slice: readonly string[]) => {
      calls.push([...slice]);
      if (slice.length > 2) {
        throw new ServiceUnavailableException({
          code: "AI_GATEWAY_UNAVAILABLE",
          attempts: [
            {
              provider: "megaseek",
              model: "deepseek-v4.1-flash",
              attempt: 1,
              code: "EMPTY_RESPONSE",
              message: "模型返回为空",
            },
          ],
        });
      }
      return slice.map((item) => `ok:${item}`);
    });

    const result = await executeSplittableBatch(
      ["a", "b", "c", "d"],
      executeSlice,
      {
        shouldRetrySameSliceOnce: () => true,
      },
    );

    expect(result.results).toEqual(["ok:a", "ok:b", "ok:c", "ok:d"]);
    expect(result.sameSliceRetries).toBe(1);
    expect(result.splits).toBe(1);
    expect(calls).toEqual([
      ["a", "b", "c", "d"],
      ["a", "b", "c", "d"],
      ["a", "b"],
      ["c", "d"],
    ]);
  });

  it("R12: directly regroups into half-batches on truncation without cascading multi-level splits", async () => {
    const calls: string[][] = [];
    const executeSlice = vi.fn(async (slice: readonly string[]) => {
      calls.push([...slice]);
      // Even half-batches keep truncating to prove no recursive 8->4->2->1 cascade happens
      if (slice.length === 8 || slice[0] === "e") {
        throw new ServiceUnavailableException({
          code: "AI_GATEWAY_UNAVAILABLE",
          attempts: [
            {
              provider: "megaseek",
              model: "deepseek-v4.1-flash",
              attempt: 1,
              code: "TRUNCATED_JSON",
              message: "[TRUNCATED_JSON] finish_reason=length",
            },
          ],
        });
      }
      return slice.map((item) => `ok:${item}`);
    });

    const result = await executeSplittableBatch(
      ["a", "b", "c", "d", "e", "f", "g", "h"],
      executeSlice,
      {
        truncationHalfBatchDirect: true,
        isTruncationError: (err) =>
          /TRUNCATED_JSON|finish_reason\s*=\s*length/i.test(
            extractGatewayErrorDetails(err).reason,
          ),
      },
    );

    // 8 -> 4 + 4 (1 split/regroup). First half succeeds; second half truncates and
    // stops cleanly instead of cascading 4 -> 2+2 -> 1+1+1+1!
    expect(calls).toEqual([
      ["a", "b", "c", "d", "e", "f", "g", "h"],
      ["a", "b", "c", "d"],
      ["e", "f", "g", "h"],
    ]);
    expect(result.splits).toBe(1);
    expect(result.truncationRegroups).toBe(1);
    expect(result.results).toEqual(["ok:a", "ok:b", "ok:c", "ok:d"]);
    expect(result.failedItems.map((f) => f.item)).toEqual(["e", "f", "g", "h"]);
  });
});
