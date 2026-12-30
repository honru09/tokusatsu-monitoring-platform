export type TelemetryEventPayload = {
  eventType: "impression" | "click" | "reject" | "review_complete";
  surface: "decision_card" | "search_result" | "review_queue";
  board?: string;
  itemId?: string;
  physicalUnitGroupId?: string;
  rejectReason?: string;
  reviewDurationMs?: number;
  searchExperimentId?: string;
  rankPosition?: number;
};

const TELEMETRY_BATCH_LIMIT = 50;

export async function sendRecommendationTelemetryEvents(
  apiBaseUrl: string,
  accountId: string,
  events: readonly TelemetryEventPayload[],
  fetcher: typeof fetch = fetch,
): Promise<void> {
  if (!accountId || events.length === 0) return;
  const sanitized = events.map((entry) => {
    const clean: Record<string, unknown> = {
      eventType: entry.eventType,
      surface: entry.surface,
    };
    if (entry.board) clean.board = entry.board;
    if (entry.itemId) clean.itemId = entry.itemId;
    if (entry.physicalUnitGroupId)
      clean.physicalUnitGroupId = entry.physicalUnitGroupId;
    if (entry.rejectReason) clean.rejectReason = entry.rejectReason;
    if (
      typeof entry.reviewDurationMs === "number" &&
      Number.isFinite(entry.reviewDurationMs) &&
      entry.reviewDurationMs >= 0
    ) {
      clean.reviewDurationMs = Math.round(entry.reviewDurationMs);
    }
    if (entry.searchExperimentId)
      clean.searchExperimentId = entry.searchExperimentId;
    if (
      typeof entry.rankPosition === "number" &&
      Number.isFinite(entry.rankPosition) &&
      entry.rankPosition >= 1
    ) {
      clean.rankPosition = Math.floor(entry.rankPosition);
    }
    return clean;
  });

  const baseUrl = apiBaseUrl.replace(/\/+$/, "");
  for (let i = 0; i < sanitized.length; i += TELEMETRY_BATCH_LIMIT) {
    const chunk = sanitized.slice(i, i + TELEMETRY_BATCH_LIMIT);
    await fetcher(`${baseUrl}/collaboration/telemetry/events`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId, events: chunk }),
      keepalive: true,
    })
      .then(() => undefined)
      .catch(() => undefined);
  }
}
