-- CreateTable: recommendation_telemetry_events (R6 telemetry for impressions, clicks, reject reasons, review duration, K17 search gain baseline)
CREATE TABLE "recommendation_telemetry_events" (
    "id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "surface" TEXT NOT NULL,
    "board" TEXT,
    "item_id" TEXT,
    "physical_unit_group_id" TEXT,
    "account_id" TEXT,
    "reject_reason" TEXT,
    "review_duration_ms" INTEGER,
    "search_experiment_id" TEXT,
    "rank_position" INTEGER,
    "metadata" JSONB,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "recommendation_telemetry_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "recommendation_telemetry_events_event_type_check" CHECK ("event_type" IN ('impression', 'click', 'reject', 'review_complete')),
    CONSTRAINT "recommendation_telemetry_events_review_duration_check" CHECK ("review_duration_ms" IS NULL OR "review_duration_ms" >= 0)
);

-- CreateIndex
CREATE INDEX "recommendation_telemetry_events_event_type_created_at_idx" ON "recommendation_telemetry_events"("event_type", "created_at");

-- CreateIndex
CREATE INDEX "recommendation_telemetry_events_surface_board_created_at_idx" ON "recommendation_telemetry_events"("surface", "board", "created_at");

-- CreateIndex
CREATE INDEX "recommendation_telemetry_events_item_id_created_at_idx" ON "recommendation_telemetry_events"("item_id", "created_at");

-- CreateIndex
CREATE INDEX "recommendation_telemetry_events_search_experiment_id_event_ty_idx" ON "recommendation_telemetry_events"("search_experiment_id", "event_type", "created_at");
