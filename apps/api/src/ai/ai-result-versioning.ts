// K03: Task & Result Idempotency, Candidate/Effective Versioning, Manual Locks & Rollback.
//
// Stored durably in existing PostgreSQL JSON / ItemClassification tables without
// requiring a breaking schema migration, so old API and new Worker builds can
// coexist safely during rolling deploys.

import { createHash, randomUUID } from "node:crypto";
import {
  AI_ADOPTABLE_FIELDS,
  resolveFieldAdoptionSwitches,
  type AiAdoptableField,
} from "./ai-ops-switches.js";

export type AiVersionedTask =
  | "title_translation"
  | "detail_translation"
  | "classification"
  | "backfill"
  | "deep_analysis"
  | "duplicate_detection";

export type ResultVersionStatus =
  | "candidate"
  | "verified"
  | "applied"
  | "rejected"
  | "superseded"
  | "revoked";

export type ManualFieldLock = {
  field: AiAdoptableField;
  lockedAt: string;
  actor: string;
  value: unknown;
  reason?: string;
};

export type VersionedResultRecord = {
  versionId: string;
  task: AiVersionedTask;
  attemptId: string;
  idempotencyKey: string;
  inputDigest: string;
  snapshotVersion: number;
  contractVersion: string;
  modelVersion: string;
  status: ResultVersionStatus;
  proposedFields: Partial<Record<AiAdoptableField, unknown>>;
  appliedFields: AiAdoptableField[];
  skippedLockedFields: AiAdoptableField[];
  skippedDisabledFields: AiAdoptableField[];
  previousValues: Partial<Record<AiAdoptableField, unknown>>;
  createdAt: string;
  revokedAt?: string;
  revokedReason?: string;
};

export type EffectiveTaskPointer = {
  versionId: string;
  inputDigest: string;
  snapshotVersion: number;
  modelVersion: string;
  appliedAt: string;
};

export type OutboxEventRecord = {
  eventId: string;
  idempotencyKey: string;
  task: AiVersionedTask;
  status: "pending" | "dispatched" | "completed" | "failed";
  attempts: number;
  createdAt: string;
  updatedAt: string;
};

export type ItemAiVersioningState = {
  schemaVersion: 1;
  snapshotVersion: number;
  manualLocks: Partial<Record<AiAdoptableField, ManualFieldLock>>;
  effective: Partial<Record<AiVersionedTask, EffectiveTaskPointer>>;
  history: VersionedResultRecord[];
  inFlightClaims: Record<
    string,
    { claimId: string; attemptId: string; claimedAt: string; expiresAt: string }
  >;
  outbox: OutboxEventRecord[];
};

// Raw immutable marketplace facts that AI models are NEVER allowed to modify.
export const IMMUTABLE_RAW_ITEM_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "sourceId",
  "sourceItemId",
  "sourceUrl",
  "titleRaw",
  "descriptionRaw",
  "conditionRaw",
  "priceCurrent",
  "shippingFee",
  "priceTotalEst",
  "listedAt",
  "detectedAt",
  "status",
  "lifecycleStatus",
  "purchaseRecord",
  "deletedAt",
  "archivedAt",
  "note",
]);

function normalizeDigestText(value: string | null | undefined): string {
  return (value ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
}

/**
 * Computes a task-specific public input digest.
 * CRITICAL K03 INVARIANT:
 * - Translation digests depend ONLY on textual source fields (titleRaw, and
 *   for detail_translation: descriptionRaw, conditionRaw, shippingRaw).
 * - Volatile price/status/bid/timestamp fields (priceCurrent, priceTotalEst,
 *   bidCount, detectedAt, lastSeenAt) are EXPLICITLY EXCLUDED so price drops
 *   never trigger redundant re-translation.
 */
export function computeTaskInputDigest(
  task: AiVersionedTask,
  fields: {
    titleRaw?: string | null;
    descriptionRaw?: string | null;
    conditionRaw?: string | null;
    shippingRaw?: string | null;
    sourceKey?: string | null;
    groupMemberIds?: readonly string[];
  },
): string {
  let canonical: Record<string, unknown>;
  if (task === "title_translation") {
    canonical = {
      task,
      titleRaw: normalizeDigestText(fields.titleRaw),
    };
  } else if (task === "detail_translation") {
    canonical = {
      task,
      titleRaw: normalizeDigestText(fields.titleRaw),
      descriptionRaw: normalizeDigestText(fields.descriptionRaw),
      conditionRaw: normalizeDigestText(fields.conditionRaw),
      shippingRaw: normalizeDigestText(fields.shippingRaw),
    };
  } else if (task === "duplicate_detection") {
    canonical = {
      task,
      titleRaw: normalizeDigestText(fields.titleRaw),
      descriptionRaw: normalizeDigestText(fields.descriptionRaw),
      groupMemberIds: [...(fields.groupMemberIds ?? [])].sort(),
    };
  } else {
    canonical = {
      task,
      titleRaw: normalizeDigestText(fields.titleRaw),
      descriptionRaw: normalizeDigestText(fields.descriptionRaw),
      conditionRaw: normalizeDigestText(fields.conditionRaw),
      sourceKey: normalizeDigestText(fields.sourceKey),
    };
  }
  return createHash("sha256")
    .update(JSON.stringify(canonical), "utf8")
    .digest("hex");
}

export function buildTaskIdempotencyKey(params: {
  subjectId: string;
  task: AiVersionedTask;
  inputDigest: string;
  snapshotVersion: number;
  contractVersion: string;
}): string {
  return createHash("sha256")
    .update(
      `${params.subjectId}:${params.task}:${params.inputDigest}:s${params.snapshotVersion}:${params.contractVersion}`,
      "utf8",
    )
    .digest("hex");
}

export function readItemVersioningState(
  extractionEvidence: unknown,
): ItemAiVersioningState {
  const empty: ItemAiVersioningState = {
    schemaVersion: 1,
    snapshotVersion: 1,
    manualLocks: {},
    effective: {},
    history: [],
    inFlightClaims: {},
    outbox: [],
  };
  if (
    !extractionEvidence ||
    typeof extractionEvidence !== "object" ||
    Array.isArray(extractionEvidence)
  ) {
    return empty;
  }
  const raw = (extractionEvidence as Record<string, unknown>).__aiVersioning;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return empty;
  }
  const record = raw as Partial<ItemAiVersioningState>;
  return {
    schemaVersion: 1,
    snapshotVersion:
      typeof record.snapshotVersion === "number" &&
      Number.isSafeInteger(record.snapshotVersion) &&
      record.snapshotVersion >= 1
        ? record.snapshotVersion
        : 1,
    manualLocks:
      record.manualLocks && typeof record.manualLocks === "object"
        ? { ...record.manualLocks }
        : {},
    effective:
      record.effective && typeof record.effective === "object"
        ? { ...record.effective }
        : {},
    history: Array.isArray(record.history) ? [...record.history] : [],
    inFlightClaims:
      record.inFlightClaims && typeof record.inFlightClaims === "object"
        ? { ...record.inFlightClaims }
        : {},
    outbox: Array.isArray(record.outbox) ? [...record.outbox] : [],
  };
}

export function writeItemVersioningState(
  extractionEvidence: unknown,
  state: ItemAiVersioningState,
): Record<string, unknown> {
  const base =
    extractionEvidence &&
    typeof extractionEvidence === "object" &&
    !Array.isArray(extractionEvidence)
      ? { ...(extractionEvidence as Record<string, unknown>) }
      : {};
  // Bound history & outbox size to keep Item JSON rows compact.
  const bounded: ItemAiVersioningState = {
    ...state,
    history: state.history.slice(-40),
    outbox: state.outbox.slice(-20),
  };
  base.__aiVersioning = bounded;
  return base;
}

export function shouldSkipIdempotentTask(
  state: ItemAiVersioningState,
  task: AiVersionedTask,
  inputDigest: string,
  options: { now?: number; forceRefresh?: boolean } = {},
):
  | { skip: true; reason: "already_effective" | "in_flight"; effectiveVersionId?: string }
  | { skip: false } {
  if (options.forceRefresh) return { skip: false };
  const effective = state.effective[task];
  if (effective && effective.inputDigest === inputDigest) {
    return {
      skip: true,
      reason: "already_effective",
      effectiveVersionId: effective.versionId,
    };
  }
  const now = options.now ?? Date.now();
  const claim = state.inFlightClaims[`${task}:${inputDigest}`];
  if (claim && Date.parse(claim.expiresAt) > now) {
    return { skip: true, reason: "in_flight" };
  }
  return { skip: false };
}

export function claimIdempotentTask(
  state: ItemAiVersioningState,
  params: {
    task: AiVersionedTask;
    inputDigest: string;
    idempotencyKey: string;
    leaseMs?: number;
    now?: Date;
  },
):
  | {
      claimed: true;
      claimId: string;
      attemptId: string;
      nextState: ItemAiVersioningState;
    }
  | {
      claimed: false;
      reason: "already_effective" | "in_flight";
      nextState: ItemAiVersioningState;
    } {
  const now = params.now ?? new Date();
  const check = shouldSkipIdempotentTask(state, params.task, params.inputDigest, {
    now: now.getTime(),
  });
  if (check.skip) {
    return { claimed: false, reason: check.reason, nextState: state };
  }
  const claimId = randomUUID();
  const attemptId = randomUUID();
  const claimKey = `${params.task}:${params.inputDigest}`;
  const expiresAt = new Date(now.getTime() + (params.leaseMs ?? 120_000)).toISOString();

  // Prune expired claims while recording this claim + durable outbox entry.
  const nextClaims: ItemAiVersioningState["inFlightClaims"] = {};
  for (const [k, v] of Object.entries(state.inFlightClaims)) {
    if (Date.parse(v.expiresAt) > now.getTime()) nextClaims[k] = v;
  }
  nextClaims[claimKey] = {
    claimId,
    attemptId,
    claimedAt: now.toISOString(),
    expiresAt,
  };

  const existingOutbox = state.outbox.find(
    (entry) => entry.idempotencyKey === params.idempotencyKey,
  );
  const nextOutbox: OutboxEventRecord[] = existingOutbox
    ? state.outbox.map((entry) =>
        entry.idempotencyKey === params.idempotencyKey
          ? {
              ...entry,
              status: "dispatched",
              attempts: entry.attempts + 1,
              updatedAt: now.toISOString(),
            }
          : entry,
      )
    : [
        ...state.outbox,
        {
          eventId: randomUUID(),
          idempotencyKey: params.idempotencyKey,
          task: params.task,
          status: "dispatched",
          attempts: 1,
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        },
      ];

  return {
    claimed: true,
    claimId,
    attemptId,
    nextState: {
      ...state,
      inFlightClaims: nextClaims,
      outbox: nextOutbox,
    },
  };
}

export function applyManualLock(
  state: ItemAiVersioningState,
  params: {
    actor: string;
    fields: Partial<Record<AiAdoptableField, unknown>>;
    reason?: string;
    now?: Date;
  },
): ItemAiVersioningState {
  const now = (params.now ?? new Date()).toISOString();
  const nextLocks = { ...state.manualLocks };
  for (const [key, value] of Object.entries(params.fields)) {
    if (!(AI_ADOPTABLE_FIELDS as readonly string[]).includes(key)) continue;
    const field = key as AiAdoptableField;
    nextLocks[field] = {
      field,
      lockedAt: now,
      actor: params.actor,
      value,
      ...(params.reason ? { reason: params.reason } : {}),
    };
  }
  return {
    ...state,
    snapshotVersion: state.snapshotVersion + 1,
    manualLocks: nextLocks,
  };
}

export type CommitVersionedResultOutcome = {
  versionId: string;
  status: ResultVersionStatus;
  itemPatch: Partial<Record<AiAdoptableField, unknown>>;
  appliedFields: AiAdoptableField[];
  skippedLockedFields: AiAdoptableField[];
  skippedDisabledFields: AiAdoptableField[];
  nextState: ItemAiVersioningState;
};

/**
 * Applies a validated AI result to an Item's versioning state with full K03/K06 guards:
 * - Rejects raw immutable field mutations.
 * - Duplicate idempotencyKey already applied -> no-op (single effective result).
 * - Stale snapshotVersion or mismatched currentInputDigest -> stored as superseded candidate only.
 * - Respects field-level manualLocks and K06/K07 field adoption switches (shadow mode when AI_ADOPT_DISABLED=true).
 */
export function commitVersionedAiResult(
  state: ItemAiVersioningState,
  params: {
    task: AiVersionedTask;
    attemptId: string;
    idempotencyKey: string;
    inputDigest: string;
    currentInputDigest: string;
    expectedSnapshotVersion: number;
    contractVersion: string;
    modelVersion: string;
    currentItemValues: Partial<Record<AiAdoptableField, unknown>>;
    proposedFields: Record<string, unknown>;
    env?: Record<string, string | undefined>;
    now?: Date;
  },
): CommitVersionedResultOutcome {
  const now = (params.now ?? new Date()).toISOString();
  const claimKey = `${params.task}:${params.inputDigest}`;
  const remainingClaims = { ...state.inFlightClaims };
  delete remainingClaims[claimKey];

  // Sanitize proposed fields: strictly allow only adoptable derived fields, never raw immutable facts.
  const cleanProposed: Partial<Record<AiAdoptableField, unknown>> = {};
  for (const [key, value] of Object.entries(params.proposedFields)) {
    if (IMMUTABLE_RAW_ITEM_FIELDS.has(key)) continue;
    if (!(AI_ADOPTABLE_FIELDS as readonly string[]).includes(key)) continue;
    if (value === undefined) continue;
    cleanProposed[key as AiAdoptableField] = value;
  }

  // Deduplication: if this exact idempotencyKey already produced an applied record, return no-op.
  const existingApplied = state.history.find(
    (entry) =>
      entry.idempotencyKey === params.idempotencyKey &&
      entry.status === "applied",
  );
  if (existingApplied) {
    return {
      versionId: existingApplied.versionId,
      status: "applied",
      itemPatch: {},
      appliedFields: [],
      skippedLockedFields: [],
      skippedDisabledFields: [],
      nextState: {
        ...state,
        inFlightClaims: remainingClaims,
      },
    };
  }

  const versionId = randomUUID();
  const isStale =
    params.expectedSnapshotVersion < state.snapshotVersion ||
    params.inputDigest !== params.currentInputDigest;

  const nextOutbox = state.outbox.map((entry) =>
    entry.idempotencyKey === params.idempotencyKey
      ? { ...entry, status: "completed" as const, updatedAt: now }
      : entry,
  );

  if (isStale) {
    const record: VersionedResultRecord = {
      versionId,
      task: params.task,
      attemptId: params.attemptId,
      idempotencyKey: params.idempotencyKey,
      inputDigest: params.inputDigest,
      snapshotVersion: params.expectedSnapshotVersion,
      contractVersion: params.contractVersion,
      modelVersion: params.modelVersion,
      status: "superseded",
      proposedFields: cleanProposed,
      appliedFields: [],
      skippedLockedFields: [],
      skippedDisabledFields: [],
      previousValues: {},
      createdAt: now,
    };
    return {
      versionId,
      status: "superseded",
      itemPatch: {},
      appliedFields: [],
      skippedLockedFields: [],
      skippedDisabledFields: [],
      nextState: {
        ...state,
        inFlightClaims: remainingClaims,
        history: [...state.history, record],
        outbox: nextOutbox,
      },
    };
  }

  const fieldAdoption = resolveFieldAdoptionSwitches(params.env);
  const itemPatch: Partial<Record<AiAdoptableField, unknown>> = {};
  const appliedFields: AiAdoptableField[] = [];
  const skippedLockedFields: AiAdoptableField[] = [];
  const skippedDisabledFields: AiAdoptableField[] = [];
  const previousValues: Partial<Record<AiAdoptableField, unknown>> = {};

  for (const [key, value] of Object.entries(cleanProposed)) {
    const field = key as AiAdoptableField;
    if (state.manualLocks[field]) {
      skippedLockedFields.push(field);
      continue;
    }
    if (!fieldAdoption[field]) {
      skippedDisabledFields.push(field);
      continue;
    }
    previousValues[field] = params.currentItemValues[field] ?? null;
    itemPatch[field] = value;
    appliedFields.push(field);
  }

  const status: ResultVersionStatus =
    appliedFields.length > 0 ? "applied" : "candidate";
  const nextSnapshotVersion =
    appliedFields.length > 0 ? state.snapshotVersion + 1 : state.snapshotVersion;

  const record: VersionedResultRecord = {
    versionId,
    task: params.task,
    attemptId: params.attemptId,
    idempotencyKey: params.idempotencyKey,
    inputDigest: params.inputDigest,
    snapshotVersion: nextSnapshotVersion,
    contractVersion: params.contractVersion,
    modelVersion: params.modelVersion,
    status,
    proposedFields: cleanProposed,
    appliedFields,
    skippedLockedFields,
    skippedDisabledFields,
    previousValues,
    createdAt: now,
  };

  const nextEffective = { ...state.effective };
  if (status === "applied") {
    nextEffective[params.task] = {
      versionId,
      inputDigest: params.inputDigest,
      snapshotVersion: nextSnapshotVersion,
      modelVersion: params.modelVersion,
      appliedAt: now,
    };
  }

  return {
    versionId,
    status,
    itemPatch,
    appliedFields,
    skippedLockedFields,
    skippedDisabledFields,
    nextState: {
      ...state,
      snapshotVersion: nextSnapshotVersion,
      effective: nextEffective,
      inFlightClaims: remainingClaims,
      history: [...state.history, record],
      outbox: nextOutbox,
    },
  };
}

/**
 * Revokes an applied AI result version (by versionId or modelVersion) and
 * computes the rollback patch to restore previous derived values without
 * touching raw immutable facts or subsequently manually-locked fields.
 */
export function revokeAiResultVersion(
  state: ItemAiVersioningState,
  selector: { versionId?: string; modelVersion?: string; reason: string; now?: Date },
): {
  revokedVersionIds: string[];
  restorePatch: Partial<Record<AiAdoptableField, unknown>>;
  nextState: ItemAiVersioningState;
} {
  const now = (selector.now ?? new Date()).toISOString();
  const revokedVersionIds: string[] = [];
  const restorePatch: Partial<Record<AiAdoptableField, unknown>> = {};
  const affectedTasks = new Set<AiVersionedTask>();

  // Walk newest -> oldest so rolling back multiple versions restores the earliest pre-change value.
  const nextHistory = [...state.history];
  for (let i = nextHistory.length - 1; i >= 0; i -= 1) {
    const entry = nextHistory[i]!;
    const matches =
      entry.status === "applied" &&
      ((selector.versionId && entry.versionId === selector.versionId) ||
        (selector.modelVersion && entry.modelVersion === selector.modelVersion));
    if (!matches) continue;

    revokedVersionIds.push(entry.versionId);
    affectedTasks.add(entry.task);
    for (const field of entry.appliedFields) {
      if (state.manualLocks[field]) continue;
      restorePatch[field] = entry.previousValues[field] ?? null;
    }
    nextHistory[i] = {
      ...entry,
      status: "revoked",
      revokedAt: now,
      revokedReason: selector.reason,
    };
  }

  const nextEffective = { ...state.effective };
  for (const task of affectedTasks) {
    // Point back to the latest non-revoked applied version for this task, if any.
    const previousValid = [...nextHistory]
      .reverse()
      .find((entry) => entry.task === task && entry.status === "applied");
    if (previousValid) {
      nextEffective[task] = {
        versionId: previousValid.versionId,
        inputDigest: previousValid.inputDigest,
        snapshotVersion: previousValid.snapshotVersion,
        modelVersion: previousValid.modelVersion,
        appliedAt: previousValid.createdAt,
      };
    } else {
      delete nextEffective[task];
    }
  }

  return {
    revokedVersionIds,
    restorePatch,
    nextState: {
      ...state,
      snapshotVersion:
        revokedVersionIds.length > 0
          ? state.snapshotVersion + 1
          : state.snapshotVersion,
      effective: nextEffective,
      history: nextHistory,
    },
  };
}

/**
 * Invalidates duplicate/group derived pointers when a product group is split,
 * ensuring downstream price/reminder/classification recomputation triggers cleanly.
 */
export function invalidateOnGroupSplit(
  state: ItemAiVersioningState,
  reason = "group_split_recompute",
  now = new Date(),
): ItemAiVersioningState {
  const nextEffective = { ...state.effective };
  delete nextEffective.duplicate_detection;
  const nextHistory = state.history.map((entry) =>
    entry.task === "duplicate_detection" && entry.status === "applied"
      ? {
          ...entry,
          status: "revoked" as const,
          revokedAt: now.toISOString(),
          revokedReason: reason,
        }
      : entry,
  );
  return {
    ...state,
    snapshotVersion: state.snapshotVersion + 1,
    effective: nextEffective,
    history: nextHistory,
  };
}
