/**
 * K19 frontend mount & rollback switches.
 * All switches default to enabled so the mounted pages work out of the box;
 * setting any `NEXT_PUBLIC_MOUNT_*` flag to `"false"` hides and unmounts the
 * corresponding surface without touching backend business logic or schemas.
 */
export type WebMountFlags = {
  decisionCards: boolean;
  aiResourcesHub: boolean;
  aiDashboard: boolean;
  truthEvaluation: boolean;
  ruleExperiments: boolean;
};

function parseMountFlag(value: string | undefined, fallback = true): boolean {
  if (value == null) return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "false" || normalized === "0" || normalized === "off") {
    return false;
  }
  if (normalized === "true" || normalized === "1" || normalized === "on") {
    return true;
  }
  return fallback;
}

export function readWebMountFlags(
  env: Record<string, string | undefined> = {
    NEXT_PUBLIC_MOUNT_DECISION_CARDS:
      process.env.NEXT_PUBLIC_MOUNT_DECISION_CARDS,
    NEXT_PUBLIC_MOUNT_AI_RESOURCES_HUB:
      process.env.NEXT_PUBLIC_MOUNT_AI_RESOURCES_HUB,
    NEXT_PUBLIC_MOUNT_AI_DASHBOARD: process.env.NEXT_PUBLIC_MOUNT_AI_DASHBOARD,
    NEXT_PUBLIC_MOUNT_TRUTH_EVAL: process.env.NEXT_PUBLIC_MOUNT_TRUTH_EVAL,
    NEXT_PUBLIC_MOUNT_RULE_EXPERIMENTS:
      process.env.NEXT_PUBLIC_MOUNT_RULE_EXPERIMENTS,
  },
): WebMountFlags {
  return {
    decisionCards: parseMountFlag(env.NEXT_PUBLIC_MOUNT_DECISION_CARDS, true),
    aiResourcesHub: parseMountFlag(
      env.NEXT_PUBLIC_MOUNT_AI_RESOURCES_HUB,
      true,
    ),
    aiDashboard: parseMountFlag(env.NEXT_PUBLIC_MOUNT_AI_DASHBOARD, true),
    truthEvaluation: parseMountFlag(env.NEXT_PUBLIC_MOUNT_TRUTH_EVAL, true),
    ruleExperiments: parseMountFlag(
      env.NEXT_PUBLIC_MOUNT_RULE_EXPERIMENTS,
      true,
    ),
  };
}
