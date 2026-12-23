-- Add payer column to purchase_bundles to split spending between 王 (wang) and 龙 (long).
-- Existing rows automatically receive 'wang' via the column default (metadata-only in PG 11+).

ALTER TABLE "purchase_bundles"
  ADD COLUMN "payer" TEXT NOT NULL DEFAULT 'wang';

ALTER TABLE "purchase_bundles"
  ADD CONSTRAINT "purchase_bundles_payer_check"
  CHECK ("payer" IN ('wang', 'long'));

CREATE INDEX "purchase_bundles_payer_idx"
  ON "purchase_bundles"("payer");
