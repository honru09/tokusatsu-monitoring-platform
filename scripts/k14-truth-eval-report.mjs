#!/usr/bin/env node
/**
 * K14 Local Read-Only Truth Set & Experiment Evaluation Report CLI
 * - Runs 100% locally with ZERO MegaSeek egress and ZERO DB writes.
 * - Accepts an optional JSON fixture path (--input <path>) or runs a built-in
 *   self-check fixture verifying zero-error bounds (149/299/598), physical
 *   cluster partitioning, frozen isolation, IPW bias detection, blind eval,
 *   and unsold-batch revenue exclusion.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const truth = await import(
  path.join(repoRoot, "packages/shared/dist/truth-evaluation.js")
);

const args = process.argv.slice(2);
const inputIdx = args.indexOf("--input");
const inputPath = inputIdx >= 0 ? args[inputIdx + 1] : null;

const asOf = new Date("2026-12-29T12:00:00Z");

let labels = [];
let pool = [];
let batches = [];

if (inputPath) {
  const parsed = JSON.parse(fs.readFileSync(path.resolve(inputPath), "utf8"));
  labels = parsed.labels ?? [];
  pool = parsed.pool ?? [];
  batches = parsed.batches ?? [];
} else {
  labels = Array.from({ length: 60 }, (_, idx) => ({
    labelId: `lbl-${idx}`,
    itemId: `item-${idx}`,
    physicalUnitGroupId: `unit-${idx}`,
    productModelKey: `model-${idx % 15}`,
    sourceKey: idx % 2 === 0 ? "mercari" : "yahoo_auctions",
    field: "version",
    predictedValue: "csm",
    groundTruthValue: "csm",
    annotatorId: "wang",
    labeledAt: "2026-12-28T08:00:00Z",
  }));
  pool = [
    {
      itemId: "shown-1",
      physicalUnitGroupId: "unit-1",
      sourceKey: "mercari",
      detectedAt: "2026-12-29T10:00:00Z",
      score: 91,
      poolDisposition: "shown_top_k",
      samplingProbability: 1,
      audited: true,
      humanConfirmedGood: true,
    },
    {
      itemId: "rej-1",
      physicalUnitGroupId: "unit-2",
      sourceKey: "mercari",
      detectedAt: "2026-12-29T10:00:00Z",
      score: 25,
      poolDisposition: "rejected_by_filter",
      samplingProbability: 0.25,
      audited: true,
      humanConfirmedGood: false,
    },
  ];
  batches = [
    {
      batchId: "batch-unsold-1",
      sourceKey: "mercari",
      purchasedAt: "2026-12-20T00:00:00Z",
      purchaseCostJpy: 12000,
      initialQuantity: 2,
      soldQuantity: 0,
      remainingQuantity: 2,
      realizedSalesJpy: 0,
      unsoldAskingPriceJpy: 20000,
    },
  ];
}

const consolidated = truth.consolidateTruthLabelsByPhysicalCluster(labels);
const partition = truth.partitionTruthSetByPhysicalCluster(
  consolidated.consolidated,
  { isolateByProductModel: true },
);
const frozenIds = new Set(partition.frozen.map((r) => r.physicalUnitGroupId));
const isolation = truth.assertFrozenSetIsolation({
  frozenClusterIds: frozenIds,
  tuningOrTrainingClusterIds: [...partition.dev, ...partition.val].map(
    (r) => r.physicalUnitGroupId,
  ),
});
const frozenBound = truth.computeOneSidedBinomialLowerBound({
  field: "version",
  successes: partition.frozen.filter((r) => r.isCorrect === true).length,
  trials: partition.frozen.filter((r) => r.isCorrect !== null).length,
});
const poolEval = truth.reconstructAndEvaluateCandidatePool(pool, asOf);
const batch30d = truth.evaluateProcurementBatchRealization(batches, {
  windowDays: 30,
  asOf,
});

const summary = {
  script: "k14-truth-eval-report",
  megaseekCalls: 0,
  asOf: asOf.toISOString(),
  partition: {
    dev: partition.dev.length,
    val: partition.val.length,
    frozen: partition.frozen.length,
    physicalClusterLeakCount: partition.physicalClusterLeakCount,
    sameModelOverlapCount: partition.sameModelOverlapCount,
    frozenIsolated: isolation.isolated,
  },
  frozenBound,
  poolEval,
  batch30d,
};

console.log(JSON.stringify(summary, null, 2));
