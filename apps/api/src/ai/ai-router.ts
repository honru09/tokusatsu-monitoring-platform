import {
  AI_BULK_TASKS,
  AI_EXTENDED_TASKS,
  AI_HIGH_VALUE_TASKS,
  AI_MODELS,
  AI_PROVIDER_IDS,
  AI_SCOPED_TASKS,
  AI_TASKS,
  DEFAULT_AI_PROVIDER,
  MEGASEEK_MODEL,
  PROVIDER_MODEL_ALLOWLIST,
  ZHIPU_MODEL,
  extendedAiScopesEnabled,
  isAiProvider,
  modelAcceptsImages,
  modelDefinition,
  modelStateKey,
  type AiCostPolicy,
  type AiProvider,
  type AiTask,
  type AiTaskTier,
} from "./ai-model-catalog.js";

export * from "./ai-model-catalog.js";
export type { AiTask, AiTaskTier };

export const AI_MODEL_ALLOWLIST = new Set<string>(
  AI_MODELS.map((entry) => entry.id),
);

const scopedTasks = new Set<AiTask>(AI_SCOPED_TASKS);
const extendedTasks = new Set<AiTask>(AI_EXTENDED_TASKS);
const bulkTasks = new Set<AiTask>(AI_BULK_TASKS);
const highValueTasks = new Set<AiTask>(AI_HIGH_VALUE_TASKS);

function isRoutableTask(task: AiTask) {
  return (
    scopedTasks.has(task) ||
    (extendedAiScopesEnabled() && extendedTasks.has(task))
  );
}

export function taskTier(task: AiTask): AiTaskTier | undefined {
  if (bulkTasks.has(task)) return "bulk";
  if (highValueTasks.has(task)) return "high_value";
  return undefined;
}

export const modelRoleLabels = Object.fromEntries(
  AI_MODELS.map((entry) => [
    modelStateKey(entry.provider, entry.id),
    entry.role,
  ]),
);

function parseConfiguredProviderOrder(raw: string | undefined): AiProvider[] {
  if (!raw?.trim()) return [];
  const seen = new Set<AiProvider>();
  const ordered: AiProvider[] = [];
  for (const part of raw.split(/[|,]/)) {
    const candidate = part.trim().toLowerCase();
    if (!isAiProvider(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    ordered.push(candidate);
  }
  return ordered;
}

export function providerOrder(task?: AiTask): AiProvider[] {
  const taskSpecific = task
    ? parseConfiguredProviderOrder(
        process.env[`AI_PROVIDER_ORDER_${task.toUpperCase()}`],
      )
    : [];
  if (taskSpecific.length > 0) return taskSpecific;
  const globalOrder = parseConfiguredProviderOrder(
    process.env.AI_PROVIDER_ORDER,
  );
  if (globalOrder.length > 0) return globalOrder;
  return [...AI_PROVIDER_IDS];
}

export function primaryProvider(task?: AiTask): AiProvider {
  return providerOrder(task)[0] ?? DEFAULT_AI_PROVIDER;
}

export function routeForProvider(task: AiTask, provider: AiProvider): string[] {
  if (!isRoutableTask(task)) return [];
  if (provider === "megaseek") {
    // MegaSeek deepseek-v4.1-flash is text-only and returns HTTP 400 on image_url.
    if (task === "image_analysis") return [];
    return [MEGASEEK_MODEL];
  }
  if (provider === "zhipu") {
    return [ZHIPU_MODEL];
  }
  return [];
}

export function routeFor(task: AiTask): string[] {
  return routeForProvider(task, DEFAULT_AI_PROVIDER);
}

export function routeUsesLiveCatalogue(_task: AiTask, _provider: AiProvider) {
  return false;
}

export type AiRouteCandidate = {
  provider: AiProvider;
  model: string;
  costTier: "free" | "promotion" | "unknown" | "paid";
};

export function candidatesForTask(
  task: AiTask,
  providers: readonly AiProvider[],
  options: {
    costPolicy: AiCostPolicy;
    requiresVision: boolean;
    rotationSeed?: string;
    availableModels?: ReadonlyMap<AiProvider, ReadonlySet<string>>;
    costTierFor?: (
      provider: AiProvider,
      model: string,
    ) => AiRouteCandidate["costTier"];
  },
): AiRouteCandidate[] {
  if (!isRoutableTask(task)) return [];
  const results: AiRouteCandidate[] = [];
  for (const provider of providers) {
    if (!isAiProvider(provider)) continue;
    for (const model of routeForProvider(task, provider)) {
      if (options.requiresVision && !modelAcceptsImages(provider, model))
        continue;
      const fallbackTier =
        modelDefinition(provider, model)?.costTier ?? "unknown";
      const tier = options.costTierFor?.(provider, model) ?? fallbackTier;
      if (
        options.costPolicy === "free_only" &&
        tier !== "free" &&
        tier !== "promotion"
      )
        continue;
      if (
        options.costPolicy === "free_first" &&
        tier !== "free" &&
        tier !== "promotion"
      )
        continue;
      results.push({ provider, model, costTier: tier });
    }
  }
  return results;
}

export function allConfiguredModels() {
  return AI_MODELS.map((entry) => entry.id);
}

export function allConfiguredModelRefs() {
  return AI_MODELS.map((entry) => ({
    provider: entry.provider,
    model: entry.id,
    stateKey: modelStateKey(entry.provider, entry.id),
  }));
}

export function routesForDisplay() {
  return Object.fromEntries(
    AI_TASKS.map((task) => [task, routeFor(task)]),
  ) as Record<AiTask, string[]>;
}

export function providerRoutesForDisplay() {
  return Object.fromEntries(
    AI_PROVIDER_IDS.map((provider) => [
      provider,
      Object.fromEntries(
        AI_TASKS.map((task) => [task, routeForProvider(task, provider)]),
      ),
    ]),
  ) as Record<AiProvider, Record<AiTask, string[]>>;
}
