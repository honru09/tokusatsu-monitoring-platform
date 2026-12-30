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
      const baseBgMaxConc =
        args[18] !== undefined ? Number(args[18]) : bgMaxConc;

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
      const effectiveBgLimit =
        this.active.size > this.activeBg.size
          ? Math.min(bgMaxConc, baseBgMaxConc)
          : bgMaxConc;
      if (priority === "background" && this.activeBg.size >= effectiveBgLimit) {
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

  it("R9: borrows slot 3 after 60s realtime idle with no 15m 429, drops back to 2 immediately on realtime arrival without killing in-flight leases, and honors env rollback", async () => {
    let nowMs = Date.UTC(2026, 11, 30, 12, 0, 0);
    const redis = new MockAdmissionRedis(nowMs);
    const controller = new GlobalAiAdmissionController({
      redis,
      redisRequired: true,
      backgroundMaxConcurrency: 2,
      idleSlotBorrowEnabled: true,
      idleSlotBorrowIdleMs: 60_000,
      idleSlotBorrow429CooldownMs: 15 * 60_000,
      leaseMs: 30_000,
      now: () => nowMs,
    });

    // At startup (t=0): warmup < 60s -> base 2, borrowedSlot=false
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      backgroundRpmLimit: 8,
      totalRpmLimit: 9,
      hardRpmLimit: 10,
      backgroundMaxConcurrency: 2,
      effectiveBgConcurrency: 2,
      borrowedSlot: false,
      borrowBlockedReason: "startup_idle_warmup",
    });

    // Advance 60s with no realtime traffic and no 429 -> borrows 3rd slot!
    nowMs += 60_000;
    redis.serverNowMs = nowMs;
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      backgroundMaxConcurrency: 2,
      effectiveBgConcurrency: 3,
      borrowedSlot: true,
      borrowBlockedReason: null,
    });

    // All 3 background leases can run concurrently
    const bg1 = await controller.tryAcquire({ priority: "background" });
    const bg2 = await controller.tryAcquire({ priority: "background" });
    const bg3 = await controller.tryAcquire({ priority: "background" });
    expect(bg1.granted && bg2.granted && bg3.granted).toBe(true);

    // Realtime arrives while all 3 bg slots are busy:
    // 1) Realtime sees concurrency_full right now,
    // 2) borrowedSlot IMMEDIATELY drops to false and effectiveBgConcurrency to 2,
    // 3) All 3 in-flight bg leases stay alive (not killed) and can still renew!
    const rtBlocked = await controller.tryAcquire({ priority: "realtime" });
    expect(rtBlocked.granted).toBe(false);
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      backgroundMaxConcurrency: 2,
      effectiveBgConcurrency: 2,
      borrowedSlot: false,
      borrowBlockedReason: "recent_realtime_activity",
    });
    if (bg1.granted && bg2.granted && bg3.granted) {
      expect(await bg3.lease.renew(30_000)).toBe(true);

      // One bg finishes -> 2 bg remain in-flight; a new bg is blocked at 2, while realtime immediately acquires slot 3!
      await bg1.lease.release();
      const bg4Blocked = await controller.tryAcquire({ priority: "background" });
      expect(bg4Blocked.granted).toBe(false);
      if (!bg4Blocked.granted) {
        expect(bg4Blocked.reason).toBe("background_concurrency_full");
      }

      const rtGranted = await controller.tryAcquire({ priority: "realtime" });
      expect(rtGranted.granted).toBe(true);
      expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
        effectiveBgConcurrency: 2,
        borrowedSlot: false,
        borrowBlockedReason: "realtime_in_flight",
      });

      // Release remaining bg and realtime at t + 5s
      nowMs += 5_000;
      redis.serverNowMs = nowMs;
      await bg2.lease.release();
      await bg3.lease.release();
      if (rtGranted.granted) await rtGranted.lease.release();
    }

    // 59s after realtime release: still blocked (<60s)
    nowMs += 59_000;
    redis.serverNowMs = nowMs;
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      effectiveBgConcurrency: 2,
      borrowedSlot: false,
      borrowBlockedReason: "recent_realtime_activity",
    });

    // 60s after realtime release: borrowing re-activates
    nowMs += 1_000;
    redis.serverNowMs = nowMs;
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      effectiveBgConcurrency: 3,
      borrowedSlot: true,
      borrowBlockedReason: null,
    });

    // Env rollback: disabling idleSlotBorrowEnabled immediately drops back to 2
    controller.setIdleSlotBorrowEnabled(false);
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      effectiveBgConcurrency: 2,
      borrowedSlot: false,
      borrowBlockedReason: "disabled",
    });
    controller.setIdleSlotBorrowEnabled(true);

    // Quota degraded/stopped never borrows
    expect(controller.effectiveLimits("degraded", nowMs)).toMatchObject({
      effectiveBgConcurrency: 1,
      borrowedSlot: false,
      borrowBlockedReason: "quota_not_normal",
    });
  });

  it("R9: blocks idle slot borrowing for full 15 minutes after a rate-limit 429 even after rateMultiplier recovers to 1.0, and supports bg RPM 8 -> 7 rollback", async () => {
    let nowMs = Date.UTC(2026, 11, 30, 14, 0, 0);
    const controller = new GlobalAiAdmissionController({
      totalRpmLimit: 9,
      backgroundRpmLimit: 8,
      maxConcurrency: 3,
      backgroundMaxConcurrency: 2,
      idleSlotBorrowEnabled: true,
      idleSlotBorrowIdleMs: 60_000,
      idleSlotBorrow429CooldownMs: 15 * 60_000,
      cleanWindowMs: 60_000,
      cleanSuccessesPerStep: 2,
      now: () => nowMs,
    });

    // Warm up 60s -> borrowing active with default bgRpmLimit=8
    nowMs += 60_000;
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      backgroundRpmLimit: 8,
      effectiveBgConcurrency: 3,
      borrowedSlot: true,
    });

    // Hit 1 rate-limit 429: backs off bgRpm (floor(8*0.8)=6), bgConc=1, borrowedSlot=false
    await controller.recordRateLimitBackoff({
      cooldownUntilMs: nowMs + 60_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      rateMultiplier: 0.8,
      backgroundRpmLimit: 6,
      backgroundMaxConcurrency: 1,
      effectiveBgConcurrency: 1,
      borrowedSlot: false,
      borrowBlockedReason: "cooldown_active",
    });

    // 2 minutes later: clean successes restore rateMultiplier=1.0, bgRpm=8, bgConc=2,
    // BUT 15-minute 429 guard still blocks borrowing slot 3!
    nowMs += 125_000;
    controller.recordSuccess(nowMs);
    controller.recordSuccess(nowMs);
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      rateMultiplier: 1,
      backgroundRpmLimit: 8,
      backgroundMaxConcurrency: 2,
      effectiveBgConcurrency: 2,
      borrowedSlot: false,
      borrowBlockedReason: "recent_rate_limit_429",
    });

    // After full 15 minutes from 429 with no new 429 -> borrowing re-opens!
    nowMs += 15 * 60_000 - 125_000;
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      backgroundRpmLimit: 8,
      effectiveBgConcurrency: 3,
      borrowedSlot: true,
      borrowBlockedReason: null,
    });

    // Operator env rollback AI_BACKGROUND_RPM_LIMIT=7 takes effect cleanly
    controller.setBackgroundRpmLimit(7);
    expect(controller.effectiveLimits("normal", nowMs).backgroundRpmLimit).toBe(7);
  });

  it("R10: tracks true activeCount/recentWindowCount in Redis mode and computes exact 15-minute in-flight slot-second utilization", async () => {
    let nowMs = Date.UTC(2026, 11, 30, 13, 0, 0);
    const redis = new MockAdmissionRedis(nowMs);
    const controller = new GlobalAiAdmissionController({
      redis,
      redisRequired: true,
      backgroundMaxConcurrency: 2,
      idleSlotBorrowEnabled: true,
      idleSlotBorrowIdleMs: 60_000,
      leaseMs: 60_000,
      now: () => nowMs,
    });

    // Advance 60s so 3rd slot borrow is active (createdAtMs = 13:00:00, now = 13:01:00)
    nowMs += 60_000;
    redis.serverNowMs = nowMs;

    // Acquire 3 concurrent background leases in Redis mode
    const a1 = await controller.tryAcquire({ priority: "background" });
    const a2 = await controller.tryAcquire({ priority: "background" });
    const a3 = await controller.tryAcquire({ priority: "background" });
    expect(a1.granted && a2.granted && a3.granted).toBe(true);

    // Redis-mode diagnostics MUST reflect real activeCount=3, activeBackgroundCount=3 (no longer stuck at 0!)
    const midDiag = controller.localDiagnostics(nowMs, "normal");
    expect(midDiag.mode).toBe("redis");
    expect(midDiag.activeCount).toBe(3);
    expect(midDiag.activeBackgroundCount).toBe(3);
    expect(midDiag.recentWindowCount).toBe(3);
    expect(midDiag.recentBackgroundCount).toBe(3);

    // Hold all 3 slots for 30s -> 90 slot-seconds of full 3-slot saturation
    nowMs += 30_000;
    redis.serverNowMs = nowMs;
    if (a1.granted && a2.granted && a3.granted) {
      await a1.lease.release();
      // Hold remaining 2 slots for another 10s -> +20 slot-seconds
      nowMs += 10_000;
      redis.serverNowMs = nowMs;
      await a2.lease.release();
      await a3.lease.release();
    }

    // Leave 20s idle after release -> total elapsed since createdAt = 120s
    // (60s warmup idle + 30s @ 3 slots + 10s @ 2 slots + 20s idle = 110 slot-sec out of 360 available)
    nowMs += 20_000;
    redis.serverNowMs = nowMs;
    const afterDiag = controller.localDiagnostics(nowMs, "normal");
    expect(afterDiag.activeCount).toBe(0);
    expect(afterDiag.activeBackgroundCount).toBe(0);
    expect(afterDiag.slotUtilization15m).toMatchObject({
      windowSeconds: 900,
      effectiveWindowSeconds: 120,
      inFlightSlotSeconds: 110,
      bgInFlightSlotSeconds: 110,
      availableSlotSeconds: 360,
      effectiveBgAvailableSlotSeconds: 360,
      fullSaturationSeconds: 30,
      activeBusySeconds: 40,
      zeroActiveIdleSeconds: 80,
      completedRequests: 3,
    });
    expect(afterDiag.slotUtilization15m.utilizationRatio).toBeCloseTo(110 / 360, 3);
    expect(afterDiag.slotUtilization15m.avgConcurrency).toBeCloseTo(110 / 120, 2);
    expect(afterDiag.slotUtilization15m.avgServiceSeconds).toBeCloseTo(110 / 3, 1);
    expect(afterDiag.slotUtilization15m.effectiveRpm).toBeCloseTo(1.5, 2);
  });

  it("R12: keeps rateMultiplier=1 & effBg=3 in clean no-429 window and self-heals post-429 backoff via tryAcquire without locking", async () => {
    let nowMs = Date.UTC(2026, 11, 30, 15, 0, 0);
    const redis = new MockAdmissionRedis(nowMs);
    const controller = new GlobalAiAdmissionController({
      redis,
      redisRequired: true,
      totalRpmLimit: 9,
      backgroundRpmLimit: 8,
      maxConcurrency: 3,
      backgroundMaxConcurrency: 2,
      idleSlotBorrowEnabled: true,
      idleSlotBorrowIdleMs: 60_000,
      idleSlotBorrow429CooldownMs: 15 * 60_000,
      cleanWindowMs: 60_000,
      idleCleanWindowMs: 120_000,
      cleanSuccessesPerStep: 3,
      leaseMs: 30_000,
      now: () => nowMs,
    });

    // Clean window (zero 429): rateMultiplier stays 1 and effBg=3 after 60s warmup
    nowMs += 60_000;
    redis.serverNowMs = nowMs;
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      rateMultiplier: 1,
      backgroundSlotPenalty: 0,
      effectiveBgConcurrency: 3,
      borrowedSlot: true,
      borrowBlockedReason: null,
    });

    // Trigger 2 consecutive 429 backoffs (1.0 -> 0.8 -> 0.64, bgSlotPenalty=1)
    await controller.recordRateLimitBackoff({
      cooldownUntilMs: nowMs + 60_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    await controller.recordRateLimitBackoff({
      cooldownUntilMs: nowMs + 60_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      rateMultiplier: 0.64,
      backgroundSlotPenalty: 1,
      effectiveBgConcurrency: 1,
      borrowedSlot: false,
    });

    // Even WITHOUT calling maybeRecoverOnCleanWindow timer or recordSuccess,
    // clean acquires after cooldown + idleCleanWindowMs self-heal 0.64 -> 0.8 -> 1.0
    nowMs += 60_000 + 120_000;
    redis.serverNowMs = nowMs;
    const firstLease = await controller.tryAcquire({ priority: "background" });
    expect(firstLease.granted).toBe(true);
    if (firstLease.granted) await firstLease.lease.release();
    expect(controller.effectiveLimits("normal", nowMs).rateMultiplier).toBe(0.8);

    nowMs += 120_000;
    redis.serverNowMs = nowMs;
    const secondLease = await controller.tryAcquire({ priority: "background" });
    expect(secondLease.granted).toBe(true);
    if (secondLease.granted) await secondLease.lease.release();
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      rateMultiplier: 1,
      backgroundSlotPenalty: 0,
      effectiveBgConcurrency: 2,
      borrowedSlot: false,
      borrowBlockedReason: "recent_rate_limit_429",
    });

    // Once 15m 429 guard clears with zero new 429s -> effBg=3 restores cleanly
    nowMs += 15 * 60_000;
    redis.serverNowMs = nowMs;
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      rateMultiplier: 1,
      backgroundSlotPenalty: 0,
      effectiveBgConcurrency: 3,
      borrowedSlot: true,
      borrowBlockedReason: null,
    });
  });

  it("R13: stepped 429 recovery probes effBg 2->3 after 2m short cooldown + 3 clean successes under conservative RPM/spacing guardrails, exits early at 6 clean successes, escalates on repeat probe 429, and rolls back to 15m lock", async () => {
    let nowMs = Date.UTC(2026, 11, 31, 1, 0, 0);
    const redis = new MockAdmissionRedis(nowMs);
    const controller = new GlobalAiAdmissionController({
      redis,
      redisRequired: true,
      hardRpmLimit: 10,
      totalRpmLimit: 9,
      backgroundRpmLimit: 8,
      maxConcurrency: 3,
      backgroundMaxConcurrency: 2,
      idleSlotBorrowEnabled: true,
      idleSlotBorrowIdleMs: 60_000,
      idleSlotBorrow429CooldownMs: 15 * 60_000,
      stepped429RecoveryEnabled: true,
      idleSlotBorrow429ShortCooldownMs: 120_000,
      idleSlotBorrow429ProbeCleanStreak: 3,
      idleSlotBorrow429FullCleanStreak: 6,
      idleSlotBorrow429ProbeBgRpm: 7,
      idleSlotBorrow429ProbeMinSpacingMs: 7_500,
      cleanWindowMs: 30_000,
      cleanSuccessesPerStep: 2,
      leaseMs: 30_000,
      now: () => nowMs,
    });

    // Warm up 60s -> normal effBg=3, bgRpm=8
    nowMs += 60_000;
    redis.serverNowMs = nowMs;
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      effectiveBgConcurrency: 3,
      backgroundRpmLimit: 8,
      borrowedSlot: true,
      rateLimitRecovery: { stage: "normal", probeActive: false },
    });

    // Trigger 2 consecutive 429s -> rateMultiplier=0.64, bgSlotPenalty=1, effBg=1, stage="cooldown"
    await controller.recordRateLimitBackoff({
      cooldownUntilMs: nowMs + 60_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    await controller.recordRateLimitBackoff({
      cooldownUntilMs: nowMs + 60_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      rateMultiplier: 0.64,
      backgroundSlotPenalty: 1,
      effectiveBgConcurrency: 1,
      borrowedSlot: false,
      rateLimitRecovery: { stage: "cooldown", escalationLevel: 1 },
    });

    // Step 1 (cooldown 60s + 30s cleanWindow = 90s): 2 clean successes -> rateMultiplier 0.64->0.8 AND bgSlotPenalty 1->0 (effBg 1->2!)
    nowMs += 90_000;
    redis.serverNowMs = nowMs;
    controller.recordSuccess(nowMs);
    const step1 = controller.recordSuccess(nowMs);
    expect(step1).toEqual({ steppedUp: true, rateMultiplier: 0.8, backgroundSlotPenalty: 0 });
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      rateMultiplier: 0.8,
      backgroundSlotPenalty: 0,
      effectiveBgConcurrency: 2,
      rateLimitRecovery: { stage: "rate_rebound", post429CleanSuccessStreak: 2 },
    });

    // Step 2 (+30s = 120s): 2 more clean successes -> rateMultiplier 0.8->1.0!
    // Because escalationLevel=1 (2 recent 429s), activeShortCooldownMs = 120s * 2.5 = 300s (5m)
    nowMs += 30_000;
    redis.serverNowMs = nowMs;
    controller.recordSuccess(nowMs);
    controller.recordSuccess(nowMs);
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      rateMultiplier: 1,
      effectiveBgConcurrency: 2,
      borrowedSlot: false,
      borrowBlockedReason: "recent_rate_limit_429",
      rateLimitRecovery: {
        stage: "borrow_short_cooldown",
        activeShortCooldownMs: 300_000,
        post429CleanSuccessStreak: 4,
      },
    });

    // Advance past 300s short cooldown (+180s = 300s since 429, streak=4 >= probeTarget=3, < fullTarget=6):
    // Enters borrow_probe: effBg 2->3 with conservative bgRpm=7 and 7500ms min spacing (never > hardRpm 10 / bgRpm 8)!
    nowMs += 180_000;
    redis.serverNowMs = nowMs;
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      hardRpmLimit: 10,
      totalRpmLimit: 9,
      backgroundRpmLimit: 7,
      effectiveBgConcurrency: 3,
      borrowedSlot: true,
      borrowBlockedReason: null,
      probeMinSpacingMs: 7_500,
      rateLimitRecovery: {
        stage: "borrow_probe",
        probeActive: true,
        probeBgRpmCap: 7,
        probeMinSpacingMs: 7_500,
      },
    });

    // During borrow_probe, tryAcquire enforces 7500ms spacing so slot 3 cannot burst!
    const p1 = await controller.tryAcquire({ priority: "background" });
    expect(p1.granted).toBe(true);
    const p2TooFast = await controller.tryAcquire({ priority: "background" });
    expect(p2TooFast.granted).toBe(false);
    if (!p2TooFast.granted) {
      expect(p2TooFast.reason).toBe("pacing_spacing");
    }
    nowMs += 7_500;
    redis.serverNowMs = nowMs;
    const p2Ok = await controller.tryAcquire({ priority: "background" });
    expect(p2Ok.granted).toBe(true);
    if (p1.granted) await p1.lease.release();
    if (p2Ok.granted) await p2Ok.lease.release();

    // 2 more clean successes (total 6 >= fullCleanStreakTarget=6): exits recovery early -> full bgRpm=8, effBg=3, 0 spacing!
    controller.recordSuccess(nowMs);
    controller.recordSuccess(nowMs);
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      backgroundRpmLimit: 8,
      effectiveBgConcurrency: 3,
      borrowedSlot: true,
      probeMinSpacingMs: 0,
      rateLimitRecovery: {
        stage: "normal",
        probeActive: false,
        post429CleanSuccessStreak: 6,
      },
    });

    // K19 rollback: disabling stepped recovery restores legacy 15m full lock
    controller.setStepped429RecoveryPolicy({ enabled: false });
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      effectiveBgConcurrency: 2,
      borrowedSlot: false,
      borrowBlockedReason: "recent_rate_limit_429",
    });
  });

  it("R13: single 429 probes slot 3 after 2m short cooldown + 3 clean successes, and escalates cooldown immediately if a 429 hits during borrow_probe", async () => {
    let nowMs = Date.UTC(2026, 11, 31, 2, 0, 0);
    const controller = new GlobalAiAdmissionController({
      backgroundRpmLimit: 8,
      backgroundMaxConcurrency: 2,
      idleSlotBorrowEnabled: true,
      idleSlotBorrowIdleMs: 60_000,
      idleSlotBorrow429CooldownMs: 15 * 60_000,
      stepped429RecoveryEnabled: true,
      idleSlotBorrow429ShortCooldownMs: 120_000,
      idleSlotBorrow429ProbeCleanStreak: 3,
      idleSlotBorrow429FullCleanStreak: 6,
      cleanWindowMs: 30_000,
      cleanSuccessesPerStep: 2,
      now: () => nowMs,
    });

    nowMs += 60_000;
    await controller.recordRateLimitBackoff({
      cooldownUntilMs: nowMs + 60_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });

    // After 120s short cooldown + 3 clean successes -> immediately probes slot 3 (effBg=3)
    nowMs += 120_000;
    controller.recordSuccess(nowMs);
    controller.recordSuccess(nowMs); // restores 0.8->1.0 & bgSlotPenalty=0
    controller.recordSuccess(nowMs); // streak=3 -> enters borrow_probe!
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      effectiveBgConcurrency: 3,
      borrowedSlot: true,
      backgroundRpmLimit: 7,
      rateLimitRecovery: {
        stage: "borrow_probe",
        escalationLevel: 0,
        activeShortCooldownMs: 120_000,
        probeActive: true,
      },
    });

    // A new 429 hits DURING borrow_probe -> escalates to level 2 (full 15m lock) to protect 429 baseline!
    await controller.recordRateLimitBackoff({
      cooldownUntilMs: nowMs + 60_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    expect(controller.effectiveLimits("normal", nowMs).rateLimitRecovery).toMatchObject({
      stage: "cooldown",
      escalationLevel: 2,
      activeShortCooldownMs: 15 * 60_000,
      probeActive: false,
    });
  });

  it("R14: attributes every zero-active idle interval to mutually exclusive root causes (startup_warmup, prefetch_miss_or_db_fetch, persist_or_dispatch_gap, cooldown_429, no_pending_work, worker_poll_or_unscheduled)", async () => {
    let nowMs = Date.UTC(2026, 11, 31, 5, 0, 0);
    const controller = new GlobalAiAdmissionController({
      backgroundRpmLimit: 8,
      backgroundMaxConcurrency: 2,
      idleSlotBorrowEnabled: true,
      idleSlotBorrowIdleMs: 60_000,
      now: () => nowMs,
    });

    // 1. 10s cold startup before first lease -> startup_warmup
    nowMs += 10_000;
    const l1 = await controller.tryAcquire({ priority: "background", leaseMs: 60_000 });
    expect(l1.granted).toBe(true);
    nowMs += 20_000;
    if (l1.granted) await l1.lease.release();

    // 2. 3s short persist handoff gap -> persist_or_dispatch_gap
    controller.recordIdleHint("persist_handoff", nowMs, nowMs + 2_000);
    nowMs += 3_000;
    const l2 = await controller.tryAcquire({ priority: "background", leaseMs: 60_000 });
    expect(l2.granted).toBe(true);
    nowMs += 15_000;
    if (l2.granted) await l2.lease.release();

    // 3. 8s cold DB fetch / prefetch miss -> prefetch_miss_or_db_fetch
    controller.recordIdleHint("prefetch_miss_or_db_fetch", nowMs + 500, nowMs + 7_500);
    nowMs += 8_000;
    const l3 = await controller.tryAcquire({ priority: "background", leaseMs: 60_000 });
    expect(l3.granted).toBe(true);
    nowMs += 15_000;
    if (l3.granted) await l3.lease.release();

    // 4. 20s 429 cooldown -> cooldown_429
    await controller.recordRateLimitBackoff({
      cooldownUntilMs: nowMs + 20_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    nowMs += 20_000;
    const l4 = await controller.tryAcquire({ priority: "background", leaseMs: 60_000 });
    expect(l4.granted).toBe(true);
    nowMs += 10_000;
    if (l4.granted) await l4.lease.release();

    // 5. 12s unscheduled worker poll gap -> worker_poll_or_unscheduled
    nowMs += 12_000;

    const snap = controller.slotUtilizationSnapshot(nowMs, "normal");
    expect(snap.zeroIdleReasons.totalIdleIntervals).toBe(5);
    expect(snap.zeroIdleReasons.totalIdleSeconds).toBeCloseTo(53, 1);
    expect(snap.zeroIdleReasons.byReason.startup_warmup).toEqual({
      count: 1,
      seconds: 10,
    });
    expect(snap.zeroIdleReasons.byReason.persist_or_dispatch_gap).toEqual({
      count: 1,
      seconds: 3,
    });
    expect(snap.zeroIdleReasons.byReason.prefetch_miss_or_db_fetch).toEqual({
      count: 1,
      seconds: 8,
    });
    expect(snap.zeroIdleReasons.byReason.cooldown_429).toEqual({
      count: 1,
      seconds: 20,
    });
    expect(snap.zeroIdleReasons.byReason.worker_poll_or_unscheduled).toEqual({
      count: 1,
      seconds: 12,
    });
    expect(snap.zeroActiveIdleSeconds).toBeCloseTo(
      snap.zeroIdleReasons.totalIdleSeconds,
      1,
    );
  });

  it("R15: unlocks cold-boot slot-3 borrow after 10s startup warmup while preserving full 60s realtime protection, wakes lease waiters event-driven, and retains 60m utilization spans", async () => {
    let nowMs = Date.UTC(2026, 11, 31, 6, 0, 0);
    const controller = new GlobalAiAdmissionController({
      backgroundRpmLimit: 8,
      backgroundMaxConcurrency: 2,
      idleSlotBorrowEnabled: true,
      idleSlotBorrowIdleMs: 60_000,
      idleSlotBorrowStartupWarmupMs: 10_000,
      now: () => nowMs,
    });

    // At t=5s (<10s), cold boot still blocks with startup_idle_warmup
    nowMs += 5_000;
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      effectiveBgConcurrency: 2,
      borrowedSlot: false,
      borrowBlockedReason: "startup_idle_warmup",
    });

    // At t=10s (zero realtime traffic), cold-boot warmup finishes and slot 3 unlocks!
    nowMs += 5_000;
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      effectiveBgConcurrency: 3,
      borrowedSlot: true,
      borrowBlockedReason: null,
    });

    // Real realtime traffic immediately revokes borrow AND enforces FULL 60s idle window!
    const rt = await controller.tryAcquire({ priority: "realtime", leaseMs: 10_000 });
    expect(rt.granted).toBe(true);
    if (rt.granted) await rt.lease.release();
    nowMs += 20_000; // 20s after realtime (>10s startup, <60s realtime cooldown)
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      effectiveBgConcurrency: 2,
      borrowedSlot: false,
      borrowBlockedReason: "recent_realtime_activity",
    });
    nowMs += 40_000; // 60s after realtime -> slot 3 re-enabled
    expect(controller.effectiveLimits("normal", nowMs).borrowedSlot).toBe(true);

    // Event-driven waitForLeaseRelease wakes immediately (<100ms) when lease releases
    const bg = await controller.tryAcquire({ priority: "background", leaseMs: 30_000 });
    expect(bg.granted).toBe(true);
    const waitPromise = controller.waitForLeaseRelease(2_000);
    setTimeout(() => {
      if (bg.granted) void bg.lease.release();
    }, 15);
    await expect(waitPromise).resolves.toBe(true);

    // 60m utilization retention: span from 30 minutes ago is still included in 60m snapshot
    nowMs += 30 * 60_000;
    const snap60 = controller.slotUtilizationSnapshot(nowMs, "normal", 60 * 60_000);
    expect(snap60.windowSeconds).toBe(3600);
    expect(snap60.windowActualSeconds).toBeCloseTo(1870, 0);
    expect(snap60.isFullWindow).toBe(false);
    expect(snap60.startupWarmupSeconds).toBe(10);
    expect(snap60.completedRequests).toBeGreaterThanOrEqual(2);
  });

  it("R16: enforces global dispatch pacing (minSpacingMs=4500ms) across Redis & local modes, keeps realtime unblocked, and reports burst metrics + pre-429 60s burst snapshot", async () => {
    let nowMs = Date.UTC(2026, 11, 31, 7, 0, 0);
    const redis = new MockAdmissionRedis(nowMs);
    const controller = new GlobalAiAdmissionController({
      redis,
      redisRequired: true,
      hardRpmLimit: 10,
      totalRpmLimit: 9,
      backgroundRpmLimit: 8,
      maxConcurrency: 3,
      backgroundMaxConcurrency: 2,
      idleSlotBorrowEnabled: true,
      idleSlotBorrowIdleMs: 60_000,
      idleSlotBorrowStartupWarmupMs: 10_000,
      dispatchPacingEnabled: true,
      dispatchMinSpacingMs: 4_500,
      concurrencyRampEnabled: false,
      idleSlotBorrow429ProbeMinSpacingMs: 8_000,
      leaseMs: 60_000,
      now: () => nowMs,
    });

    // Advance 15s so slot-3 borrow is active
    nowMs += 15_000;
    redis.serverNowMs = nowMs;

    // 1st background dispatch succeeds immediately at t=15s
    const d1 = await controller.tryAcquire({ priority: "background" });
    expect(d1.granted).toBe(true);

    // 2nd background dispatch 500ms later is rejected with pacing_spacing (wait=4000ms)
    nowMs += 500;
    redis.serverNowMs = nowMs;
    const d2Early = await controller.tryAcquire({ priority: "background" });
    expect(d2Early.granted).toBe(false);
    if (!d2Early.granted) {
      expect(d2Early.reason).toBe("pacing_spacing");
      expect(d2Early.waitMs).toBe(4_000);
    }
    controller.recordPacingWait(4_000, nowMs + 4_000);

    // Realtime bypasses background pacing immediately at t+500ms AND updates last_dispatch!
    const rt = await controller.tryAcquire({ priority: "realtime" });
    expect(rt.granted).toBe(true);
    if (rt.granted) await rt.lease.release();

    // 2s after realtime (2.5s after d1), background must still respect 4500ms spacing from realtime!
    nowMs += 2_000;
    redis.serverNowMs = nowMs;
    const d2AfterRtEarly = await controller.tryAcquire({ priority: "background" });
    expect(d2AfterRtEarly.granted).toBe(false);
    if (!d2AfterRtEarly.granted) {
      expect(d2AfterRtEarly.reason).toBe("pacing_spacing");
      expect(d2AfterRtEarly.waitMs).toBe(2_500);
    }
    controller.recordPacingWait(2_500, nowMs + 2_500);

    // Advance 2500ms (total 4500ms since realtime): background granted!
    nowMs += 2_500;
    redis.serverNowMs = nowMs;
    const d2Ok = await controller.tryAcquire({ priority: "background" });
    expect(d2Ok.granted).toBe(true);

    // Advance 4500ms: 3rd background granted after realtime idle window or slot release
    nowMs += 4_500;
    redis.serverNowMs = nowMs;
    if (d1.granted) await d1.lease.release();
    const d3Ok = await controller.tryAcquire({ priority: "background" });
    expect(d3Ok.granted).toBe(true);

    // Check 15m burst metrics BEFORE 429
    const burstBefore = controller.burstMetricsSnapshot(nowMs);
    expect(burstBefore.dispatches15m).toBe(4);
    expect(burstBefore.pacingDenials15m).toBe(2);
    expect(burstBefore.pacingWaitMs15m).toBe(6_500);
    expect(burstBefore.avgPacingWaitMs15m).toBe(3_250);
    expect(burstBefore.maxDispatchesIn1s15m).toBe(2); // d1 + realtime within 500ms
    expect(burstBefore.maxDispatchesIn5s15m).toBe(2); // pacing prevents >2 in any <5s window
    expect(burstBefore.peakConcurrency15m).toBe(2);

    // Simulate a 429 at nowMs -> captures 60s pre-429 burst snapshot!
    await controller.recordRateLimitBackoff({
      cooldownUntilMs: nowMs + 60_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    const diagAfter429 = controller.localDiagnostics(nowMs, "normal");
    expect(diagAfter429.burstMetrics15m.recent429BurstSnapshots).toHaveLength(1);
    const snap429 = diagAfter429.burstMetrics15m.recent429BurstSnapshots[0]!;
    expect(snap429.windowSeconds).toBe(60);
    expect(snap429.dispatchesIn60s).toBe(4);
    expect(snap429.dispatchOffsetsSec).toEqual([-9.5, -9, -4.5, 0]);
    expect(snap429.peakConcurrencyIn60s).toBeGreaterThanOrEqual(2);
    expect(snap429.stageAt429).toBe("normal");

    // During post-429 recovery stages (including borrow_short_cooldown!), probeMinSpacingMs is non-zero 8000ms
    // AND activeMinSpacingMs enforces 8000ms!
    nowMs += 90_000;
    redis.serverNowMs = nowMs;
    controller.recordSuccess(nowMs);
    controller.recordSuccess(nowMs); // recovers 0.8->1.0, bgSlotPenalty 1->0 -> borrow_short_cooldown
    const recoveryLimits = controller.effectiveLimits("normal", nowMs);
    expect(recoveryLimits.rateLimitRecovery.stage).toBe("borrow_short_cooldown");
    expect(recoveryLimits.rateLimitRecovery.probeMinSpacingMs).toBe(8_000);
    expect(recoveryLimits.rateLimitRecovery.activeMinSpacingMs).toBe(8_000);
    expect(recoveryLimits.effectiveDispatchMinSpacingMs).toBe(8_000);
    expect(recoveryLimits.hardRpmLimit).toBe(10);
    expect(recoveryLimits.backgroundRpmLimit).toBeLessThanOrEqual(8);

    // K19 rollback: disabling pacing clears steady-state spacing immediately
    controller.setDispatchPacingPolicy({ enabled: false });
    expect(controller.effectiveLimits("normal", nowMs).pacing.enabled).toBe(false);
    expect(controller.effectiveLimits("normal", nowMs).effectiveDispatchMinSpacingMs).toBe(0);

    if (d2Ok.granted) await d2Ok.lease.release();
    if (d3Ok.granted) await d3Ok.lease.release();
  });

  it("R16: staggers concurrency ramp-up (+10s per slot) on cold startup, post-429 recovery, and borrow restore while snapping down immediately on realtime or 429", async () => {
    let nowMs = Date.UTC(2026, 11, 31, 8, 0, 0);
    const redis = new MockAdmissionRedis(nowMs);
    const controller = new GlobalAiAdmissionController({
      redis,
      redisRequired: true,
      hardRpmLimit: 10,
      totalRpmLimit: 9,
      backgroundRpmLimit: 8,
      maxConcurrency: 3,
      backgroundMaxConcurrency: 2,
      idleSlotBorrowEnabled: true,
      idleSlotBorrowIdleMs: 60_000,
      idleSlotBorrowStartupWarmupMs: 10_000,
      idleSlotBorrow429CooldownMs: 15 * 60_000,
      stepped429RecoveryEnabled: true,
      idleSlotBorrow429ShortCooldownMs: 120_000,
      idleSlotBorrow429ProbeCleanStreak: 3,
      idleSlotBorrow429FullCleanStreak: 6,
      idleSlotBorrow429ProbeBgRpm: 7,
      idleSlotBorrow429ProbeMinSpacingMs: 8_000,
      dispatchPacingEnabled: true,
      dispatchMinSpacingMs: 4_500,
      concurrencyRampEnabled: true,
      concurrencyRampStaggerMs: 10_000,
      cleanWindowMs: 30_000,
      cleanSuccessesPerStep: 2,
      leaseMs: 60_000,
      now: () => nowMs,
    });

    // t=0s (cold start): base target is 2, ramp holds effBg=1 for 10s
    const at0 = controller.effectiveLimits("normal", nowMs);
    expect(at0.effectiveBgConcurrency).toBe(1);
    expect(at0.rampState).toMatchObject({
      enabled: true,
      active: true,
      targetBgConcurrency: 2,
      rampedBgConcurrency: 1,
      staggerMs: 10_000,
      reason: "startup",
      nextSlotUnlockInMs: 10_000,
    });

    // Slot 1 acquired at t=0s; 2nd background at t=5s (past 4.5s pacing!) still blocked by ramp=1!
    const s1 = await controller.tryAcquire({ priority: "background" });
    expect(s1.granted).toBe(true);
    nowMs += 5_000;
    redis.serverNowMs = nowMs;
    const s2Early = await controller.tryAcquire({ priority: "background" });
    expect(s2Early.granted).toBe(false);
    if (!s2Early.granted) {
      expect(s2Early.reason).toBe("background_concurrency_full");
    }

    // t=10s: slot 2 unlocks AND startup borrow warmup (10s) raises target to 3 -> ramp holds at 2 for another +10s!
    nowMs += 5_000;
    redis.serverNowMs = nowMs;
    const at10 = controller.effectiveLimits("normal", nowMs);
    expect(at10.effectiveBgConcurrency).toBe(2);
    expect(at10.rampState).toMatchObject({
      active: true,
      targetBgConcurrency: 3,
      rampedBgConcurrency: 2,
      nextSlotUnlockInMs: 10_000,
    });
    const s2 = await controller.tryAcquire({ priority: "background" });
    expect(s2.granted).toBe(true);

    // t=20s: slot 3 unlocks cleanly!
    nowMs += 10_000;
    redis.serverNowMs = nowMs;
    const at20 = controller.effectiveLimits("normal", nowMs);
    expect(at20.effectiveBgConcurrency).toBe(3);
    expect(at20.rampState).toMatchObject({
      active: false,
      targetBgConcurrency: 3,
      rampedBgConcurrency: 3,
      reason: "none",
      nextSlotUnlockInMs: 0,
    });
    const s3 = await controller.tryAcquire({ priority: "background" });
    expect(s3.granted).toBe(true);

    // Verify all 3 background dispatches were cleanly spaced >= 4500ms apart (zero 1s/5s burst!)
    const steadyBurst = controller.burstMetricsSnapshot(nowMs);
    expect(steadyBurst.minDispatchGapMs15m).toBe(10_000);
    expect(steadyBurst.maxDispatchesIn1s15m).toBe(1);
    expect(steadyBurst.maxDispatchesIn5s15m).toBe(1);

    // Release all 3 slots, then simulate realtime arrival -> IMMEDIATE downward snap 3->2 (no delay)
    if (s1.granted) await s1.lease.release();
    if (s2.granted) await s2.lease.release();
    if (s3.granted) await s3.lease.release();
    const rt = await controller.tryAcquire({ priority: "realtime" });
    expect(rt.granted).toBe(true);
    if (rt.granted) await rt.lease.release();
    expect(controller.effectiveLimits("normal", nowMs).effectiveBgConcurrency).toBe(2);

    // 60s after realtime release: borrow restores target 2->3, ramp staggers +10s (reason=borrow_restore)
    nowMs += 60_000;
    redis.serverNowMs = nowMs;
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      effectiveBgConcurrency: 2,
      rampState: {
        active: true,
        targetBgConcurrency: 3,
        rampedBgConcurrency: 2,
        reason: "borrow_restore",
        nextSlotUnlockInMs: 10_000,
      },
    });
    nowMs += 10_000;
    redis.serverNowMs = nowMs;
    expect(controller.effectiveLimits("normal", nowMs).effectiveBgConcurrency).toBe(3);

    // Trigger 429 -> snaps ramp to 1, post-429 recovery staggers 1->2 (+10s) and 2->3 probe (+10s)
    await controller.recordRateLimitBackoff({
      cooldownUntilMs: nowMs + 60_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    nowMs += 90_000; // cooldown 60s + cleanWindow 30s
    redis.serverNowMs = nowMs;
    controller.recordSuccess(nowMs);
    controller.recordSuccess(nowMs); // restores target 1->2
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      effectiveBgConcurrency: 1,
      rampState: {
        active: true,
        targetBgConcurrency: 2,
        rampedBgConcurrency: 1,
        reason: "post_429_recovery",
        nextSlotUnlockInMs: 10_000,
      },
    });
    nowMs += 10_000;
    redis.serverNowMs = nowMs;
    expect(controller.effectiveLimits("normal", nowMs).effectiveBgConcurrency).toBe(2);

    // At +120s since 429 with 3rd clean success -> borrow_probe opens target 3, ramp holds at 2 for +10s!
    nowMs += 20_000;
    redis.serverNowMs = nowMs;
    controller.recordSuccess(nowMs);
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      effectiveBgConcurrency: 2,
      rateLimitRecovery: {
        stage: "borrow_probe",
        probeActive: true,
        probeBgRpmCap: 7,
        probeMinSpacingMs: 8_000,
        activeMinSpacingMs: 8_000,
      },
      rampState: {
        active: true,
        targetBgConcurrency: 3,
        rampedBgConcurrency: 2,
        reason: "post_429_recovery",
        nextSlotUnlockInMs: 10_000,
      },
    });
    nowMs += 10_000;
    redis.serverNowMs = nowMs;
    expect(controller.effectiveLimits("normal", nowMs).effectiveBgConcurrency).toBe(3);

    // K19 rollback: disabling concurrency ramp removes stagger immediately
    controller.setConcurrencyRampPolicy({ enabled: false });
    expect(controller.effectiveLimits("normal", nowMs).rampState.enabled).toBe(false);
  });

  it("R16b: learns concurrencyCap=2 on 429 at peakConcurrency=3, holds for 90m while rateLimitRecovery still restores 1->2, enforces single probe after clean window, escalates on probe 429, and clears on clean probe success", async () => {
    let nowMs = Date.UTC(2026, 11, 31, 9, 0, 0);
    const redis = new MockAdmissionRedis(nowMs);
    const controller = new GlobalAiAdmissionController({
      redis,
      redisRequired: true,
      hardRpmLimit: 10,
      totalRpmLimit: 9,
      backgroundRpmLimit: 8,
      maxConcurrency: 3,
      backgroundMaxConcurrency: 2,
      idleSlotBorrowEnabled: true,
      idleSlotBorrowIdleMs: 60_000,
      idleSlotBorrowStartupWarmupMs: 10_000,
      idleSlotBorrow429CooldownMs: 15 * 60_000,
      stepped429RecoveryEnabled: true,
      idleSlotBorrow429ShortCooldownMs: 120_000,
      idleSlotBorrow429ProbeCleanStreak: 3,
      idleSlotBorrow429FullCleanStreak: 6,
      idleSlotBorrow429ProbeBgRpm: 7,
      idleSlotBorrow429ProbeMinSpacingMs: 8_000,
      dispatchPacingEnabled: true,
      dispatchMinSpacingMs: 4_500,
      concurrencyRampEnabled: false,
      concurrencyCapLearningEnabled: true,
      concurrencyCapHoldMs: 90 * 60_000,
      concurrencyCapMaxHoldMs: 240 * 60_000,
      concurrencyCapCleanProbeMs: 30 * 60_000,
      cleanWindowMs: 30_000,
      cleanSuccessesPerStep: 2,
      leaseMs: 60_000,
      now: () => nowMs,
    });

    // Advance past startup warmup so effBg=3 and acquire 3 concurrent background leases
    nowMs += 15_000;
    redis.serverNowMs = nowMs;
    const l1 = await controller.tryAcquire({ priority: "background", estimatedTokens: 14_000 });
    nowMs += 4_500;
    redis.serverNowMs = nowMs;
    const l2 = await controller.tryAcquire({ priority: "background", estimatedTokens: 14_000 });
    nowMs += 4_500;
    redis.serverNowMs = nowMs;
    const l3 = await controller.tryAcquire({ priority: "background", estimatedTokens: 14_000 });
    expect(l1.granted && l2.granted && l3.granted).toBe(true);

    // 429 occurs while peakConcurrency=3 (mimics production R16 evidence: dispatches=3, minGap=4500ms!)
    const first429At = nowMs;
    await controller.recordRateLimitBackoff({
      cooldownUntilMs: nowMs + 60_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    if (l1.granted) await l1.lease.release();
    if (l2.granted) await l2.lease.release();
    if (l3.granted) await l3.lease.release();

    const diagAt429 = controller.localDiagnostics(nowMs, "normal");
    expect(diagAt429.concurrencyCap).toMatchObject({
      enabled: true,
      learnedConcurrencyCap: 2,
      capReason: "rate_limit_429_at_peak_concurrency_3",
      probeState: "capped",
      failureEscalations: 1,
      capUntilMs: first429At + 90 * 60_000,
    });
    expect(diagAt429.burstMetrics15m.recent429BurstSnapshots[0]).toMatchObject({
      peakConcurrencyIn60s: 3,
      tokensIn60s: 54_600, // R23 reserved estimate*1.3
    });

    // Existing rateLimitRecovery STILL rebounds rateMultiplier 0.8->1.0 & effBg 1->2 quickly (+90s)
    // WITHOUT oscillating back to 3 after 2m!
    nowMs += 90_000;
    redis.serverNowMs = nowMs;
    controller.recordSuccess(nowMs);
    controller.recordSuccess(nowMs);
    const afterRebound = controller.effectiveLimits("normal", nowMs);
    expect(afterRebound).toMatchObject({
      rateMultiplier: 1,
      backgroundSlotPenalty: 0,
      effectiveBgConcurrency: 2,
      borrowedSlot: false,
      borrowBlockedReason: "learned_concurrency_cap",
      concurrencyCap: {
        learnedConcurrencyCap: 2,
        probeState: "capped",
      },
    });

    // Even after 20 minutes (past the 15m legacy 429 window!), learnedConcurrencyCap=2 STILL holds!
    nowMs = first429At + 20 * 60_000;
    redis.serverNowMs = nowMs;
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      effectiveBgConcurrency: 2,
      borrowedSlot: false,
      borrowBlockedReason: "learned_concurrency_cap",
      rateLimitRecovery: { stage: "normal" },
      concurrencyCap: {
        learnedConcurrencyCap: 2,
        probeState: "capped",
      },
    });

    // Suppose a transient 429 occurs at concurrency=2 at t=75m -> does NOT lower cap below 2,
    // but resets clean-window anchor so at t=90m it waits until t=105m (30m clean) before probing!
    nowMs = first429At + 75 * 60_000;
    redis.serverNowMs = nowMs;
    await controller.recordRateLimitBackoff({
      cooldownUntilMs: nowMs + 60_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    nowMs += 90_000;
    redis.serverNowMs = nowMs;
    controller.recordSuccess(nowMs);
    controller.recordSuccess(nowMs);

    // At t=90m (capUntil expired), only ~14m clean since t=75m+1m cooldown -> waiting_clean_window!
    nowMs = first429At + 90 * 60_000;
    redis.serverNowMs = nowMs;
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      effectiveBgConcurrency: 2,
      borrowedSlot: false,
      borrowBlockedReason: "learned_concurrency_cap",
      concurrencyCap: {
        learnedConcurrencyCap: 2,
        probeState: "waiting_clean_window",
      },
    });

    // At t=106m (>=30m clean since t=76m cooldown end): transitions to probe_ready (single probe)!
    nowMs = first429At + 106 * 60_000;
    redis.serverNowMs = nowMs;
    const probeReady = controller.effectiveLimits("normal", nowMs);
    expect(probeReady).toMatchObject({
      effectiveBgConcurrency: 3,
      borrowedSlot: true,
      backgroundRpmLimit: 7,
      effectiveDispatchMinSpacingMs: 8_000,
      concurrencyCap: {
        learnedConcurrencyCap: 2,
        probeState: "probe_ready",
      },
    });

    // Acquire 3 concurrent leases: lease #3 triggers single-probe state ("probing")!
    const p1 = await controller.tryAcquire({ priority: "background" });
    nowMs += 8_000;
    redis.serverNowMs = nowMs;
    const p2 = await controller.tryAcquire({ priority: "background" });
    nowMs += 8_000;
    redis.serverNowMs = nowMs;
    const p3 = await controller.tryAcquire({ priority: "background" });
    expect(p1.granted && p2.granted && p3.granted).toBe(true);
    expect(controller.effectiveLimits("normal", nowMs)).toMatchObject({
      effectiveBgConcurrency: 2, // blocks ANY 2nd concurrent slot-3 overlap while probe is in-flight!
      borrowBlockedReason: "learned_concurrency_cap",
      concurrencyCap: {
        probeState: "probing",
      },
    });

    // If p1 finishes while p3 (probe) is still in flight, a 4th request CANNOT enter slot 3!
    if (p1.granted) await p1.lease.release();
    nowMs += 8_000;
    redis.serverNowMs = nowMs;
    const blockedWhileProbing = await controller.tryAcquire({ priority: "background" });
    expect(blockedWhileProbing.granted).toBe(false);
    if (!blockedWhileProbing.granted) {
      expect(blockedWhileProbing.reason).toBe("background_concurrency_full");
    }

    // Probe FAILS with 429 -> escalates failureEscalations=2 & extends hold window (90m * 1.5 = 135m)!
    const probeFailAt = nowMs;
    await controller.recordRateLimitBackoff({
      cooldownUntilMs: nowMs + 60_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    if (p2.granted) await p2.lease.release();
    if (p3.granted) await p3.lease.release();
    expect(controller.effectiveLimits("normal", nowMs).concurrencyCap).toMatchObject({
      learnedConcurrencyCap: 2,
      capReason: "probe_429_at_concurrency_3",
      probeState: "capped",
      failureEscalations: 2,
      capUntilMs: probeFailAt + 135 * 60_000,
      lastProbeOutcome: "failed_429",
    });

    // Recover rateMultiplier 1->2, advance past 135m extended hold -> probe_ready again
    nowMs = probeFailAt + 90_000;
    redis.serverNowMs = nowMs;
    controller.recordSuccess(nowMs);
    controller.recordSuccess(nowMs);
    nowMs = probeFailAt + 136 * 60_000;
    redis.serverNowMs = nowMs;
    expect(controller.effectiveLimits("normal", nowMs).concurrencyCap.probeState).toBe("probe_ready");

    // Second single probe SUCCEEDS cleanly -> clears learnedConcurrencyCap & restores effBg=3!
    const s1 = await controller.tryAcquire({ priority: "background" });
    nowMs += 8_000;
    redis.serverNowMs = nowMs;
    const s2 = await controller.tryAcquire({ priority: "background" });
    nowMs += 8_000;
    redis.serverNowMs = nowMs;
    const s3 = await controller.tryAcquire({ priority: "background" });
    expect(s1.granted && s2.granted && s3.granted).toBe(true);
    if (s3.granted) {
      controller.recordSuccess(nowMs, { leaseId: s3.lease.leaseId });
      await s3.lease.release();
    }
    if (s1.granted) await s1.lease.release();
    if (s2.granted) await s2.lease.release();

    const restored = controller.effectiveLimits("normal", nowMs);
    expect(restored).toMatchObject({
      effectiveBgConcurrency: 3,
      borrowedSlot: true,
      borrowBlockedReason: null,
      concurrencyCap: {
        learnedConcurrencyCap: null,
        capReason: null,
        capUntil: null,
        probeState: "inactive",
        failureEscalations: 0,
        lastProbeOutcome: "succeeded",
      },
    });

    // K19 rollback: disabling cap learning turns probeState="disabled" immediately
    controller.setConcurrencyCapPolicy({ enabled: false });
    expect(controller.effectiveLimits("normal", nowMs).concurrencyCap).toMatchObject({
      enabled: false,
      learnedConcurrencyCap: null,
      probeState: "disabled",
    });
  });

  it("R16b: optional TPM token-budget pacing smooths background dispatches when enabled while keeping realtime unblocked and updating estimates with settled usage", async () => {
    let nowMs = Date.UTC(2026, 11, 31, 10, 0, 0);
    const controller = new GlobalAiAdmissionController({
      hardRpmLimit: 10,
      totalRpmLimit: 9,
      backgroundRpmLimit: 8,
      maxConcurrency: 3,
      backgroundMaxConcurrency: 2,
      dispatchPacingEnabled: true,
      dispatchMinSpacingMs: 4_500,
      tpmPacingEnabled: true,
      tpmPacingBudgetPerMin: 40_000,
      tpmEstimateSafetyFactor: 1,
      now: () => nowMs,
    });

    const a1 = await controller.tryAcquire({ priority: "background", estimatedTokens: 16_000 });
    expect(a1.granted).toBe(true);
    if (a1.granted) {
      // Replace estimate with settled usage (18,000 tokens)
      controller.recordTokenUsage(18_000, nowMs, a1.lease.leaseId);
      await a1.lease.release();
    }

    // Smooth TPM spacing for 16,000 / 40,000 * 60,000 = 24,000ms (> 4,500ms!)
    nowMs += 10_000;
    const tooEarly = await controller.tryAcquire({ priority: "background", estimatedTokens: 16_000 });
    expect(tooEarly.granted).toBe(false);
    if (!tooEarly.granted) expect(tooEarly.reason).toBe("pacing_spacing");

    // Realtime bypasses TPM pacing immediately
    const rt = await controller.tryAcquire({ priority: "realtime", estimatedTokens: 4_000 });
    expect(rt.granted).toBe(true);
    if (rt.granted) await rt.lease.release();

    // Advance past smooth spacing from the realtime dispatch (+24s): rolling 18k + 4k rt + 16k = 38k <= 40k -> granted!
    nowMs += 24_000;
    const a2 = await controller.tryAcquire({ priority: "background", estimatedTokens: 16_000 });
    expect(a2.granted).toBe(true);
    if (a2.granted) await a2.lease.release();

    // Now rolling 60s = 38k (+16k > 40k): next background must wait for oldest token event to age out!
    nowMs += 5_000;
    const overBudget = await controller.tryAcquire({ priority: "background", estimatedTokens: 16_000 });
    expect(overBudget.granted).toBe(false);
    if (!overBudget.granted) {
      expect(overBudget.reason).toBe("pacing_spacing");
      expect(overBudget.waitMs).toBeGreaterThanOrEqual(20_000);
    }

    const snap = controller.tpmPacingSnapshot(nowMs);
    expect(snap).toMatchObject({
      enabled: true,
      budgetPerMin: 40_000,
    });
    expect(snap.rollingTpm60s).toBeGreaterThanOrEqual(34_000);
    expect(snap.peakTpm15m).toBeGreaterThanOrEqual(34_000);
  });
});
