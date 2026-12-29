import { describe, expect, it } from "vitest";
import {
  applyLiveAndShadowRules,
  approveRuleForCanary,
  assertNoLabelsOrDiagnosticsInExternalPayload,
  evaluateCandidateRuleOffline,
  evaluateCanaryAndAutoRollback,
  generateCandidateRuleProposalsLocally,
  revokeRuleManually,
  validateCandidateRuleSafety,
  type DeclarativeCandidateRule,
  type OfflineChallengeSample,
} from "./rule-experiments.js";

describe("K15 rule experiments core", () => {
  const baseEvalSamples: OfflineChallengeSample[] = [
    {
      sampleId: "v1",
      physicalUnitGroupId: "u1",
      sourceKey: "mercari",
      text: "CSM ファイズギア 箱のみで本体なし",
      groundTruthMatch: true,
      baselinePredictedMatch: false,
      split: "val",
    },
    {
      sampleId: "v2",
      physicalUnitGroupId: "u2",
      sourceKey: "mercari",
      text: "CSM カブトゼクター 箱のみ 説明書付き",
      groundTruthMatch: true,
      baselinePredictedMatch: false,
      split: "val",
    },
    {
      sampleId: "v3",
      physicalUnitGroupId: "u3",
      sourceKey: "mercari",
      text: "CSM ファイズギア 箱のみ傷あり 本体美品",
      groundTruthMatch: false,
      baselinePredictedMatch: false,
      isCounterExample: true,
      split: "val",
    },
    {
      sampleId: "v4",
      physicalUnitGroupId: "u4",
      sourceKey: "mercari",
      text: "画像のものが全てです 仮面ライダーベルト",
      groundTruthMatch: false,
      baselinePredictedMatch: false,
      split: "val",
    },
  ];

  it("generates safe candidate rules with counter-examples locally, eliminates flawed rules, keeps unapproved rules out of live traffic, and auto-rolls back on regression", () => {
    // 1. Local generation from error cases (0 MegaSeek calls)
    const proposals = generateCandidateRuleProposalsLocally({
      errorCases: [
        {
          sampleId: "e1",
          physicalUnitGroupId: "eu1",
          sourceKey: "mercari",
          text: "CSM ファイズギア 箱のみで本体なし",
          errorCode: "parts_as_complete",
          targetField: "mainBody",
          expectedValue: "packaging_or_parts_only",
          humanReviewNote: "误判成整机",
        },
        {
          sampleId: "e2",
          physicalUnitGroupId: "eu2",
          sourceKey: "mercari",
          text: "DX ベルト 箱のみ",
          errorCode: "parts_as_complete",
          targetField: "mainBody",
          expectedValue: "packaging_or_parts_only",
          humanReviewNote: "空箱",
        },
        {
          sampleId: "e3",
          physicalUnitGroupId: "eu3",
          sourceKey: "mercari",
          text: "CSM ファイズギア 箱のみ傷あり 本体完品",
          errorCode: "parts_as_complete",
          targetField: "mainBody",
          expectedValue: "packaging_or_parts_only",
          isCounterExample: true,
        },
      ],
    });

    expect(proposals).toHaveLength(1);
    const goodProposal = proposals[0]!;
    expect(goodProposal.status).toBe("candidate");
    expect(goodProposal.counterExamples.length).toBeGreaterThanOrEqual(1);
    expect(goodProposal.insufficientEvidenceExamples.length).toBeGreaterThanOrEqual(1);
    expect(validateCandidateRuleSafety(goodProposal).safe).toBe(true);

    // 2. Rejects unsafe regex / forbidden targetField rules
    expect(
      validateCandidateRuleSafety({
        targetField: "permissions",
        operators: [{ op: "regex" as never, term: ".*" } as never],
        counterExamples: [],
      }).safe,
    ).toBe(false);

    // 3. Flawed rule WITHOUT exclude_term ("箱のみ傷あり" triggers false positive) -> automatically eliminated!
    const flawedRule: DeclarativeCandidateRule = {
      ...goodProposal,
      ruleId: "rule_flawed",
      operators: [{ op: "exact_term", term: "箱のみ" }],
    };
    const flawedEvaluated = evaluateCandidateRuleOffline({
      rule: flawedRule,
      samples: baseEvalSamples,
      splitToUse: "val",
    });
    expect(flawedEvaluated.status).toBe("rejected_by_eval");
    expect(flawedEvaluated.offlineDiff?.passed).toBe(false);
    expect(flawedEvaluated.offlineDiff?.counterExampleFalsePositives).toBeGreaterThan(0);

    // 4. Good rule passes offline challenge -> moves to awaiting_human_approval (NOT live yet!)
    const passedRule = evaluateCandidateRuleOffline({
      rule: goodProposal,
      samples: baseEvalSamples,
      splitToUse: "val",
    });
    expect(passedRule.status).toBe("awaiting_human_approval");
    expect(passedRule.canaryPercent).toBe(0);

    // Unapproved rule MUST NOT affect live output even when shadowMode=false!
    const beforeApproval = applyLiveAndShadowRules(
      {
        itemId: "live-1",
        sourceKey: "mercari",
        text: "CSM ファイズギア 箱のみで本体なし",
      },
      [passedRule, flawedEvaluated],
      {
        enabled: true,
        shadowMode: false,
        autoRollbackEnabled: true,
        maxRegressionFpRate: 0.02,
        maxUnknownSpikeRate: 0.05,
      },
    );
    expect(beforeApproval.liveMatches).toHaveLength(0);
    expect(beforeApproval.shadowMatches.some((m) => m.ruleId === passedRule.ruleId)).toBe(true);

    // 5. Human approval starts 5% canary -> promotes 5% -> 25% -> 100%
    const approved5 = approveRuleForCanary(passedRule, { approvedBy: "wang" });
    expect(approved5.status).toBe("approved");
    expect(approved5.canaryPercent).toBe(5);

    const promoted25 = evaluateCanaryAndAutoRollback(approved5, {
      sampleCount: 30,
      falsePositiveRate: 0,
      counterExampleHits: 0,
      unknownRateSpike: 0,
    });
    expect(promoted25.action).toBe("promoted");
    expect(promoted25.rule.canaryPercent).toBe(25);

    const promoted100 = evaluateCanaryAndAutoRollback(promoted25.rule, {
      sampleCount: 50,
      falsePositiveRate: 0.005,
      counterExampleHits: 0,
      unknownRateSpike: 0,
    });
    expect(promoted100.action).toBe("promoted");
    expect(promoted100.rule.canaryPercent).toBe(100);

    // Live traffic now sees the approved rule!
    const duringLive = applyLiveAndShadowRules(
      {
        itemId: "live-1",
        sourceKey: "mercari",
        text: "CSM ファイズギア 箱のみで本体なし",
      },
      [promoted100.rule],
      {
        enabled: true,
        shadowMode: false,
        autoRollbackEnabled: true,
        maxRegressionFpRate: 0.02,
        maxUnknownSpikeRate: 0.05,
      },
    );
    expect(duringLive.liveMatches).toHaveLength(1);

    // 6. Regression triggers automatic rollback with revocation record!
    const rolledBack = evaluateCanaryAndAutoRollback(promoted100.rule, {
      sampleCount: 40,
      falsePositiveRate: 0.05,
      counterExampleHits: 1,
      unknownRateSpike: 0,
    });
    expect(rolledBack.action).toBe("rolled_back");
    expect(rolledBack.rule.status).toBe("rolled_back");
    expect(rolledBack.rule.canaryPercent).toBe(0);
    expect(rolledBack.rule.revocationHistory).toHaveLength(1);
    expect(rolledBack.rule.revocationHistory[0]!.trigger).toBe(
      "auto_regression_rollback",
    );

    // After rollback, live matches drop back to 0 immediately
    const afterRollback = applyLiveAndShadowRules(
      {
        itemId: "live-1",
        sourceKey: "mercari",
        text: "CSM ファイズギア 箱のみで本体なし",
      },
      [rolledBack.rule],
      {
        enabled: true,
        shadowMode: false,
        autoRollbackEnabled: true,
        maxRegressionFpRate: 0.02,
        maxUnknownSpikeRate: 0.05,
      },
    );
    expect(afterRollback.liveMatches).toHaveLength(0);

    // Manual revoke also appends revocation history
    const manualRevoked = revokeRuleManually(approved5, {
      revokedBy: "long",
      reason: "人工复核撤回",
    });
    expect(manualRevoked.status).toBe("rolled_back");
    expect(manualRevoked.revocationHistory[0]!.actor).toBe("long");
  });

  it("hard-blocks any external payload containing human error labels, logs, or code diffs", () => {
    expect(() =>
      assertNoLabelsOrDiagnosticsInExternalPayload({
        text: "CSM ファイズギア",
        errorCode: "parts_as_complete",
      }),
    ).toThrow(/DIAGNOSTIC_EGRESS_BLOCKED/);

    expect(() =>
      assertNoLabelsOrDiagnosticsInExternalPayload({
        humanReviewNote: "内部人工备注",
      }),
    ).toThrow(/DIAGNOSTIC_EGRESS_BLOCKED/);

    expect(() =>
      assertNoLabelsOrDiagnosticsInExternalPayload({
        titleRaw: "CSM ファイズギア 箱のみ",
      }),
    ).not.toThrow();
  });
});
