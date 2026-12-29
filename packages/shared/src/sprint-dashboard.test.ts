import { describe, expect, it } from "vitest";
import {
  SEVEN_A_INVENTORY_FIXTURE,
  computeDualAiDashboards,
  evaluateConditionalSprintGate,
  forecastSprintCapacity,
  formatAiPrometheusMetrics,
  simulateSprintScenario,
  sprintPolicyConfigFromEnv,
} from "./sprint-dashboard.js";

describe("K16 sprint capacity forecast, conditional gates, dual dashboards & replay simulator", () => {
  it("forecasts capacity across 1/2/3 slots and 12/20/30/45s service times using slot-seconds and eligible inventory", () => {
    const startOfDay = new Date("2026-12-29T00:00:00.000Z");
    const bigInventory = [
      {
        category: "detail" as const,
        eligibleItems: 200_000,
        avgBatchSize: 8,
        avgTokensPerRequest: 9_000,
        avgServiceSeconds: 20,
      },
    ];

    const scenarios: Array<{ slots: number; serviceSec: number; rpm: number; expectedCap: number }> = [
      { slots: 1, serviceSec: 20, rpm: 7, expectedCap: Math.floor((1 * 86_400 * 1.0) / 20) },
      { slots: 2, serviceSec: 20, rpm: 7, expectedCap: Math.floor((2 * 86_400 * 1.0) / 20) },
      { slots: 2, serviceSec: 12, rpm: 7, expectedCap: 1440 * 7 }, // RPM-limited (10,080 < 14,400)
      { slots: 3, serviceSec: 30, rpm: 9, expectedCap: Math.floor((3 * 86_400 * 1.0) / 30) },
      { slots: 3, serviceSec: 45, rpm: 9, expectedCap: Math.floor((3 * 86_400 * 1.0) / 45) },
    ];

    for (const s of scenarios) {
      const forecast = forecastSprintCapacity({
        now: startOfDay,
        effectiveDailyLimit: 200_000_000,
        committedTokens: 0,
        safeAvailableTokens: 198_000_000,
        availableSlots: s.slots,
        effectiveRpm: s.rpm,
        slotSafetyHeadroomRatio: 0,
        inventory: bigInventory.map((row) => ({
          ...row,
          avgServiceSeconds: s.serviceSec,
        })),
      });
      expect(forecast.reachableRequests).toBe(s.expectedCap);
    }
  });

  it("handles empty inventory honestly without fabricating filler volume", () => {
    const forecast = forecastSprintCapacity({
      now: new Date("2026-12-29T10:00:00.000Z"),
      effectiveDailyLimit: 100_000_000,
      committedTokens: 5_000_000,
      safeAvailableTokens: 90_000_000,
      availableSlots: 2,
      effectiveRpm: 7,
      inventory: [
        {
          category: "title",
          eligibleItems: 0,
          avgBatchSize: 30,
          avgTokensPerRequest: 4_500,
          avgServiceSeconds: 10,
        },
      ],
    });
    expect(forecast.reachableRequests).toBe(0);
    expect(forecast.reachableTokens).toBe(0);
    expect(forecast.limitingFactor).toBe("empty_inventory");
    expect(forecast.unusedReason).toBe("empty_inventory");
    expect(forecast.unusedSafeTokens).toBe(90_000_000);
  });

  it("models 7A backlog sprint (42k titles / 28k details / 16.8k match / 4.2k sets) accurately", () => {
    const forecast = forecastSprintCapacity({
      now: new Date("2026-12-29T00:00:00.000Z"),
      effectiveDailyLimit: 100_000_000,
      committedTokens: 5_342_000,
      safeAvailableTokens: 93_000_000,
      availableSlots: 3,
      effectiveRpm: 9,
      slotSafetyHeadroomRatio: 0.2,
      inventory: SEVEN_A_INVENTORY_FIXTURE,
    });
    // 1400 + 3500 + 2800 + 1050 = 8750 requests for 7A
    expect(forecast.eligibleRequestCount).toBe(8_750);
    expect(forecast.eligibleTokenDemand).toBe(85_400_000);
    expect(forecast.reachableRequests).toBe(8_750);
    expect(forecast.projectedEndOfDayTokens).toBe(90_742_000);
  });

  it("blocks sprint on every K16 gate: 80/95%, human backlog, core latency, drift, UTC cutoff, 429 & outage", () => {
    const basePolicy = sprintPolicyConfigFromEnv({
      AI_SPRINT_DISABLED: "false",
      AI_SPRINT_SHADOW: "false",
    });

    const healthyLate = evaluateConditionalSprintGate(
      {
        now: new Date("2026-12-29T21:00:00.000Z"), // 3h left (inside 4h window)
        effectiveDailyLimit: 100_000_000,
        committedTokens: 82_000_000,
        safeAvailableTokens: 12_000_000,
        reconciliationDriftRatio: 0.002,
        egressDisabled: false,
        backgroundDisabled: false,
        sprintDisabled: false,
        sprintShadow: false,
        pendingHumanReviews: 20,
        eligibleRequestCount: 500,
        requestedCategory: "title",
      },
      basePolicy,
    );
    expect(healthyLate.sprintAllowed).toBe(true);
    expect(healthyLate.blockers).toEqual([]);

    // 1. 80% outside last 4h window
    const early80 = evaluateConditionalSprintGate(
      {
        now: new Date("2026-12-29T12:00:00.000Z"),
        effectiveDailyLimit: 100_000_000,
        committedTokens: 81_000_000,
        safeAvailableTokens: 15_000_000,
        reconciliationDriftRatio: 0,
        egressDisabled: false,
        backgroundDisabled: false,
        sprintDisabled: false,
        sprintShadow: false,
        pendingHumanReviews: 0,
        eligibleRequestCount: 500,
        requestedCategory: "title",
      },
      basePolicy,
    );
    expect(early80.sprintAllowed).toBe(false);
    expect(early80.blockers).toContain("quota_80_outside_late_window");

    // 2. 95% hard stop blocks sprint but allows genuine urgent realtime
    const at95 = evaluateConditionalSprintGate(
      {
        now: new Date("2026-12-29T22:00:00.000Z"),
        effectiveDailyLimit: 100_000_000,
        committedTokens: 96_000_000,
        safeAvailableTokens: 2_000_000,
        reconciliationDriftRatio: 0,
        egressDisabled: false,
        backgroundDisabled: false,
        sprintDisabled: false,
        sprintShadow: false,
        pendingHumanReviews: 0,
        eligibleRequestCount: 500,
        requestedCategory: "title",
        singleUrgentReservationTokens: 8_000,
      },
      basePolicy,
    );
    expect(at95.sprintAllowed).toBe(false);
    expect(at95.normalBackgroundAllowed).toBe(false);
    expect(at95.urgentRealtimeAllowed).toBe(true);
    expect(at95.blockers).toContain("quota_95_hard_stop");

    // 3. Human backlog > 2 days capacity (2 * 40 = 80)
    const humanBacklog = evaluateConditionalSprintGate(
      {
        now: new Date("2026-12-29T21:00:00.000Z"),
        effectiveDailyLimit: 100_000_000,
        committedTokens: 50_000_000,
        safeAvailableTokens: 40_000_000,
        reconciliationDriftRatio: 0,
        egressDisabled: false,
        backgroundDisabled: false,
        sprintDisabled: false,
        sprintShadow: false,
        pendingHumanReviews: 70,
        projectedNewReviewsFromBatch: 25,
        eligibleRequestCount: 500,
      },
      basePolicy,
    );
    expect(humanBacklog.sprintAllowed).toBe(false);
    expect(humanBacklog.blockers).toContain("human_review_backlog");

    // 4. Core latency degraded >20% for >=10m
    const latencyBlocked = evaluateConditionalSprintGate(
      {
        now: new Date("2026-12-29T21:00:00.000Z"),
        effectiveDailyLimit: 100_000_000,
        committedTokens: 50_000_000,
        safeAvailableTokens: 40_000_000,
        reconciliationDriftRatio: 0,
        egressDisabled: false,
        backgroundDisabled: false,
        sprintDisabled: false,
        sprintShadow: false,
        pendingHumanReviews: 0,
        coreApiP95Ms: 650,
        coreApiBaselineP95Ms: 400, // +62.5%
        coreLatencyDegradedMinutes: 12,
        eligibleRequestCount: 500,
      },
      basePolicy,
    );
    expect(latencyBlocked.sprintAllowed).toBe(false);
    expect(latencyBlocked.pauseQ3).toBe(true);
    expect(latencyBlocked.pauseQ2).toBe(true);
    expect(latencyBlocked.blockers).toContain("core_latency_degraded");

    // 5. Reconciliation drift > 1%
    const driftBlocked = evaluateConditionalSprintGate(
      {
        now: new Date("2026-12-29T21:00:00.000Z"),
        effectiveDailyLimit: 100_000_000,
        committedTokens: 50_000_000,
        safeAvailableTokens: 40_000_000,
        reconciliationDriftRatio: 0.015,
        egressDisabled: false,
        backgroundDisabled: false,
        sprintDisabled: false,
        sprintShadow: false,
        pendingHumanReviews: 0,
        eligibleRequestCount: 500,
      },
      basePolicy,
    );
    expect(driftBlocked.sprintAllowed).toBe(false);
    expect(driftBlocked.blockers).toContain("reconciliation_drift_exceeded");

    // 6. UTC countdown cutoff (23:55 UTC = 08:55 JST, 5 min before reset)
    const utcCutoff = evaluateConditionalSprintGate(
      {
        now: new Date("2026-12-29T23:55:00.000Z"),
        effectiveDailyLimit: 100_000_000,
        committedTokens: 82_000_000,
        safeAvailableTokens: 10_000_000,
        reconciliationDriftRatio: 0,
        egressDisabled: false,
        backgroundDisabled: false,
        sprintDisabled: false,
        sprintShadow: false,
        pendingHumanReviews: 0,
        eligibleRequestCount: 500,
        requestedCategory: "title",
      },
      basePolicy,
    );
    expect(utcCutoff.sprintAllowed).toBe(false);
    expect(utcCutoff.allowLongBatch).toBe(false);
    expect(utcCutoff.blockers).toContain("utc_midnight_cutoff");
  });

  it("recomputes both dashboards deterministically and formats low-cardinality Prometheus text", () => {
    const dashboards = computeDualAiDashboards({
      now: new Date("2026-12-29T12:00:00.000Z"),
      utilization: {
        verifiedDailyTokens: 20_000_000,
        effectiveDailyLimit: 100_000_000,
        requestsByBucket: { A_backlog: 1250, B_fresh: 840, C_compare: 150 },
        totalAttempts: 2300,
        uniqueTasks: 2240,
        rollingRpmPeak: 8,
        inFlightSlotSeconds: 36_000,
        totalAvailableSlotSeconds: 86_400,
        nonEmptyQueueMinutes: 420,
        reachableTokens: 25_000_000,
        unusedQuotaBreakdown: {
          ineligible: 50_000_000,
          noData: 15_000_000,
          timeConstrained: 10_000_000,
          capacityConstrained: 0,
          outageOrGateBlocked: 0,
        },
        rate429Count: 0,
        quota429Count: 0,
        unreconciledTokens: 120_000,
        emptyContentCount: 5,
        completedResponsesCount: 2240,
        coreRefreshP95Ms: 420,
        realtimeQueueWaitP95Ms: 1_100,
        vmIncrementalCostJpy: 120,
        privateEgressViolations: 0,
        paidMisrouteCount: 0,
        unauthorizedPublishCount: 0,
        unauthorizedPaymentCount: 0,
      },
      business: {
        verifiedDailyTokens: 20_000_000,
        newVerifiedIndependentAssets: 1_600,
        expectedAssetOutputs: 1_800,
        reused7dAssets: 900,
        totalVerifiedAssets: 1_600,
        corrected30dAssets: 32,
        unknownOutputCount: 180,
        versionMismergeCount: 2,
        totalLinkDecisions: 500,
        qualifiedCandidatesConfirmed: 24,
        activeEvaluationHours: 4,
        baselineHumanMinutesForSameLoad: 180,
        actualEvaluationMinutes: 90,
        actualCorrectionMinutes: 15,
        actualMaintenanceMinutes: 10,
        reviewedItemsCount: 120,
        duplicateClaimsCount: 1,
        totalClaimsCount: 50,
        top20ApprovedCount: 14,
        top20ShownCount: 20,
        top20TargetSlots: 20,
        weightedMissedHighValueCount: 1.5,
        e1MedianAbsoluteErrorJpy: 450,
        e1DirectionalBiasJpy: -80,
        e1P25P75CoveredCount: 54,
        e1EvaluableCount: 100,
        e1TotalCandidatesCount: 125,
        realizedContribution30dJpy: 48_500,
        unsoldInventoryCount: 6,
        ruleSavedHumanMinutes: 45,
        ruleNewErrorAndMaintenanceMinutes: 10,
        repeatErrorCount: 4,
        totalAuditedItems: 800,
        offlineCompletedCoreOps: 100,
        totalCoreOpsDuringOutage: 100,
      },
    });

    expect(dashboards.utilizationAndStability.utilizationRatio).toBe(0.2);
    expect(dashboards.utilizationAndStability.totalBucketRequests).toBe(2240);
    expect(dashboards.utilizationAndStability.utilizationGapTokens).toBe(5_000_000);
    expect(dashboards.utilizationAndStability.stability.zeroToleranceViolations.allClean).toBe(true);
    expect(dashboards.businessValue.data.verifiedAssetsPerMillionTokens).toBe(80);
    expect(dashboards.businessValue.humanEfficiency.qualifiedCandidatesPerHour).toBe(6);
    expect(dashboards.businessValue.humanEfficiency.netSavedMinutes).toBe(65);
    expect(dashboards.businessValue.ranking.top20HitRate).toBe(0.7);
    expect(dashboards.businessValue.operationsAndSelfImprovement.ruleNetSavedMinutes).toBe(35);
    expect(dashboards.businessValue.operationsAndSelfImprovement.repeatErrorPer1000).toBe(5);

    const forecast = forecastSprintCapacity({
      now: new Date("2026-12-29T12:00:00.000Z"),
      effectiveDailyLimit: 100_000_000,
      committedTokens: 20_000_000,
      safeAvailableTokens: 75_000_000,
      availableSlots: 2,
      effectiveRpm: 7,
      inventory: SEVEN_A_INVENTORY_FIXTURE,
    });
    const gate = evaluateConditionalSprintGate({
      now: new Date("2026-12-29T12:00:00.000Z"),
      effectiveDailyLimit: 100_000_000,
      committedTokens: 20_000_000,
      safeAvailableTokens: 75_000_000,
      reconciliationDriftRatio: 0.001,
      egressDisabled: false,
      backgroundDisabled: false,
      sprintDisabled: true,
      pendingHumanReviews: 5,
      eligibleRequestCount: 500,
    });

    const prom = formatAiPrometheusMetrics({
      provider: "megaseek",
      model: "deepseek-v4.1-flash",
      forecast,
      gate,
      dashboards,
    });
    expect(prom).toContain("tokusatsu_ai_daily_tokens_used");
    expect(prom).toContain("tokusatsu_ai_sprint_allowed");
    expect(prom).toContain('tokusatsu_ai_sprint_blocker{reason="sprint_disabled"} 1');
    expect(prom).not.toContain("itemId");
  });

  it("replays cross-day rollover, 95% urgent realtime, burst 429 & outage with 0 real upstream calls", () => {
    // Cross-day rollover starting at 23:45 UTC (covers 08:50-09:00 JST cutoff + midnight reset)
    const crossDay = simulateSprintScenario({
      name: "cross-day-rollover-with-urgent-at-95",
      startUtc: new Date("2026-12-29T23:45:00.000Z"),
      durationMinutes: 30,
      slots: 2,
      rpmLimit: 7,
      initialCommittedTokens: 96_000_000, // already >=95%
      inventory: SEVEN_A_INVENTORY_FIXTURE,
      urgentRealtimeEventsAtMinutes: [2, 8, 20],
      sprintDisabled: false,
      sprintShadow: false,
    });
    expect(crossDay.realUpstreamCallsMade).toBe(0);
    expect(crossDay.dayRolloverObserved).toBe(true);
    expect(crossDay.utcCutoffMinutesBlocked).toBeGreaterThanOrEqual(10);
    // Urgent realtime tasks succeed even at 96% AND after rollover
    expect(crossDay.urgentRealtimeRequestsDispatched).toBe(3);
    expect(crossDay.urgentRealtimeBlockedCount).toBe(0);
    // After midnight reset, background resumes
    expect(crossDay.backgroundRequestsDispatched).toBeGreaterThan(0);

    // Burst 429 & upstream outage
    const burstAndOutage = simulateSprintScenario({
      name: "burst-429-and-outage",
      startUtc: new Date("2026-12-29T20:30:00.000Z"),
      durationMinutes: 40,
      slots: 3,
      rpmLimit: 9,
      serviceSecondsOverride: 20,
      initialCommittedTokens: 82_000_000,
      inventory: SEVEN_A_INVENTORY_FIXTURE,
      burst429AtMinute: 5,
      outageMinutesRange: [20, 30],
      urgentRealtimeEventsAtMinutes: [25], // during outage -> blocked cleanly
      sprintDisabled: false,
      sprintShadow: false,
    });
    expect(burstAndOutage.realUpstreamCallsMade).toBe(0);
    expect(burstAndOutage.rate429Triggered).toBe(true);
    expect(burstAndOutage.outageMinutesBlocked).toBe(10);
    expect(burstAndOutage.urgentRealtimeBlockedCount).toBe(1);
    expect(burstAndOutage.peakRollingRpm).toBeLessThanOrEqual(10);
  });
});
