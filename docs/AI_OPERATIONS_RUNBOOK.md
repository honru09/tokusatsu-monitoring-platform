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

### 3.7 K13 Two-Person Decision Cards, K14 Truth Evaluation & K15 Local Rule Experiments / Diagnostics (K19)
| Variable | Default | Scope / Effect |
|---|---:|---|
| `DECISION_CARDS_ENABLED` | `true` | Enables K13 dual boards (`japan_value` / `resale_candidate` / `needs_facts`), claim leasing, per-user feedback, deduplicated alerts, and draft-only inquiry scripts. Set `false` to disable immediately. |
| `DECISION_CARDS_SHADOW` | `true` | Runs K13 decision cards in shadow mode without replacing legacy catalog workflows. |
| `DECISION_CARD_LEASE_MS` | `900000` | Claim lease duration (15 min); expired leases automatically release for partner takeover. |
| `DECISION_ALERT_DAILY_LIMIT` | `6` | Combined daily active alert cap across both partners (deduplicated by physical unit; urgent items tagged independently). |
| `TRUTH_EVALUATION_ENABLED` / `TRUTH_EVALUATION_SHADOW` | `true` / `true` | Controls K14 truth-set evaluation, exact Clopper-Pearson confidence bounds (`n>=149/299/598`), IPW bias detection, blind A/B grading, and unsold-batch-safe realization. |
| `RULE_EXPERIMENTS_ENABLED` / `RULE_EXPERIMENTS_SHADOW` | `true` / `true` | Controls K15 local declarative rule experiments. Even when `RULE_EXPERIMENTS_SHADOW=false`, unapproved rules stay shadow-only and never affect live traffic until explicit human approval (starting at 5% canary). |
| `RULE_AUTO_ROLLBACK_ENABLED` | `true` | Automatically rolls back approved canary rules (`canaryPercent -> 0`, `status -> rolled_back`) with a durable revocation record if false-positive rate, counter-example hits, or unknown-rate spike breaches threshold. |

#### K13–K15 Rollback Procedure
1. **Zero-downtime switch rollback**: Set `DECISION_CARDS_ENABLED=false` (or `DECISION_CARDS_SHADOW=true`), `TRUTH_EVALUATION_ENABLED=false`, and `RULE_EXPERIMENTS_SHADOW=true` (or `RULE_EXPERIMENTS_ENABLED=false`); restart `api`.
2. **Per-rule & per-source instant rollback**: Call `POST /monitoring/rule-experiments/:ruleId/revoke` to immediately revert an approved rule with full revocation audit, or `POST /monitoring/sources/:sourceKey/pause` to isolate a degraded crawler channel without impacting healthy channels.
3. **Zero schema migration**: No database tables or columns were modified in K13–K15; `git revert` is safe with zero migration rollback risk.

### 3.8 K16 Conditional Sprint & Dual Dashboards, K17 Accessory Evidence & Search Gain, K18 Content Drafts & Controlled Publish (K19)
| Variable | Default | Scope / Effect |
|---|---:|---|
| `AI_SPRINT_DISABLED` / `AI_SPRINT_SHADOW` | `true` / `true` | Keeps conditional >80% late-window sprint OFF / shadow-forecast only. Even when enabled, 80%/95% gates, human review backlog (>2d capacity), core p95 latency degradation (>20% for >=10m), reconciliation drift (>1%), UTC countdown cutoff (<=600s before 00:00 UTC), burst 429 (>=2/15m), empty inventory, or upstream outage all block sprint while preserving urgent realtime traffic at >=95%. |
| `ACCESSORY_EVIDENCE_ENABLED` / `ACCESSORY_EVIDENCE_SHADOW` | `true` / `true` | Collects candidate-only accessory relations (`usually_included_candidate`, `commonly_missing_candidate`) without asserting official specs or cross-edition compatibility. |
| `SEARCH_GAIN_EXPERIMENTS_ENABLED` / `SEARCH_GAIN_EXPERIMENTS_SHADOW` | `true` / `true` | Plans strictly budget-neutral (<=5% 1-for-1 swap, zero net crawl quota increase) search experiments with synonym dedup, homonym guard, per-site throttle exclusion, and automatic stop when net new independent valid supply per 100 searches shows no lift. |
| `CONTENT_PUBLISHING_ENABLED` / `CONTENT_PUBLISHING_SHADOW` / `AI_PUBLISH_DISABLED` | `true` / `true` / `true` | Enforces snapshot-bound content drafts (`noindex`, auth-protected via `AccountSessionGuard`), separate human approvals for site publish vs external push, retraction with cache + sitemap purge, and read-only `scripts/tokuprice-export.py` (requires `TOKUPRICE_EXPORT_ALLOW_PUSH=true` + `AI_PUBLISH_DISABLED=false` + non-empty `TOKUPRICE_EXPORT_APPROVAL_ID` to commit/push). |

#### K16–K18 Rollback Procedure
1. **Instant switch rollback**: Set `AI_SPRINT_DISABLED=true`, `AI_SPRINT_SHADOW=true`, `ACCESSORY_EVIDENCE_SHADOW=true`, `SEARCH_GAIN_EXPERIMENTS_SHADOW=true`, `CONTENT_PUBLISHING_SHADOW=true`, `AI_PUBLISH_DISABLED=true`, `TOKUPRICE_EXPORT_ALLOW_PUSH=false`, and clear `TOKUPRICE_EXPORT_APPROVAL_ID`; restart `api` + `worker`.
2. **Published guide instant retraction**: Call `POST /content-guides/drafts/:id/retract` to immediately retract a published guide, clear public render & derived summary caches, revoke external push approval, and remove the URL from `GET /content-guides/sitemap.xml`.
3. **Zero schema migration**: No database tables or columns were added or modified in K16–K18; `git revert` is safe with zero migration rollback risk.
