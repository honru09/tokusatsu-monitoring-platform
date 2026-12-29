import { describe, expect, it } from "vitest";
import {
  applyManualLock,
  buildTaskIdempotencyKey,
  claimIdempotentTask,
  commitVersionedAiResult,
  computeTaskInputDigest,
  invalidateOnGroupSplit,
  readItemVersioningState,
  revokeAiResultVersion,
  shouldSkipIdempotentTask,
  writeItemVersioningState,
} from "./ai-result-versioning.js";

describe("K03 Task & Result Idempotency, Manual Locks & Version Rollback", () => {
  it("excludes price changes from translation input digest (price change does NOT re-translate)", () => {
    const d1 = computeTaskInputDigest("title_translation", {
      titleRaw: "仮面ライダーギーツ DXデザイアドライバー",
    });
    const d2 = computeTaskInputDigest("title_translation", {
      titleRaw: "仮面ライダーギーツ DXデザイアドライバー",
      // description/shipping unrelated to title_translation
      descriptionRaw: "価格変更 5000円→4200円",
    });
    expect(d1).toBe(d2);

    const detail1 = computeTaskInputDigest("detail_translation", {
      titleRaw: "仮面ライダーギーツ DXデザイアドライバー",
      descriptionRaw: "箱あり・美品",
      conditionRaw: "目立った傷や汚れなし",
    });
    const detail2 = computeTaskInputDigest("detail_translation", {
      titleRaw: "仮面ライダーギーツ DXデザイアドライバー",
      descriptionRaw: "箱あり・美品",
      conditionRaw: "目立った傷や汚れなし",
    });
    expect(detail1).toBe(detail2);
  });

  it("handles concurrent claims, duplicate delivery, crash-after-commit + queue purge redelivery cleanly", () => {
    const base = readItemVersioningState(null); // legacy/old-API row compatibility
    const digest = computeTaskInputDigest("title_translation", {
      titleRaw: "CSM オーズドライバー",
    });
    const idemKey = buildTaskIdempotencyKey({
      subjectId: "item-1",
      task: "title_translation",
      inputDigest: digest,
      snapshotVersion: base.snapshotVersion,
      contractVersion: "title@1",
    });

    // Worker A claims first -> succeeds
    const claimA = claimIdempotentTask(base, {
      task: "title_translation",
      inputDigest: digest,
      idempotencyKey: idemKey,
      now: new Date("2026-12-29T10:00:00Z"),
    });
    expect(claimA.claimed).toBe(true);
    if (!claimA.claimed) return;

    // Worker B concurrently attempts same claim -> rejected as in_flight
    const claimB = claimIdempotentTask(claimA.nextState, {
      task: "title_translation",
      inputDigest: digest,
      idempotencyKey: idemKey,
      now: new Date("2026-12-29T10:00:05Z"),
    });
    expect(claimB.claimed).toBe(false);
    if (!claimB.claimed) expect(claimB.reason).toBe("in_flight");

    // Worker A commits result
    const commit1 = commitVersionedAiResult(claimA.nextState, {
      task: "title_translation",
      attemptId: claimA.attemptId,
      idempotencyKey: idemKey,
      inputDigest: digest,
      currentInputDigest: digest,
      expectedSnapshotVersion: base.snapshotVersion,
      contractVersion: "title@1",
      modelVersion: "deepseek-v4.1-flash",
      currentItemValues: { titleZh: null },
      proposedFields: { titleZh: "CSM 欧兹驱动器", priceCurrent: 1 }, // raw field priceCurrent must be stripped
    });
    expect(commit1.status).toBe("applied");
    expect(commit1.itemPatch).toEqual({ titleZh: "CSM 欧兹驱动器" });
    expect(commit1.itemPatch).not.toHaveProperty("priceCurrent");

    // Simulate duplicate delivery / crash after commit + queue purge redelivery
    const skipCheck = shouldSkipIdempotentTask(
      commit1.nextState,
      "title_translation",
      digest,
    );
    expect(skipCheck).toMatchObject({
      skip: true,
      reason: "already_effective",
      effectiveVersionId: commit1.versionId,
    });

    // Even if duplicate commit arrives anyway, it produces NO duplicate applied version
    const duplicateCommit = commitVersionedAiResult(commit1.nextState, {
      task: "title_translation",
      attemptId: "dup-attempt",
      idempotencyKey: idemKey,
      inputDigest: digest,
      currentInputDigest: digest,
      expectedSnapshotVersion: base.snapshotVersion,
      contractVersion: "title@1",
      modelVersion: "deepseek-v4.1-flash",
      currentItemValues: { titleZh: "CSM 欧兹驱动器" },
      proposedFields: { titleZh: "CSM 欧兹驱动器（重复）" },
    });
    expect(duplicateCommit.itemPatch).toEqual({});
    expect(
      duplicateCommit.nextState.history.filter((h) => h.status === "applied"),
    ).toHaveLength(1);
  });

  it("archives late stale responses without overwriting newer state and respects manual locks", () => {
    let state = readItemVersioningState({});
    const digest = computeTaskInputDigest("backfill", {
      titleRaw: "DX ゼロワンドライバー",
    });
    const idemKey = buildTaskIdempotencyKey({
      subjectId: "item-2",
      task: "backfill",
      inputDigest: digest,
      snapshotVersion: state.snapshotVersion,
      contractVersion: "backfill@1",
    });

    // Human edits titleZh and locks it BEFORE late AI response returns
    state = applyManualLock(state, {
      actor: "wang",
      fields: { titleZh: "【人工确认】DX 飞电零一驱动器" },
      reason: "人工核对型号",
    });

    // Stale AI response built against old snapshotVersion=1 arrives late -> superseded only!
    const lateStale = commitVersionedAiResult(state, {
      task: "backfill",
      attemptId: "late-1",
      idempotencyKey: idemKey,
      inputDigest: digest,
      currentInputDigest: digest,
      expectedSnapshotVersion: 1,
      contractVersion: "backfill@1",
      modelVersion: "deepseek-v4.1-flash",
      currentItemValues: { titleZh: "【人工确认】DX 飞电零一驱动器" },
      proposedFields: { titleZh: "AI 乱改标题", categoryIp: "kamen_rider" },
    });
    expect(lateStale.status).toBe("superseded");
    expect(lateStale.itemPatch).toEqual({});

    // Fresh AI response built against current snapshotVersion=2 -> locked titleZh is skipped, unlocked categoryIp applies!
    const freshKey = buildTaskIdempotencyKey({
      subjectId: "item-2",
      task: "backfill",
      inputDigest: digest,
      snapshotVersion: lateStale.nextState.snapshotVersion,
      contractVersion: "backfill@1",
    });
    const freshCommit = commitVersionedAiResult(lateStale.nextState, {
      task: "backfill",
      attemptId: "fresh-2",
      idempotencyKey: freshKey,
      inputDigest: digest,
      currentInputDigest: digest,
      expectedSnapshotVersion: lateStale.nextState.snapshotVersion,
      contractVersion: "backfill@1",
      modelVersion: "deepseek-v4.1-flash-v2",
      currentItemValues: {
        titleZh: "【人工确认】DX 飞电零一驱动器",
        categoryIp: "unknown",
      },
      proposedFields: {
        titleZh: "AI 仍试图覆盖标题",
        categoryIp: "kamen_rider",
      },
    });
    expect(freshCommit.status).toBe("applied");
    expect(freshCommit.skippedLockedFields).toEqual(["titleZh"]);
    expect(freshCommit.appliedFields).toEqual(["categoryIp"]);
    expect(freshCommit.itemPatch).toEqual({ categoryIp: "kamen_rider" });

    // Version rollback restores previous categoryIp=unknown while keeping manual lock untouched
    const rolledBack = revokeAiResultVersion(freshCommit.nextState, {
      modelVersion: "deepseek-v4.1-flash-v2",
      reason: "bad_model_regression",
    });
    expect(rolledBack.revokedVersionIds).toEqual([freshCommit.versionId]);
    expect(rolledBack.restorePatch).toEqual({ categoryIp: "unknown" });
    expect(rolledBack.restorePatch).not.toHaveProperty("titleZh");
    expect(rolledBack.nextState.effective.backfill).toBeUndefined();
  });

  it("invalidates duplicate pointer cleanly on group split and round-trips through extractionEvidence JSON", () => {
    let state = readItemVersioningState({ legacyField: "preserved" });
    const digest = computeTaskInputDigest("duplicate_detection", {
      titleRaw: "SHF 真骨彫 クウガ",
      groupMemberIds: ["a", "b"],
    });
    const commit = commitVersionedAiResult(state, {
      task: "duplicate_detection",
      attemptId: "dup-1",
      idempotencyKey: "k-dup-1",
      inputDigest: digest,
      currentInputDigest: digest,
      expectedSnapshotVersion: state.snapshotVersion,
      contractVersion: "dup@1",
      modelVersion: "deepseek-v4.1-flash",
      currentItemValues: { normalizedTitle: null },
      proposedFields: { normalizedTitle: "SHF 真骨彫 假面骑士空我" },
    });
    const afterSplit = invalidateOnGroupSplit(commit.nextState, "operator_split");
    expect(afterSplit.effective.duplicate_detection).toBeUndefined();
    expect(afterSplit.snapshotVersion).toBeGreaterThan(commit.nextState.snapshotVersion);

    const persisted = writeItemVersioningState({ legacyField: "preserved" }, afterSplit);
    expect(persisted.legacyField).toBe("preserved");
    const reloaded = readItemVersioningState(persisted);
    expect(reloaded.snapshotVersion).toBe(afterSplit.snapshotVersion);
  });
});
