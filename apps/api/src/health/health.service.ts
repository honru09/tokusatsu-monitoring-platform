import { Injectable } from "@nestjs/common";
import { Redis } from "ioredis";
import { PrismaService } from "../prisma.service.js";
import { readAiOpsSwitches } from "../ai/ai-ops-switches.js";

@Injectable()
export class HealthService {
  constructor(private readonly prisma: PrismaService) {}

  async check() {
    const checks: Record<string, string> = {};
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      checks.database = "ok";
    } catch {
      checks.database = "error";
    }

    const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
    });
    try {
      await redis.connect();
      checks.redis = (await redis.ping()) === "PONG" ? "ok" : "error";
    } catch {
      checks.redis = "error";
    } finally {
      redis.disconnect();
    }

    const aiSwitches = readAiOpsSwitches();
    // AI availability is intentionally non-fatal for core service health (K07):
    // local search, catalog, ledger, inventory, messages and shipments keep working
    // even when external AI is disabled or out of quota.
    return {
      status: Object.values(checks).every((value) => value === "ok")
        ? "ok"
        : "degraded",
      service: "tokusatsu-api",
      checks,
      ai: {
        egressEnabled: !aiSwitches.egressDisabled,
        backgroundEnabled: !aiSwitches.backgroundDisabled,
        adoptEnabled: !aiSwitches.adoptDisabled,
        sprintEnabled: !aiSwitches.sprintDisabled,
        publishEnabled: !aiSwitches.publishDisabled,
      },
      timestamp: new Date().toISOString(),
    };
  }
}
