// K06: Quality Contract, Strict Single-JSON Parsing, Evidence Verification & Conflict Detection.
//
// Enforces before any AI output is accepted or adopted:
// 1. Strict single-JSON extraction: strips at most one outer markdown code fence,
//    rejects empty / truncated / multi-object / duplicate-key JSON.
// 2. Strict ID reconciliation: every output row maps 1:1 to expected input IDs
//    (rejects unknown, duplicate, or missing IDs — never positional writeback).
// 3. Full-width NFKC & Japanese quantity/unit normalization ("１０個" == "10個").
// 4. Evidence grounding & cross-item contamination check: cited evidence must
//    match its own item's source text and not quote another item in the batch.
// 5. Conflict & risk surfacing: detects box-only/missing-body vs complete claim,
//    title vs description mismatch, and text vs image conflict; never silently guesses.
// 6. Immutable raw fact protection + manual-lock respect + per-field adoption gating.

import {
  IMMUTABLE_RAW_ITEM_FIELDS,
  type ItemAiVersioningState,
} from "./ai-result-versioning.js";
import {
  resolveFieldAdoptionSwitches,
  type AiAdoptableField,
} from "./ai-ops-switches.js";

export type JsonExtractionResult =
  | { ok: true; value: Record<string, unknown> }
  | {
      ok: false;
      code:
        | "EMPTY_RESPONSE"
        | "TRUNCATED_JSON"
        | "MULTIPLE_JSON_OBJECTS"
        | "DUPLICATE_JSON_KEY"
        | "INVALID_JSON";
      message: string;
    };

/**
 * Checks whether a JSON string contains duplicate keys within the same object
 * using a lightweight tokenizer scan so silent last-key-wins corruption is caught.
 */
function hasDuplicateJsonKeys(jsonText: string): string | null {
  const stack: Array<{ type: "object" | "array"; keys?: Set<string>; expectingKey?: boolean }> = [];
  let i = 0;
  const len = jsonText.length;

  const skipWs = () => {
    while (i < len && /\s/.test(jsonText[i]!)) i += 1;
  };

  const readString = (): string | null => {
    if (jsonText[i] !== '"') return null;
    const start = i;
    i += 1;
    while (i < len) {
      const ch = jsonText[i]!;
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        try {
          return JSON.parse(jsonText.slice(start, i)) as string;
        } catch {
          return null;
        }
      }
      i += 1;
    }
    return null;
  };

  while (i < len) {
    skipWs();
    if (i >= len) break;
    const ch = jsonText[i]!;
    const top = stack[stack.length - 1];

    if (ch === "{") {
      if (top?.type === "object" && top.expectingKey === false) {
        top.expectingKey = false;
      }
      stack.push({ type: "object", keys: new Set<string>(), expectingKey: true });
      i += 1;
    } else if (ch === "}") {
      stack.pop();
      i += 1;
    } else if (ch === "[") {
      stack.push({ type: "array" });
      i += 1;
    } else if (ch === "]") {
      stack.pop();
      i += 1;
    } else if (ch === ",") {
      if (top?.type === "object") top.expectingKey = true;
      i += 1;
    } else if (ch === ":") {
      if (top?.type === "object") top.expectingKey = false;
      i += 1;
    } else if (ch === '"') {
      const str = readString();
      if (str === null) return null;
      if (top?.type === "object" && top.expectingKey) {
        if (top.keys!.has(str)) return str;
        top.keys!.add(str);
        top.expectingKey = false;
      }
    } else {
      // number / boolean / null literal
      while (i < len && !/[\s,}\]]/.test(jsonText[i]!)) i += 1;
    }
  }
  return null;
}

/**
 * Extracts strictly ONE valid JSON object from model output:
 * - Strips at most one outer ```json ... ``` fence.
 * - Rejects empty text, truncated objects, multiple separate JSON objects, and duplicate keys.
 */
export function extractSingleJsonObject(raw: string): JsonExtractionResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, code: "EMPTY_RESPONSE", message: "模型返回为空" };
  }

  // Strip a single outer markdown code fence if present, tolerating harmless
  // trailing prose after the closing fence (while rejecting a second JSON block).
  let body = trimmed;
  const fenceMatch =
    /^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?\s*```([\s\S]*)$/i.exec(trimmed);
  if (fenceMatch) {
    const afterFence = fenceMatch[2]!.trim();
    if (afterFence.includes("{") || afterFence.includes("}")) {
      return {
        ok: false,
        code: "MULTIPLE_JSON_OBJECTS",
        message: "输出包含多个 JSON 结构，拒绝歧义解析",
      };
    }
    body = fenceMatch[1]!.trim();
  } else if (/^```(?:json)?/i.test(trimmed)) {
    // Unclosed code fence -> truncated response!
    return {
      ok: false,
      code: "TRUNCATED_JSON",
      message: "模型返回的代码围栏未闭合，疑似截断",
    };
  }

  const firstBrace = body.indexOf("{");
  if (firstBrace < 0) {
    return { ok: false, code: "INVALID_JSON", message: "未找到合法 JSON 对象" };
  }

  // Walk balanced braces from firstBrace to verify single root object and detect truncation / trailing object.
  let depth = 0;
  let inString = false;
  let escaped = false;
  let endBrace = -1;
  for (let i = firstBrace; i < body.length; i += 1) {
    const ch = body[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        endBrace = i;
        break;
      }
    }
  }

  if (endBrace < 0 || depth !== 0) {
    return {
      ok: false,
      code: "TRUNCATED_JSON",
      message: "JSON 对象括号未闭合，输出被截断",
    };
  }

  const trailing = body.slice(endBrace + 1).trim();
  if (trailing.includes("{") || trailing.includes("}")) {
    return {
      ok: false,
      code: "MULTIPLE_JSON_OBJECTS",
      message: "输出包含多个 JSON 结构，拒绝歧义解析",
    };
  }

  const candidate = body.slice(firstBrace, endBrace + 1);
  const dupKey = hasDuplicateJsonKeys(candidate);
  if (dupKey !== null) {
    return {
      ok: false,
      code: "DUPLICATE_JSON_KEY",
      message: `JSON 包含重复键 "${dupKey}"`,
    };
  }

  try {
    const parsed: unknown = JSON.parse(candidate);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, code: "INVALID_JSON", message: "JSON 根节点必须是对象" };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, code: "INVALID_JSON", message: "JSON 语法解析失败" };
  }
}

export function normalizeJapaneseText(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim();
}

/**
 * Extracts normalized numeric quantity assertions from Japanese/Chinese unit expressions
 * (e.g. "１０個", "3体セット", "２箱", "5点").
 */
export function extractNormalizedQuantities(text: string): number[] {
  const normalized = normalizeJapaneseText(text);
  const matches = normalized.matchAll(/(\d{1,4})\s*(?:個|体|点|本|枚|箱|セット|台|種|件)/gu);
  const quantities: number[] = [];
  for (const m of matches) {
    const n = Number(m[1]);
    if (Number.isSafeInteger(n) && n > 0) quantities.push(n);
  }
  return [...new Set(quantities)];
}

export type QualityInputItem = {
  id: string;
  titleRaw: string;
  descriptionRaw?: string | null;
  conditionRaw?: string | null;
  imageEvidenceHints?: readonly string[];
};

export type QualityOutputFact = {
  value: unknown;
  evidence?: string | null;
  confidence?: number;
};

export type QualityOutputItem = {
  id: string;
  fields: Record<string, unknown>;
  evidenceQuotes?: Record<string, string | null | undefined>;
  visionCondition?: string | null;
  textCondition?: string | null;
};

export type FieldQualityStatus =
  | "verified"
  | "unknown"
  | "conflict"
  | "insufficient_evidence"
  | "cross_item_contamination"
  | "locked_by_manual"
  | "disabled_by_switch"
  | "rejected_immutable";

export type ItemQualityAudit = {
  id: string;
  valid: boolean;
  reordered: boolean;
  conflicts: string[];
  fieldStatuses: Record<string, FieldQualityStatus>;
  adoptablePatch: Record<string, unknown>;
  issues: string[];
};

export type BatchQualityContractResult = {
  ok: boolean;
  batchIssues: string[];
  itemsById: Map<string, ItemQualityAudit>;
};

const BOX_OR_PART_ONLY_RE =
  /(?:箱のみ|空箱|外箱のみ|本体なし|本体無し|パーツのみ|部品のみ|説明書のみ|取説のみ)/u;
const BOX_DAMAGE_ONLY_RE = /箱のみ(?:傷|スレ|破れ|痛み|イタミ|汚れ|凹み)/u;

/**
 * Verifies a batch of model outputs against their exact input items (K06):
 * - Rejects unknown IDs, duplicate IDs, and missing IDs (never uses positional index).
 * - Flags out-of-order responses while still mapping strictly by verified ID.
 * - Verifies cited evidence snippets belong to this item and not another item in the batch.
 * - Detects box-only/missing-body, title-vs-description, and text-vs-image conflicts.
 * - Filters out immutable raw fields, manually locked fields, and disabled fields.
 */
export function verifyBatchQualityContract(params: {
  inputs: readonly QualityInputItem[];
  outputs: readonly QualityOutputItem[];
  manualStatesById?: ReadonlyMap<string, ItemAiVersioningState>;
  requireEvidenceForFields?: readonly string[];
  env?: Record<string, string | undefined>;
}): BatchQualityContractResult {
  const batchIssues: string[] = [];
  const itemsById = new Map<string, ItemQualityAudit>();
  const expectedIds = params.inputs.map((item) => item.id);
  const expectedSet = new Set(expectedIds);
  const inputById = new Map(params.inputs.map((item) => [item.id, item]));
  const normalizedSourceById = new Map(
    params.inputs.map((item) => [
      item.id,
      normalizeJapaneseText(
        [item.titleRaw, item.descriptionRaw ?? "", item.conditionRaw ?? ""].join(" "),
      ).toLowerCase(),
    ]),
  );

  // 1. Strict ID validation (reject unknown, duplicate, missing).
  const seenOutputIds = new Set<string>();
  const outputById = new Map<string, { item: QualityOutputItem; index: number }>();
  for (let i = 0; i < params.outputs.length; i += 1) {
    const out = params.outputs[i]!;
    if (!out.id || !expectedSet.has(out.id)) {
      batchIssues.push(`unknown_id:${out.id || "<empty>"}`);
      continue;
    }
    if (seenOutputIds.has(out.id)) {
      batchIssues.push(`duplicate_id:${out.id}`);
      continue;
    }
    seenOutputIds.add(out.id);
    outputById.set(out.id, { item: out, index: i });
  }
  for (const expectedId of expectedIds) {
    if (!seenOutputIds.has(expectedId)) {
      batchIssues.push(`missing_id:${expectedId}`);
    }
  }
  if (batchIssues.length > 0) {
    return { ok: false, batchIssues, itemsById };
  }

  const requiredEvidence = new Set(params.requireEvidenceForFields ?? []);
  const fieldSwitches = resolveFieldAdoptionSwitches(params.env);

  for (let expectedIndex = 0; expectedIndex < params.inputs.length; expectedIndex += 1) {
    const input = params.inputs[expectedIndex]!;
    const matched = outputById.get(input.id)!;
    const out = matched.item;
    const reordered = matched.index !== expectedIndex;
    const ownSource = normalizedSourceById.get(input.id)!;
    const titleNorm = normalizeJapaneseText(input.titleRaw);
    const descNorm = normalizeJapaneseText(input.descriptionRaw ?? "");
    const manualState = params.manualStatesById?.get(input.id);

    const conflicts: string[] = [];
    const issues: string[] = [];
    const fieldStatuses: Record<string, FieldQualityStatus> = {};
    const adoptablePatch: Record<string, unknown> = {};

    // Check title vs description conflict (e.g., title says 未開封/美品, description says 本体なし/ジャンク/箱のみ)
    const titleClaimsCompleteOrNew = /(?:未開封|新品|完品|美品)/u.test(titleNorm);
    const descIsBoxOrJunk =
      (BOX_OR_PART_ONLY_RE.test(descNorm) && !BOX_DAMAGE_ONLY_RE.test(descNorm)) ||
      /ジャンク/u.test(descNorm);
    if (titleClaimsCompleteOrNew && descIsBoxOrJunk) {
      conflicts.push("title_description_conflict:condition_or_completeness");
    }

    // Check text vs image conflict if both provided
    if (
      out.textCondition &&
      out.visionCondition &&
      out.textCondition !== "unknown" &&
      out.visionCondition !== "unknown" &&
      out.textCondition !== out.visionCondition
    ) {
      conflicts.push(
        `text_image_conflict:${out.textCondition}_vs_${out.visionCondition}`,
      );
    }

    // Check full-width/unit quantity consistency against source text when quantityEst is proposed
    if (typeof out.fields.quantityEst === "number") {
      const sourceQuantities = extractNormalizedQuantities(
        `${titleNorm} ${descNorm}`,
      );
      if (
        sourceQuantities.length > 0 &&
        !sourceQuantities.includes(out.fields.quantityEst)
      ) {
        conflicts.push(
          `quantity_mismatch:model=${out.fields.quantityEst}_source=${sourceQuantities.join(",")}`,
        );
      }
    }

    // Check every proposed field
    for (const [field, value] of Object.entries(out.fields)) {
      if (IMMUTABLE_RAW_ITEM_FIELDS.has(field)) {
        fieldStatuses[field] = "rejected_immutable";
        issues.push(`immutable_field_rejected:${field}`);
        continue;
      }

      if (value === null || value === undefined || value === "unknown") {
        fieldStatuses[field] = "unknown";
        continue;
      }

      // Verify evidence quote if supplied or required
      const rawQuote = out.evidenceQuotes?.[field];
      const quoteNorm = rawQuote ? normalizeJapaneseText(rawQuote).toLowerCase() : "";
      if (quoteNorm) {
        const inOwnSource = ownSource.includes(quoteNorm);
        if (!inOwnSource) {
          // Check if quote came from ANOTHER item in the batch (cross-item contamination!)
          let matchedOtherId: string | null = null;
          for (const [otherId, otherSource] of normalizedSourceById.entries()) {
            if (otherId !== input.id && otherSource.includes(quoteNorm)) {
              matchedOtherId = otherId;
              break;
            }
          }
          if (matchedOtherId) {
            fieldStatuses[field] = "cross_item_contamination";
            issues.push(`cross_item_evidence:${field}:from=${matchedOtherId}`);
            continue;
          }
          fieldStatuses[field] = "insufficient_evidence";
          issues.push(`ungrounded_evidence:${field}`);
          continue;
        }
      } else if (requiredEvidence.has(field)) {
        fieldStatuses[field] = "insufficient_evidence";
        issues.push(`missing_evidence:${field}`);
        continue;
      }

      // If item has a direct conflict affecting condition/completeness/quantity, do not auto-adopt conflicting field
      if (
        (field === "conditionGrade" &&
          conflicts.some(
            (c) =>
              c.startsWith("text_image_conflict") ||
              c.startsWith("title_description_conflict"),
          )) ||
        (field === "quantityEst" &&
          conflicts.some((c) => c.startsWith("quantity_mismatch")))
      ) {
        fieldStatuses[field] = "conflict";
        continue;
      }

      // Respect manual lock
      if (manualState?.manualLocks[field as AiAdoptableField]) {
        fieldStatuses[field] = "locked_by_manual";
        continue;
      }

      // Respect independent per-field adoption switch
      if (
        field in fieldSwitches &&
        !fieldSwitches[field as AiAdoptableField]
      ) {
        fieldStatuses[field] = "disabled_by_switch";
        continue;
      }

      fieldStatuses[field] = "verified";
      adoptablePatch[field] = value;
    }

    const hasHardError = issues.some(
      (issue) =>
        issue.startsWith("cross_item_evidence:") ||
        issue.startsWith("immutable_field_rejected:"),
    );

    itemsById.set(input.id, {
      id: input.id,
      valid: !hasHardError,
      reordered,
      conflicts,
      fieldStatuses,
      adoptablePatch: hasHardError ? {} : adoptablePatch,
      issues,
    });
  }

  const allValid = [...itemsById.values()].every((entry) => entry.valid);
  return {
    ok: allValid,
    batchIssues,
    itemsById,
  };
}
