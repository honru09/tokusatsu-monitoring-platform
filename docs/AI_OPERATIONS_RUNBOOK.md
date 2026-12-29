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
