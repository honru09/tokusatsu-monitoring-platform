import { ServiceUnavailableException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import {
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
