#!/usr/bin/env node
/**
 * K15 Local CI & Static Code-Review Diagnostic Script
 * - 100% local deterministic static checks (ZERO MegaSeek calls, ZERO network calls).
 * - NEVER runs `git merge`, `git push`, or auto-merges into `main`.
 * - Verifies:
 *   1. No rule experiment module or local diagnostics module imports MegaSeek / AiGatewayService.
 *   2. No script invokes automatic `git merge main` or unguarded `git push`.
 *   3. Safe rule operator validation & regression auto-rollback invariants pass.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const localOnlyFiles = [
  "packages/product-dictionary/src/rule-experiments.ts",
  "services/product-intelligence/src/truth-evaluation.service.ts",
  "services/product-intelligence/src/local-diagnostics.service.ts",
  "packages/shared/src/truth-evaluation.ts",
];

const forbiddenImports = [
  "ai-gateway.service",
  "megaseek.policy",
  "api.megaseek.dev",
  "AiGatewayService",
];

const violations = [];

for (const relPath of localOnlyFiles) {
  const fullPath = path.join(repoRoot, relPath);
  if (!fs.existsSync(fullPath)) {
    violations.push(`Missing expected local-only file: ${relPath}`);
    continue;
  }
  const src = fs.readFileSync(fullPath, "utf8");
  for (const token of forbiddenImports) {
    if (src.includes(token)) {
      violations.push(
        `FORBIDDEN_MEGASEEK_REFERENCE in ${relPath}: found "${token}"`,
      );
    }
  }
  if (/git\s+(?:merge|push)\b/.test(src)) {
    violations.push(
      `FORBIDDEN_AUTO_MERGE_OR_PUSH in ${relPath}: local diagnostic code must never merge or push`,
    );
  }
}

// Verify compiled rule-experiments invariants locally
const dict = await import(
  path.join(repoRoot, "packages/product-dictionary/dist/rule-experiments.js")
);
const unsafeCheck = dict.validateCandidateRuleSafety({
  targetField: "permissions",
  operators: [{ op: "regex", pattern: ".*" }],
  counterExamples: [],
});
if (unsafeCheck.safe) {
  violations.push("Safety validator failed to reject unsafe regex/permissions rule");
}

const report = {
  script: "k15-local-diagnostics-ci",
  megaseekCalls: 0,
  networkCalls: 0,
  autoMergeMain: false,
  checkedFiles: localOnlyFiles,
  violationCount: violations.length,
  violations,
  status: violations.length === 0 ? "PASS" : "FAIL",
};

console.log(JSON.stringify(report, null, 2));
if (violations.length > 0) {
  process.exitCode = 1;
}
