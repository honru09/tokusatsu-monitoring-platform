#!/usr/bin/env python3
"""Daily tokuprice.com sold-price index export.

Runs on the tokusatsu production VM. Reads the production Postgres through
the read-only role `tokuprice_ro` (via the local postgres container),
aggregates sold items per canonical product, writes data/export.json into
the ~/tokuprice checkout, then commits and pushes (which triggers the
tokuprice GitHub Actions rebuild).

Only model-level aggregates are exported: no listing titles, no image URLs,
no seller information. The canonical product name kept here is the
platform's own dictionary name for the model (platform suffixes stripped),
never a raw marketplace listing title.

Exit code is non-zero on any failure; nothing is written or pushed in that
case, so the live site keeps the previous day's export.
"""

import json
import os
import re
import subprocess
import sys
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

HOME = Path.home()
ENV_FILE = HOME / "scripts" / ".tokuprice-ro.env"
CHECKOUT = HOME / "tokuprice"
CONTAINER = "tokusatsu-monitor-postgres-1"
FRANKFURTER_URL = "https://api.frankfurter.dev/v1/latest?base=USD&symbols=JPY"

PLATFORMS = [
    "Mercari Japan",
    "Yahoo! Auctions Japan",
    "Rakuma",
    "Mandarake Kaitori & Archive",
    "Suruga-ya",
]

GRADE_MAP = {
    "new_sealed": "new_sealed",
    "like_new": "like_new",
    "used": "used",
    "stained_or_damaged": "damaged_or_junk",
    "junk": "damaged_or_junk",
}
CONDITION_KEYS = ["new_sealed", "like_new", "used", "damaged_or_junk"]
DAMAGED_NOTE = "Floor parts value. Excluded from functional medians."
SLUG_STOPWORDS = {"by", "mercari", "the", "and", "of", "rakuma", "yahoo"}


def fail(message: str) -> "SystemExit":
    print(f"[tokuprice-export] ERROR: {message}", file=sys.stderr)
    return SystemExit(1)


def load_env() -> dict:
    env = {}
    for line in ENV_FILE.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            env[key.strip()] = value.strip()
    if "PGPASSWORD" not in env:
        raise fail(f"PGPASSWORD missing in {ENV_FILE}")
    return env


def run_sql(env: dict, sql: str) -> list[list[str]]:
    cmd = [
        "docker", "exec",
        "-e", f"PGPASSWORD={env['PGPASSWORD']}",
        CONTAINER,
        "psql", "-h", "127.0.0.1", "-U", "tokuprice_ro", "-d", "tokusatsu",
        "-A", "-F", "\t", "-v", "ON_ERROR_STOP=1", "-t", "-c", sql,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
    if proc.returncode != 0:
        raise fail(f"SQL failed: {proc.stderr.strip()[:500]}")
    rows = []
    for line in proc.stdout.splitlines():
        if line.strip() == "":
            continue
        rows.append(line.split("\t"))
    return rows


def fetch_usd_jpy() -> tuple[float, str]:
    req = urllib.request.Request(FRANKFURTER_URL, headers={"User-Agent": "tokuprice-export/1.0"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
    rate = float(payload["rates"]["JPY"])
    return rate, str(payload.get("date"))


def percentile(sorted_values: list[float], pct: float) -> float:
    """PERCENTILE_CONT semantics (linear interpolation)."""
    if not sorted_values:
        return 0.0
    if len(sorted_values) == 1:
        return float(sorted_values[0])
    rank = pct * (len(sorted_values) - 1)
    low = int(rank)
    high = min(low + 1, len(sorted_values) - 1)
    frac = rank - low
    return sorted_values[low] * (1 - frac) + sorted_values[high] * frac


def iqr_clip(values: list[int]) -> list[int]:
    """Drop prices outside [Q1 - 1.5*IQR, Q3 + 1.5*IQR]; no-op for small n."""
    if len(values) < 8:
        return list(values)
    ordered = sorted(values)
    q1 = percentile(ordered, 0.25)
    q3 = percentile(ordered, 0.75)
    iqr = q3 - q1
    if iqr <= 0:
        return list(values)
    lo, hi = q1 - 1.5 * iqr, q3 + 1.5 * iqr
    return [v for v in values if lo <= v <= hi]


def median_int(values: list[int]) -> int:
    if not values:
        return 0
    return int(round(percentile(sorted(values), 0.5)))


def clean_product_name(name: str) -> str:
    cleaned = re.sub(r"\s+by\s+(メルカリ|mercari|rakuma|ラクマ)\s*$", "", name, flags=re.IGNORECASE)
    return cleaned.strip()


def slugify(normalized_name: str, canonical_key: str, used: set) -> str:
    tokens = [
        t for t in re.findall(r"[a-z0-9]+", (normalized_name or "").lower())
        if (len(t) >= 2 or t.isdigit()) and t not in SLUG_STOPWORDS
    ]
    slug = "-".join(tokens[:6]).strip("-")
    if len(tokens) < 2 or len(slug) < 4:
        slug = f"model-{canonical_key[:10].lower()}"
    base, n = slug, 2
    while slug in used:
        slug = f"{base}-{n}"
        n += 1
    used.add(slug)
    return slug


def series_slug(series_key: str | None, franchise_key: str) -> tuple[str, str]:
    """Returns (series_slug, fallback_name). Strips the franchise prefix."""
    if not series_key:
        return "general", ""
    key = series_key.upper()
    for prefix in ("KAMEN_RIDER_", "ULTRAMAN_", "SUPER_SENTAI_"):
        if key.startswith(prefix):
            return key[len(prefix):].lower(), ""
    if key == franchise_key.upper():
        return "general", ""
    return key.lower(), ""


def is_push_allowed(argv: list[str] | None = None, environ: dict | None = None) -> bool:
    """K11/K18 safety gate: read-only export by default; never commits or pushes
    unless explicitly opted in with a separate human external-push approval token.

    Actual git commit/push requires ALL of:
      1. No --no-push / --dry-run / --audit-only / --read-only / --snapshot-only CLI flag
      2. AI_PUBLISH_DISABLED != 'true' (K07 publish kill switch)
      3. TOKUPRICE_EXPORT_ALLOW_PUSH == 'true'
      4. Non-empty TOKUPRICE_EXPORT_APPROVAL_ID (K18 separate human external-push approval)
    """
    args = argv if argv is not None else sys.argv[1:]
    env_map = environ if environ is not None else os.environ
    read_only_flags = ("--no-push", "--dry-run", "--audit-only", "--read-only", "--snapshot-only")
    if any(flag in args for flag in read_only_flags):
        return False
    if str(env_map.get("AI_PUBLISH_DISABLED", "true")).strip().lower() == "true":
        return False
    if str(env_map.get("TOKUPRICE_EXPORT_ALLOW_PUSH", "false")).strip().lower() != "true":
        return False
    approval_id = str(env_map.get("TOKUPRICE_EXPORT_APPROVAL_ID", "")).strip()
    if not approval_id:
        return False
    return True


def write_export_snapshot_readonly(export_payload: dict, out_path: Path) -> Path:
    """K18 phase 1 (strictly read-only export boundary): writes snapshot JSON
    without executing any git add/commit/push subprocess."""
    if not out_path.parent.is_dir():
        raise fail(f"checkout data dir missing: {out_path.parent}")
    out_path.write_text(
        json.dumps(export_payload, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return out_path


def publish_export_snapshot(
    checkout_dir: Path,
    argv: list[str] | None = None,
    environ: dict | None = None,
    git_runner=None,
) -> dict:
    """K18 phase 2 (controlled external push): strictly no-op when is_push_allowed
    is False; never invokes git add/commit/push in read-only mode."""
    if not is_push_allowed(argv=argv, environ=environ):
        return {
            "pushed": False,
            "committed": False,
            "reason": "read_only_or_missing_approval",
        }

    runner = git_runner or (
        lambda args: subprocess.run(
            ["git", "-C", str(checkout_dir), *args],
            capture_output=True,
            text=True,
            timeout=300,
        )
    )
    status = runner(["status", "--porcelain", "--", "data/export.json"])
    if status.returncode != 0:
        raise fail(f"git status failed: {status.stderr.strip()[:300]}")
    if status.stdout.strip() == "":
        return {"pushed": False, "committed": False, "reason": "unchanged"}

    env_map = environ if environ is not None else os.environ
    approval_id = str(env_map.get("TOKUPRICE_EXPORT_APPROVAL_ID", "")).strip()
    for args in (
        ["add", "data/export.json"],
        [
            "commit",
            "-m",
            f"chore(data): approved sold price index export [{approval_id}]",
        ],
        ["push", "origin", "main"],
    ):
        proc = runner(args)
        if proc.returncode != 0:
            raise fail(
                f"git {' '.join(args)} failed: {(proc.stderr or proc.stdout).strip()[:300]}"
            )
    return {
        "pushed": True,
        "committed": True,
        "approvalId": approval_id,
    }


def classify_sold_evidence_tier(record: dict) -> dict:
    """K11 read-only E1-E4 audit classifier for exported sold records.

    Separates observedAt (detected_ts), lastActiveAt, firstSoldAt, and exact event_ts.
    Preserves unknown shipping/times and drops E4 (404/scrape_failed/withdrawn/0-yen pickup).
    """
    source = str(record.get("source_key") or "unknown").lower()
    status = str(record.get("status") or "unknown").lower()
    price = record.get("price")
    shipping_fee = record.get("shipping_fee")
    shipping_status = str(record.get("shipping_status") or "").lower()
    signal = str(record.get("status_signal") or "").lower()
    http_status = record.get("http_status")
    scrape_failed = bool(record.get("scrape_failed"))
    withdrawn = bool(record.get("withdrawn_or_relisted"))
    bid_count = record.get("bid_count")
    event_ts = record.get("event_ts")
    last_active_ts = record.get("last_active_ts")
    first_sold_ts = record.get("first_sold_ts")

    if scrape_failed or (http_status is not None and http_status in (403, 408, 429) or (http_status or 0) >= 500):
        return {"tier": "E4", "reason": "scrape_failed", "fee_basis": "unknown", "comparable_price": None}
    if withdrawn or (http_status in (404, 410) and not any(k in signal for k in ("sold", "落札", "purchased"))):
        return {"tier": "E4", "reason": "withdrawn_or_404", "fee_basis": "unknown", "comparable_price": None}
    if (source == "jimoty" or shipping_status == "local_pickup") and price == 0:
        return {"tier": "E4", "reason": "local_pickup_zero", "fee_basis": "local_pickup_zero", "comparable_price": None}
    if status in ("active", "reserved"):
        return {"tier": "E3", "reason": "active_listing", "fee_basis": shipping_status or "unknown", "comparable_price": None}
    if source == "yahoo_auctions" and status == "ended" and "落札" not in signal and "won" not in signal and (bid_count or 0) <= 0:
        return {"tier": "E4", "reason": "auction_ended_no_bids", "fee_basis": "unknown", "comparable_price": None}
    if status == "unknown":
        return {"tier": "E4", "reason": "status_unknown", "fee_basis": "unknown", "comparable_price": None}

    is_cod = shipping_status in ("cod", "buyer_cod", "buyer_paid")
    if is_cod:
        fee_basis = "buyer_cod"
        comparable = None
    elif shipping_fee == 0 or shipping_status in ("free", "seller_included"):
        fee_basis = "seller_included"
        comparable = int(price) if price is not None else None
    elif isinstance(shipping_fee, (int, float)) and shipping_fee > 0:
        fee_basis = "fixed_known"
        comparable = int(price + shipping_fee) if price is not None else None
    else:
        fee_basis = "unknown"
        comparable = None

    is_auction_won = source == "yahoo_auctions" and ("落札" in signal or "won" in signal or (bid_count or 0) >= 1)
    is_explicit_sale = is_auction_won or "explicit_sold_price" in signal or "confirmed_sale" in signal
    if source not in ("jimoty", "surugaya") and is_explicit_sale and event_ts is not None and (price or 0) > 0:
        return {
            "tier": "E1",
            "reason": "confirmed_sale_exact_time",
            "fee_basis": fee_basis,
            "comparable_price": comparable,
            "event_precision": "exact",
        }

    precision = "exact" if event_ts is not None else ("interval" if (last_active_ts is not None or first_sold_ts is not None) else "unknown")
    return {
        "tier": "E2",
        "reason": "sold_last_visible_or_interval",
        "fee_basis": fee_basis,
        "comparable_price": comparable,
        "event_precision": precision,
    }


def compare_old_vs_new_window_bias(records: list[dict], now_ts: float, window_days: int) -> dict:
    """K11 read-only comparison of legacy detectedAt/priceTotalEst window vs
    audited E1/E2 event-time/interval + physical-unit deduplicated window."""
    cutoff = now_ts - window_days * 86400
    old_prices = [
        int(r["price_total_est"])
        for r in records
        if r.get("status") == "sold"
        and not r.get("needs_review", False)
        and r.get("detected_ts") is not None
        and cutoff <= float(r["detected_ts"]) <= now_ts
    ]

    seen_units: set[str] = set()
    e1_prices: list[int] = []
    e2_prices: list[int] = []
    dropped_e4 = 0
    rescued_late_sold = 0
    boundary_uncertain = 0
    deduped_units = 0

    for r in records:
        audit = classify_sold_evidence_tier(r)
        tier = audit["tier"]
        if tier == "E4":
            if r.get("status") == "sold":
                dropped_e4 += 1
            continue
        if tier == "E3":
            continue

        unit_key = str(r.get("physical_unit_group_id") or r.get("id") or id(r))
        if unit_key in seen_units:
            deduped_units += 1
            continue

        price = audit["comparable_price"] if audit["comparable_price"] is not None else r.get("price")
        if price is None or price <= 0:
            continue

        detected_ts = r.get("detected_ts")
        event_ts = r.get("event_ts")
        last_active_ts = r.get("last_active_ts")
        first_sold_ts = r.get("first_sold_ts")

        if event_ts is not None:
            if not (cutoff <= float(event_ts) <= now_ts):
                continue
            seen_units.add(unit_key)
            if detected_ts is not None and float(detected_ts) < cutoff:
                rescued_late_sold += 1
            if tier == "E1":
                e1_prices.append(int(price))
            else:
                e2_prices.append(int(price))
        elif last_active_ts is not None or first_sold_ts is not None:
            if first_sold_ts is not None and float(first_sold_ts) < cutoff:
                continue
            if last_active_ts is not None and float(last_active_ts) > now_ts:
                continue
            if (
                last_active_ts is not None
                and first_sold_ts is not None
                and float(last_active_ts) >= cutoff
                and float(first_sold_ts) <= now_ts
            ):
                seen_units.add(unit_key)
                if detected_ts is not None and float(detected_ts) < cutoff:
                    rescued_late_sold += 1
                e2_prices.append(int(price))
            else:
                seen_units.add(unit_key)
                boundary_uncertain += 1

    old_med = median_int(old_prices) if old_prices else None
    e1_med = median_int(e1_prices) if e1_prices else None
    e2_med = median_int(e2_prices) if e2_prices else None
    combined = e1_prices + e2_prices
    combined_med = median_int(combined) if combined else None
    ref_med = e1_med if e1_med is not None else combined_med
    bias_jpy = (old_med - ref_med) if (old_med is not None and ref_med is not None) else None
    bias_pct = round(bias_jpy / ref_med * 100, 1) if (bias_jpy is not None and ref_med) else None

    return {
        "windowDays": window_days,
        "oldCount": len(old_prices),
        "oldMedianJpy": old_med,
        "newE1Count": len(e1_prices),
        "newE2Count": len(e2_prices),
        "e2BoundaryUncertainCount": boundary_uncertain,
        "droppedE4Count": dropped_e4,
        "dedupedPhysicalUnitCount": deduped_units,
        "rescuedLateSoldCount": rescued_late_sold,
        "newE1MedianJpy": e1_med,
        "newE2MedianJpy": e2_med,
        "combinedMedianJpy": combined_med,
        "medianBiasJpy": bias_jpy,
        "medianBiasPct": bias_pct,
    }


def main() -> int:
    env = load_env()
    try:
        rate, rate_date = fetch_usd_jpy()
    except Exception as exc:  # noqa: BLE001 - any failure must abort the export
        raise fail(f"USD/JPY fetch failed: {exc}")

    catalog_rows = run_sql(env, """
        SELECT p.id, p.canonical_key, p.canonical_name, p.normalized_name,
               COALESCE(p.release_year, 0), f.key, COALESCE(f.name_en, ''),
               s.key, COALESCE(s.name_en, ''),
               COALESCE(tt.key, p.product_line, 'dx_belt'),
               COALESCE(mf.name_en, 'Bandai')
        FROM products p
        JOIN franchises f ON f.id = p.franchise_id
        LEFT JOIN series s ON s.id = p.series_id
        LEFT JOIN toy_types tt ON tt.id = p.toy_type_id
        LEFT JOIN manufacturers mf ON mf.id = p.manufacturer_id
        WHERE f.key IN ('KAMEN_RIDER', 'ULTRAMAN')
    """)

    alias_rows = run_sql(env, """
        SELECT entity_key, alias_text FROM catalog_aliases WHERE entity_type = 'product'
    """)
    aliases_by_key: dict[str, list[str]] = {}
    for entity_key, alias_text in alias_rows:
        if alias_text:
            aliases_by_key.setdefault(entity_key, []).append(alias_text)

    item_rows = run_sql(env, """
        SELECT product_id, "priceTotalEst", "conditionGrade",
               EXTRACT(EPOCH FROM "detectedAt"), 
               CASE WHEN "listedAt" IS NULL THEN '' ELSE EXTRACT(EPOCH FROM "listedAt")::text END,
               CASE WHEN "lastSeenAt" IS NULL THEN '' ELSE EXTRACT(EPOCH FROM "lastSeenAt")::text END
        FROM "Item"
        WHERE status = 'sold' AND "needsReview" = false AND product_id IS NOT NULL
    """)

    now = datetime.now(timezone.utc)
    now_ts = now.timestamp()
    items_by_product: dict[str, list[dict]] = {}
    for product_id, price, grade, detected_ts, listed_ts, seen_ts in item_rows:
        items_by_product.setdefault(product_id, []).append({
            "price": int(float(price)),
            "grade": grade,
            "ts": float(detected_ts),
            "listed": float(listed_ts) if listed_ts else None,
            "seen": float(seen_ts) if seen_ts else None,
        })

    def window_items(items: list[dict], days: int) -> list[dict]:
        cutoff = now_ts - days * 86400
        return [i for i in items if i["ts"] >= cutoff]

    def condition_metric(items30: list[dict], bucket: str) -> dict:
        prices = [i["price"] for i in items30 if GRADE_MAP.get(i["grade"]) == bucket]
        clipped = iqr_clip(prices)
        metric = {
            "medianPriceJpy": int(round(percentile(sorted(clipped), 0.5))) if clipped else None,
            "medianPriceUsd": round(percentile(sorted(clipped), 0.5) / rate, 2) if clipped else None,
            "soldVolume30d": len(prices),
        }
        if clipped:
            metric["priceMinJpy"] = int(round(percentile(sorted(clipped), 0.1)))
            metric["priceMaxJpy"] = int(round(percentile(sorted(clipped), 0.9)))
        if bucket == "damaged_or_junk":
            metric["note"] = DAMAGED_NOTE
        return metric

    def series_points(items: list[dict], days: int | None, bucket_days: int) -> list[dict]:
        scoped = items if days is None else window_items(items, days)
        buckets: dict[str, list[dict]] = {}
        for item in scoped:
            dt = datetime.fromtimestamp(item["ts"], timezone.utc)
            if bucket_days == 1:
                start = dt.date()
            else:
                start = (dt - timedelta(days=dt.weekday())).date()
            buckets.setdefault(start.isoformat(), []).append(item)
        points = []
        for date_key in sorted(buckets):
            group = buckets[date_key]
            point = {
                "date": date_key,
                "medianJpy": median_int([i["price"] for i in group]),
                "volume": len(group),
                "byGrade": {
                    "sealed": (lambda v: int(round(percentile(sorted(v), 0.5))) if v else None)(
                        [i["price"] for i in group if i["grade"] == "new_sealed"]),
                    "cib": (lambda v: int(round(percentile(sorted(v), 0.5))) if v else None)(
                        [i["price"] for i in group if i["grade"] == "like_new"]),
                    "loose": (lambda v: int(round(percentile(sorted(v), 0.5))) if v else None)(
                        [i["price"] for i in group if i["grade"] == "used"]),
                },
            }
            points.append(point)
        return points

    used_slugs: set[str] = set()
    models = []
    total_sales = 0
    for row in catalog_rows:
        (product_id, canonical_key, canonical_name, normalized_name, release_year,
         franchise_key, franchise_name_en, s_key, s_name_en, toy_type, manufacturer) = row
        items = items_by_product.get(product_id, [])
        items90 = window_items(items, 90)
        if not items90:
            continue  # spec: only models with verified sales in the 90d window
        total_sales += len(items90)
        items30 = window_items(items, 30)
        items_prior = [i for i in items if now_ts - 60 * 86400 <= i["ts"] < now_ts - 30 * 86400]

        prices30 = iqr_clip([i["price"] for i in items30])
        prices90 = iqr_clip([i["price"] for i in items90])
        chosen = prices30 if prices30 else prices90
        median_jpy = int(round(percentile(sorted(chosen), 0.5)))
        range_min = int(round(percentile(sorted(chosen), 0.1)))
        range_max = int(round(percentile(sorted(chosen), 0.9)))

        trend = 0.0
        if prices30 and items_prior:
            prior_median = percentile(sorted([i["price"] for i in items_prior]), 0.5)
            if prior_median > 0:
                trend = round((percentile(sorted(prices30), 0.5) - prior_median) / prior_median * 100, 1)

        sell_hours = [
            (i["seen"] - i["listed"]) / 3600.0
            for i in items90
            if i["listed"] and i["seen"] and i["seen"] > i["listed"]
        ]
        avg_sell_hours = round(sum(sell_hours) / len(sell_hours), 1) if sell_hours else 0

        franchise = franchise_key.lower()
        franchise_display = franchise_name_en or ("Kamen Rider" if franchise == "kamen_rider" else "Ultraman")
        s_slug, _ = series_slug(s_key, franchise_key)
        series_display = s_name_en or franchise_display
        slug = slugify(normalized_name, canonical_key, used_slugs)
        name_clean = clean_product_name(canonical_name or "")
        canonical_slug = f"{franchise.replace('_', '-')}/{s_slug}/{slug}"

        models.append({
            "slug": slug,
            "canonicalSlug": canonical_slug,
            "canonicalNameEn": name_clean,
            "canonicalNameJa": name_clean,
            "romaji": normalized_name or "",
            "aliases": aliases_by_key.get(canonical_key, []),
            "franchise": franchise,
            "franchiseNameEn": franchise_display,
            "series": s_slug,
            "seriesNameEn": series_display,
            "toyType": (toy_type or "dx_belt").lower(),
            "manufacturer": manufacturer or "Bandai",
            "releaseYear": int(release_year) if str(release_year).isdigit() else 0,
            "originalMsrpJpy": 0,
            "metrics": {
                "overall": {
                    "medianPriceJpy": median_jpy,
                    "medianPriceUsd": round(median_jpy / rate, 2),
                    "priceRangeMinJpy": range_min,
                    "priceRangeMaxJpy": range_max,
                    "soldVolume30d": len(items30),
                    "soldVolume90d": len(items90),
                    "priceTrendPct30d": trend,
                    "averageSellHours": avg_sell_hours,
                },
                "byCondition": {key: condition_metric(items30, key) for key in CONDITION_KEYS},
                "marketSpread": {
                    "japanDomesticC2cMedianJpy": median_jpy,
                    "japanShopBuybackFloorJpy": 0,
                    "westernEbayAvgUsd": 0,
                    "arbitrageOpportunityUsd": 0,
                },
            },
            "timeSeries": {
                "days30": series_points(items, 30, 1),
                "days90": series_points(items, 90, 1),
                "year1": series_points(items, 365, 7),
                "all": series_points(items, None, 7),
            },
        })

    models.sort(key=lambda m: (m["franchise"], m["series"], m["canonicalNameEn"]))

    export = {
        "version": "1.0.0",
        "pipelineStatus": "ready",
        "pipelineMessage": (
            f"Live index: {len(models)} models aggregated from {total_sales} verified "
            "sold listings. Updated daily at 03:00 JST."
        ),
        "lastExportAt": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "exchangeRateUsdJpy": rate,
        "exchangeRateDate": rate_date,
        "platformsTracked": PLATFORMS,
        "models": models,
    }

    out_path = CHECKOUT / "data" / "export.json"
    write_export_snapshot_readonly(export, out_path)
    print(f"[tokuprice-export] wrote {out_path} models={len(models)} sales90d={total_sales} rate={rate}")

    pub = publish_export_snapshot(CHECKOUT)
    if not pub["pushed"]:
        print(
            "[tokuprice-export] read-only export complete; no commit/push "
            f"(reason={pub['reason']})"
        )
        return 0
    print(f"[tokuprice-export] pushed to honru09/tokuprice main (approval={pub['approvalId']})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
