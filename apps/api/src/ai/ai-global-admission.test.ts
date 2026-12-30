import { describe, expect, it } from "vitest";
import {
  GlobalAiAdmissionController,
  type AdmissionRedisClient,
} from "./ai-global-admission.js";

/**
 * Deterministic in-memory Redis simulator executing the exact K05 admission,
 * renew, release, and cooldown Lua semantics with an authoritative server clock.
 */
class MockAdmissionRedis implements AdmissionRedisClient {
  serverNowMs: number;
  failing = false;
  private dispatches: Array<{ member: string; score: number }> = [];
  private bgDispatches: Array<{ member: string; score: number }> = [];
  private active = new Map<string, number>();
  private activeBg = new Map<string, number>();
  private cooldownUntilMs = 0;
  private generation = 0;
  private lastDispatchMs = 0;

  constructor(startMs: number) {
    this.serverNowMs = startMs;
  }

  async eval(
    script: string,
    _numKeys: number,
    ...args: Array<string | number>
  ): Promise<unknown> {
    if (this.failing) throw new Error("ECONNREFUSED redis down");
    const nowMs = this.serverNowMs;

    if (script.includes("ZREMRANGEBYSCORE")) {
      // REDIS_ADMIT_LUA
      const priority = String(args[7]);
      const leaseId = String(args[8]);
      const windowMs = Number(args[9]);
      const hardRpm = Number(args[10]);
      const totalRpm = Number(args[11]);
      const bgRpm = Number(args[12]);
      const maxConc = Number(args[13]);
      const bgMaxConc = Number(args[14]);
      const leaseMs = Number(args[15]);
      const minSpacingMs = Number(args[16]);
      const quotaState = String(args[17]);

      const cutoff = nowMs - windowMs;
      this.dispatches = this.dispatches.filter((e) => e.score > cutoff);
      this.bgDispatches = this.bgDispatches.filter((e) => e.score > cutoff);
      for (const [k, exp] of this.active.entries()) {
        if (exp <= nowMs) this.active.delete(k);
      }
      for (const [k, exp] of this.activeBg.entries()) {
        if (exp <= nowMs) this.activeBg.delete(k);
      }

      if (priority === "background" && quotaState === "stopped") {
        return [0, "quota_stopped", windowMs, nowMs];
      }
      if (this.cooldownUntilMs > nowMs) {
        return [0, "cooldown", Math.max(1, this.cooldownUntilMs - nowMs), nowMs];
      }
      if (this.active.size >= maxConc) {
        const soonest = Math.min(...this.active.values());
        return [0, "concurrency_full", Math.max(50, Math.min(5000, soonest - nowMs)), nowMs];
      }
      if (priority === "background" && this.activeBg.size >= bgMaxConc) {
        const soonest = Math.min(...this.activeBg.values());
        return [0, "background_concurrency_full", Math.max(50, Math.min(5000, soonest - nowMs)), nowMs];
      }
      if (this.dispatches.length >= hardRpm) {
        return [0, "rpm_hard_cap", Math.max(1, this.dispatches[0]!.score + windowMs - nowMs), nowMs];
      }
      if (priority !== "realtime" && this.dispatches.length >= totalRpm) {
        return [0, "rpm_total_cap", Math.max(1, this.dispatches[0]!.score + windowMs - nowMs), nowMs];
      }
      if (priority === "background" && this.bgDispatches.length >= bgRpm) {
        return [0, "rpm_background_cap", Math.max(1, this.bgDispatches[0]!.score + windowMs - nowMs), nowMs];
      }
      if (minSpacingMs > 0 && priority !== "realtime" && this.lastDispatchMs > 0 && nowMs - this.lastDispatchMs < minSpacingMs) {
        return [0, "pacing_spacing", minSpacingMs - (nowMs - this.lastDispatchMs), nowMs];
      }

      this.generation += 1;
      const expiresAt = nowMs + leaseMs;
      this.dispatches.push({ member: leaseId, score: nowMs });
      this.active.set(leaseId, expiresAt);
      if (priority === "background") {
        this.bgDispatches.push({ member: leaseId, score: nowMs });
        this.activeBg.set(leaseId, expiresAt);
      }
      this.lastDispatchMs = nowMs;
      return [1, this.generation, expiresAt, nowMs];
    }

    if (script.includes("ZREM")) {
      // REDIS_RELEASE_LUA
      const leaseId = String(args[2]);
      const existed = this.active.delete(leaseId) ? 1 : 0;
      this.activeBg.delete(leaseId);
      return existed;
    }

    if (script.includes("ZSCORE")) {
      // REDIS_RENEW_LUA
      const leaseId = String(args[2]);
      const leaseMs = Number(args[3]);
      if (!this.active.has(leaseId)) return 0;
      this.active.set(leaseId, nowMs + leaseMs);
      if (this.activeBg.has(leaseId)) this.activeBg.set(leaseId, nowMs + leaseMs);
      return 1;
    }

    // REDIS_SET_COOLDOWN_LUA
    const untilMs = Number(args[1]);
    if (untilMs > this.cooldownUntilMs) {
      this.cooldownUntilMs = untilMs;
      return 1;
    }
    return 0;
  }
}

describe("K05 Global Concurrency, Rolling-Window Pacing & Redis Fail-Closed", () => {
  it("coordinates 2 API replicas + multiple workers over a virtual 24h replay without ever exceeding 10/60s or 3 in-flight", async () => {
    const startMs = Date.UTC(2026, 11, 29, 0, 0, 0);
    const redis = new MockAdmissionRedis(startMs);
    // Deliberately introduce +15s / -12s clock skew between replica A and replica B:
    // Redis server TIME remains authoritative!
    const apiReplicaA = new GlobalAiAdmissionController({
      redis,
      redisRequired: true,
      backgroundMaxConcurrency: 2,
      now: () => redis.serverNowMs + 15_000,
    });
    const apiReplicaB = new GlobalAiAdmissionController({
      redis,
      redisRequired: true,
      backgroundMaxConcurrency: 2,
      now: () => redis.serverNowMs - 12_000,
    });

    const dispatchTimestamps: number[] = [];
    const activeLeases: Array<{ releaseAtMs: number; release: () => Promise<void> }> = [];
    let maxObservedConcurrency = 0;

    // Simulate 24 hours in 5-second steps with contending background & realtime traffic across both replicas
    const totalMs = 24 * 60 * 60_000;
    for (let elapsed = 0; elapsed < totalMs; elapsed += 5_000) {
      redis.serverNowMs = startMs + elapsed;

      // Release completed leases
      for (let i = activeLeases.length - 1; i >= 0; i -= 1) {
        if (activeLeases[i]!.releaseAtMs <= redis.serverNowMs) {
          await activeLeases[i]!.release();
          activeLeases.splice(i, 1);
        }
      }

      const replica = elapsed % 10_000 === 0 ? apiReplicaA : apiReplicaB;
      const priority = elapsed % 30_000 === 0 ? "realtime" : "background";
      const res = await replica.tryAcquire({ priority });
      if (res.granted) {
        dispatchTimestamps.push(redis.serverNowMs);
        activeLeases.push({
          releaseAtMs: redis.serverNowMs + 12_000,
          release: res.lease.release,
        });
        maxObservedConcurrency = Math.max(maxObservedConcurrency, activeLeases.length);
      }
    }

    expect(dispatchTimestamps.length).toBeGreaterThan(8_000);
    expect(maxObservedConcurrency).toBeLessThanOrEqual(3);

    // Sliding 60-second window invariant across ALL 24 hours: MUST NEVER exceed 10 (hard cap)!
    let left = 0;
    let peakRolling60s = 0;
    for (let right = 0; right < dispatchTimestamps.length; right += 1) {
      while (dispatchTimestamps[right]! - dispatchTimestamps[left]! >= 60_000) {
        left += 1;
      }
      peakRolling60s = Math.max(peakRolling60s, right - left + 1);
    }
    expect(peakRolling60s).toBeLessThanOrEqual(10);
  });

  it("enforces background concurrency canary 1->2, realtime preemption, stale lease reaping, and anti-starvation aging", async () => {
    const startMs = Date.UTC(2026, 11, 29, 12, 0, 0);
    const redis = new MockAdmissionRedis(startMs);
    const controller = new GlobalAiAdmissionController({
      redis,
      redisRequired: true,
      backgroundMaxConcurrency: 1, // canary starts at 1
      leaseMs: 10_000,
      now: () => redis.serverNowMs,
    });

    // Canary = 1: only 1 background lease allowed; 2nd background blocked; realtime still jumps in!
    const bg1 = await controller.tryAcquire({ priority: "background" });
    expect(bg1.granted).toBe(true);
    const bg2Blocked = await controller.tryAcquire({ priority: "background" });
    expect(bg2Blocked.granted).toBe(false);
    if (!bg2Blocked.granted) expect(bg2Blocked.reason).toBe("background_concurrency_full");

    const rt1 = await controller.tryAcquire({ priority: "realtime" });
    expect(rt1.granted).toBe(true);

    // Step canary 1 -> 2: now a 2nd background lease succeeds while realtime still has 3rd slot!
    controller.setBackgroundMaxConcurrency(2);
    const bg2Allowed = await controller.tryAcquire({ priority: "background" });
    expect(bg2Allowed.granted).toBe(true);

    // Global 3/3 saturated now
    const rt2Blocked = await controller.tryAcquire({ priority: "realtime" });
    expect(rt2Blocked.granted).toBe(false);
    if (!rt2Blocked.granted) expect(rt2Blocked.reason).toBe("concurrency_full");

    // Simulate process crash (no release called) -> after leaseMs=10s expires, stale leases are reaped!
    redis.serverNowMs += 11_000;
    const afterCrash = await controller.tryAcquire({ priority: "realtime" });
    expect(afterCrash.granted).toBe(true);
    if (afterCrash.granted) {
      expect(await afterCrash.lease.renew(15_000)).toBe(true);
      await afterCrash.lease.release();
    }

    // Anti-starvation aging: long-waiting background overtakes fresh high-priority work, while realtime always wins
    expect(controller.effectivePriorityScore("realtime", 0)).toBe(0);
    expect(controller.effectivePriorityScore("background", 60_000)).toBeLessThan(
      controller.effectivePriorityScore("high", 0),
    );
  });

  it("fails closed on Redis outage so zero unaccounted external requests can be dispatched", async () => {
    const startMs = Date.UTC(2026, 11, 29, 12, 0, 0);
    const redis = new MockAdmissionRedis(startMs);
    const controller = new GlobalAiAdmissionController({
      redis,
      redisRequired: true,
      now: () => redis.serverNowMs,
    });

    redis.failing = true;
    const decision = await controller.tryAcquire({ priority: "realtime" });
    expect(decision.granted).toBe(false);
    if (!decision.granted) {
      expect(decision.reason).toBe("redis_unavailable");
    }
  });

  it("recovers rateMultiplier 0.25 -> 1.0 and restores backgroundSlotPenalty across clean success windows, then backs off again on new 429", async () => {
    let nowMs = Date.UTC(2026, 11, 30, 1, 0, 0);
    const controller = new GlobalAiAdmissionController({
      totalRpmLimit: 9,
      backgroundRpmLimit: 7,
      maxConcurrency: 3,
      backgroundMaxConcurrency: 2,
      cleanWindowMs: 60_000,
      cleanSuccessesPerStep: 3,
      now: () => nowMs,
    });

    // Drive rateMultiplier all the way down to floor 0.25 and penalize 1 background slot
    for (let i = 0; i < 7; i += 1) {
      await controller.recordRateLimitBackoff({
        cooldownUntilMs: nowMs + 60_000,
        throttleMultiplier: 0.8,
        dropBackgroundSlot: true,
      });
    }
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      rateMultiplier: 0.25,
      totalRpmLimit: 2,
      backgroundRpmLimit: 1,
      backgroundMaxConcurrency: 1,
      backgroundSlotPenalty: 1,
    });

    // Successes during cooldown MUST NOT recover prematurely
    nowMs += 30_000;
    for (let s = 0; s < 5; s += 1) {
      expect(controller.recordSuccess(nowMs).steppedUp).toBe(false);
    }
    expect(controller.effectiveLimits("normal", nowMs).rateMultiplier).toBe(0.25);

    // Move past cooldown (+30s = 60s total), still < cleanWindowMs after cooldown -> no step yet
    nowMs += 35_000;
    expect(controller.recordSuccess(nowMs).steppedUp).toBe(false);
    expect(controller.recordSuccess(nowMs).steppedUp).toBe(false);
    expect(controller.effectiveLimits("normal", nowMs).rateMultiplier).toBe(0.25);

    // Step across 7 clean windows (0.25 -> 0.313 -> 0.391 -> 0.489 -> 0.611 -> 0.764 -> 0.955 -> 1.0)
    // Window 1 already has 2 successes from t0+65s, so the 3rd success at t0+125s triggers step 1!
    const trajectory: number[] = [];
    nowMs += 60_000;
    const step1 = controller.recordSuccess(nowMs);
    expect(step1.steppedUp).toBe(true);
    trajectory.push(step1.rateMultiplier);

    for (let step = 1; step < 7; step += 1) {
      nowMs += 60_000;
      expect(controller.recordSuccess(nowMs).steppedUp).toBe(false);
      expect(controller.recordSuccess(nowMs).steppedUp).toBe(false);
      const outcome = controller.recordSuccess(nowMs);
      expect(outcome.steppedUp).toBe(true);
      trajectory.push(outcome.rateMultiplier);
    }
    expect(trajectory).toEqual([0.313, 0.391, 0.489, 0.611, 0.764, 0.955, 1]);
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      rateMultiplier: 1,
      totalRpmLimit: 9,
      backgroundRpmLimit: 7,
      backgroundMaxConcurrency: 2,
      backgroundSlotPenalty: 0,
    });

    // Another 429 hits after full recovery -> backs off immediately to 0.8 and penalizes bg slot again
    await controller.recordRateLimitBackoff({
      cooldownUntilMs: nowMs + 60_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      rateMultiplier: 0.8,
      totalRpmLimit: 7,
      backgroundRpmLimit: 5,
      backgroundMaxConcurrency: 1,
      backgroundSlotPenalty: 1,
    });

    // One clean window after cooldown restores 0.8 -> 1.0 and clears backgroundSlotPenalty -> 0
    nowMs += 120_000;
    controller.recordSuccess(nowMs);
    controller.recordSuccess(nowMs);
    const reRecovered = controller.recordSuccess(nowMs);
    expect(reRecovered).toEqual({
      steppedUp: true,
      rateMultiplier: 1,
      backgroundSlotPenalty: 0,
    });
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      totalRpmLimit: 9,
      backgroundRpmLimit: 7,
      backgroundMaxConcurrency: 2,
    });
  });

  it("also recovers gradually on idle clean windows when traffic is sparse", async () => {
    let nowMs = Date.UTC(2026, 11, 30, 2, 0, 0);
    const controller = new GlobalAiAdmissionController({
      totalRpmLimit: 9,
      backgroundRpmLimit: 7,
      maxConcurrency: 3,
      backgroundMaxConcurrency: 2,
      cleanWindowMs: 60_000,
      idleCleanWindowMs: 120_000,
      now: () => nowMs,
    });

    await controller.recordRateLimitBackoff({
      cooldownUntilMs: nowMs + 60_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    // Still in cooldown
    nowMs += 30_000;
    expect(controller.maybeRecoverOnCleanWindow(nowMs).steppedUp).toBe(false);
    // Past cooldown (60s) + full idleCleanWindowMs (120s)
    nowMs += 150_000;
    const recovered = controller.maybeRecoverOnCleanWindow(nowMs);
    expect(recovered).toEqual({
      steppedUp: true,
      rateMultiplier: 1,
      backgroundSlotPenalty: 0,
    });
    expect(controller.effectiveLimits("normal", nowMs).backgroundMaxConcurrency).toBe(2);
  });
});
