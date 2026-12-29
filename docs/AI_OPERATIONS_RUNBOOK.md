# AI Operations & Outage Runbook (K01–K07)

## 1. Independent Operational Switches (K07)

Each switch is independent and can be toggled in `.env` + container restart without affecting other planes:

| Variable | Default | Scope / Effect |
|---|---:|---|
| `AI_EGRESS_DISABLED` | `false` | Hard-stops **all** outbound requests to external AI providers. Cached public results and all local business logic (search, raw Japanese display, deterministic valuation, ledger/payer split, inventory, messages, shipments) continue normally. |
| `AI_BACKGROUND_DISABLED` | `false` | Stops **all** background AI queues (`ai-filler`, `title-translation`, `item-detail-translation`, `image-classification`, `market-intel`). Realtime chat/item reading remain active. |
| `AI_ADOPT_DISABLED` | `false` | Runs AI in **shadow/candidate-only** mode: candidates are logged in `ItemClassification` / `extractionEvidence.__aiVersioning`, while derived `Item` columns (`titleZh`, `categoryIp`, etc.) are not mutated. Per-field flags `AI_ADOPT_FIELD_<FIELD>=false` or `AI_ADOPT_DISABLED_FIELDS=titleZh,categoryIp` control individual fields. |
| `AI_SPRINT_DISABLED` | `true` | Keeps idle borrowing and 80%–95% sprint bursts **OFF** (strict 9 total / 7 background RPM and 80% stop line for filler). |
| `AI_PUBLISH_DISABLED` | `true` | Blocks any automatic external content/guide publishing. |
| `BACKGROUND_AI_MAX_CONCURRENCY` | `1` | Background concurrency canary (`1` -> `2`, backed by Redis multi-slot semaphore). Always reserves at least 1 of MegaSeek's 3 upstream slots for realtime requests. |
| `AI_GLOBAL_ADMISSION_REDIS_REQUIRED` | `true` (compose) | Fail-closed when Redis is unavailable: pauses new external AI dispatch rather than allowing unaccounted multi-replica bursts. |

## 2. Diagnostic Endpoints (Secret-Free)

- `GET /ai/baseline` — Returns runtime SHA, config conflicts (e.g., ignored `MEGASEEK_PRIVATE_DATA_AUTHORIZED=true`), outbound entrypoint inventory, effective RPM/concurrency limits, active switches, and 24h traffic funnel with mutually-exclusive `primaryIdleReason`.
- `GET /ai/resources` — Returns UTC-day 4-bucket quota ledger (`settledTokens`, `reservedTokens`, `uncertainTokens`, `bufferTokens`, `safeAvailableTokens`, `reconciliationDrift`), token bucket, switches, and filler queue progress.
- `GET /health` — Core database + Redis health plus non-fatal `ai` switch flags (`status` remains `"ok"` during an AI outage).

## 3. Incident Playbooks

### 3.1 Suspected Private Data Leak or Malicious Prompt Injection
1. Set `AI_EGRESS_DISABLED=true` immediately and restart `api` + `worker`.
2. Inspect `GET /ai/baseline` `configConflicts` and `AiRun` error codes (`AI_GATEWAY_DATA_POLICY_BLOCKED`).
3. Confirm `MEGASEEK_PRIVATE_DATA_AUTHORIZED=false` and `ZHIPU_PRIVATE_DATA_AUTHORIZED=false` (K02 hard-blocks private data regardless, and flags `true` as a conflict).

### 3.2 Daily Quota Exhausted (`INSUFFICIENT_QUOTA`) or 72-Hour Provider Outage
1. No action needed for local operations: search, raw Japanese listings, ledger/payer split, inventory, messages, and shipments continue locally.
2. Gateway automatically locks the account until `x-quota-reset` (or `00:00:00 UTC`) with **0 retries**.
3. On recovery after prolonged outage, `RecoveryRampController` stages throughput (`10% -> 25% -> 50% -> 100%`) and `BACKGROUND_AI_MAX_CONCURRENCY=1` prevents thundering-herd bursts.

### 3.3 Bad Model Version Rollback (K03 / K06)
1. Set `AI_ADOPT_DISABLED=true` (or disable specific fields via `AI_ADOPT_DISABLED_FIELDS=...`) to freeze new writes.
2. Use `revokeAiResultVersion(state, { modelVersion, reason })` to restore `previousValues` on affected derived fields while preserving raw facts (`titleRaw`, `descriptionRaw`, `priceCurrent`) and all `manualLocks`.

### 3.4 Background Concurrency Canary (`1 -> 2`)
1. Verify 24h baseline via `GET /ai/baseline`: zero `RATE_LIMIT` 429s, `reconciliationDriftRatio <= 0.01`, healthy Redis admission.
2. Set `BACKGROUND_AI_MAX_CONCURRENCY=2` in `.env` and restart `api` and `worker`.
3. Roll back immediately to `BACKGROUND_AI_MAX_CONCURRENCY=1` if 15-minute `RATE_LIMIT` count >= 2 or API p95 degrades > 20%.

### 3.5 K08 Unified Batcher & K09 Structured Extraction Rollout / Rollback (K19)
| Variable | Default | Scope / Effect |
|---|---:|---|
| `AI_UNIFIED_BATCHER_ENABLED` | `true` | Enables homogeneous batching by language, length, risk and deadline (`1/3/8` fresh micro-batches vs `15/30/50` title / `8/12` detail backlog). Set `false` to revert instantly to legacy FIFO batching. |
| `AI_UNIFIED_BATCHER_SHADOW` | `false` | Computes and logs unified batch plans without altering legacy dispatch order. |
| `TITLE_TRANSLATION_REALTIME_BATCH_SIZE` / `TITLE_TRANSLATION_BACKLOG_BATCH_SIZE` | `3` / `30` | Independent fresh micro-batch vs backlog batch tiers for titles (realtime never waits for 30). |
| `DETAIL_TRANSLATION_REALTIME_BATCH_SIZE` / `DETAIL_TRANSLATION_BACKLOG_BATCH_SIZE` | `3` / `8` | Independent fresh micro-batch vs backlog batch tiers for details (ultra-long Japanese >4,500 chars always isolated to 1). |
| `AI_STRUCTURED_EXTRACTION_ENABLED` | `true` | Enables deterministic K09 version/lot/main-body/accessories/condition/functionality/shipping/pickup/visual-evidence extraction. Set `false` to stop writing `structuredExtraction`. |
| `AI_STRUCTURED_EXTRACTION_SHADOW` | `false` | Writes `structuredExtraction` with `shadowOnly: true` into `extractionEvidence` without forcing `needsReview` or adding review queue reasons. |

### 3.6 K10 Entity Layering, K11 Price-Event Audit & K12 Comparable Market / Local Cost Scenarios (K19)
| Variable | Default | Scope / Effect |
|---|---:|---|
| `ENTITY_LAYERING_ENABLED` | `true` | Enables K10 two-layer product vs physical-unit layering, neighbor rejection persistence, and reversible cross-platform/relist links. Set `false` to disable new layering writes while keeping all original `Item` rows intact. |
| `ENTITY_LAYERING_SHADOW` | `true` | Shadow-first mode: records physical-unit links with `shadowOnly: true` and review queue entries without mutating `suspectedDuplicate` or excluding linked items from legacy reads. Never physically deletes any `Item`. |
| `ENTITY_LAYERING_RELIST_WINDOW_DAYS` | `45` | Maximum window (days) for recognizing same-seller relists. |
| `PRICE_EVENT_AUDIT_ENABLED` | `true` | Enables K11 E1–E4 price/sale event timeline auditing (`observedAt`, `lastActiveAt`, `firstSoldAt`, `eventTime`) on status refresh and market endpoints. Set `false` to stop writing `__priceEventAudit`. |
| `PRICE_EVENT_AUDIT_SHADOW` | `true` | Records `__priceEventAudit` with `shadowOnly: true` alongside legacy status columns for side-by-side 30d/90d bias comparison. |
| `TOKUPRICE_EXPORT_ALLOW_PUSH` | `false` | Hard gate on `scripts/tokuprice-export.py`: actual `git push` is disabled unless both `TOKUPRICE_EXPORT_ALLOW_PUSH=true` and `AI_PUBLISH_DISABLED=false` (and no `--no-push`/`--dry-run`/`--audit-only` flag). |
| `MARKET_VALUATION_V2_ENABLED` | `true` | Enables K12 `GET /analysis/item/:id/comparables` and `POST /analysis/item/:id/cost-scenario`. Set `false` to disable V2 endpoints immediately. |
| `MARKET_VALUATION_V2_SHADOW` | `true` | Tags V2 comparable valuations as `shadowOnly: true` during shadow evaluation. China resale cost scenarios remain blocked whenever `CHINA_MARKET_COMPARISON_ENABLED=false` or `CHINA_MARKET_COMPARISON_AUTHORIZED=false`, and all private cost inputs remain strictly local (0 AI egress). |

#### K10–K12 Rollback Procedure
1. **Instant switch rollback**: Set `ENTITY_LAYERING_SHADOW=true` (or `ENTITY_LAYERING_ENABLED=false`), `PRICE_EVENT_AUDIT_SHADOW=true`, `MARKET_VALUATION_V2_ENABLED=false`, and keep `TOKUPRICE_EXPORT_ALLOW_PUSH=false`; restart `api` + `worker`.
2. **Per-link revocation (no data loss)**: Call `POST /items/:id/entity-layering/revoke-link` to mark any mistaken cross-platform/relist link `status="revoked"`, preserve audit history, and automatically rebuild `MarketSnapshot` price samples and `CrossMarketOpportunity` alerts.
3. **Zero schema migration**: No database tables or columns were added or removed in K10–K12; `git revert` is safe with zero migration rollback risk.
