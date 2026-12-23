"use client";

import { useEffect, useRef, useState } from "react";
import { useReducedMotion } from "motion/react";
import { TERMS } from "../lib/terms";
import { readFetchError } from "../lib/fetch-error";
import styles from "./finance-panel.module.css";

export type FinancePayerBreakdown = {
  goods: number;
  transport: number;
  postage: number;
  other: number;
  total: number;
};

export type FinanceSummary = {
  totalCostYen: number;
  goodsCostYen?: number;
  transportCostYen?: number;
  postageCostYen?: number;
  otherCostYen?: number;
  wangCostYen?: number;
  longCostYen?: number;
  wang?: FinancePayerBreakdown;
  long?: FinancePayerBreakdown;
  totalIncomeYen: number;
  netProfitYen: number;
};

const yen = (value: number) =>
  `${value < 0 ? "−" : ""}¥${Math.abs(Math.round(value)).toLocaleString("ja-JP")}`;

/** Ease-out count-up; snaps straight to the value under reduced motion. */
function useCountUp(target: number | null, reduceMotion: boolean) {
  const [display, setDisplay] = useState(0);
  const frameRef = useRef(0);
  useEffect(() => {
    if (target === null) return;
    if (reduceMotion) {
      setDisplay(target);
      return;
    }
    const started = performance.now();
    const duration = 900;
    const tick = (now: number) => {
      const progress = Math.min(1, (now - started) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      setDisplay(Math.round(target * eased));
      if (progress < 1) frameRef.current = requestAnimationFrame(tick);
    };
    frameRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frameRef.current);
  }, [target, reduceMotion]);
  return display;
}

function Figure({
  label,
  value,
  reduceMotion,
  tone,
  subtitle,
}: {
  label: string;
  value: number | null;
  reduceMotion: boolean;
  tone?: "positive" | "negative";
  subtitle?: string;
}) {
  const display = useCountUp(value, reduceMotion);
  // The value is nowrap in a ~113px column on phones, so its size steps
  // down by the target's glyph count (the target, not the animating
  // display value, so the tier never jumps mid-count-up): 9-10 glyphs
  // use long (e.g. −¥105,309), 11+ use xlong.
  const glyphs = value === null ? 0 : yen(value).length;
  const tier = glyphs >= 11 ? "xlong" : glyphs >= 9 ? "long" : "default";
  return (
    <div className={styles.figure}>
      <span className={styles.label}>{label}</span>
      <strong
        className={`${styles.value} ${tier === "long" ? styles.valueLong : ""} ${tier === "xlong" ? styles.valueXlong : ""} ${tone ? styles[tone] : ""}`}
        data-tier={tier}
        aria-label={value === null ? undefined : `${label} ${yen(value)}`}
      >
        {value === null ? "—" : yen(display)}
      </strong>
      {subtitle && <span className={styles.subtitle}>{subtitle}</span>}
    </div>
  );
}

/**
 * The home money strip: one pool, three numbers - everything ever
 * spent on purchases, everything ever taken in from sales, and the
 * difference. Pinned above the todo queues; when the API returns the
 * 4-category split, shows a compact breakdown strip underneath so
 * goods vs transport/postage/other costs are visible at a glance.
 */
export function FinancePanel({
  apiBaseUrl,
  refreshKey,
}: {
  apiBaseUrl: string;
  refreshKey?: unknown;
}) {
  const reduceMotion = useReducedMotion() ?? false;
  const [summary, setSummary] = useState<FinanceSummary | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    void (async () => {
      try {
        const response = await fetch(`${apiBaseUrl}/finance/summary`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok)
          throw new Error(await readFetchError(response, "财务汇总加载失败"));
        const payload = (await response.json()) as FinanceSummary;
        setSummary({
          totalCostYen: payload.totalCostYen ?? 0,
          goodsCostYen: payload.goodsCostYen,
          transportCostYen: payload.transportCostYen,
          postageCostYen: payload.postageCostYen,
          otherCostYen: payload.otherCostYen,
          wangCostYen: payload.wangCostYen,
          longCostYen: payload.longCostYen,
          wang: payload.wang,
          long: payload.long,
          totalIncomeYen: payload.totalIncomeYen ?? 0,
          netProfitYen: payload.netProfitYen ?? 0,
        });
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    })();
    return () => controller.abort();
  }, [apiBaseUrl, attempt, refreshKey]);

  const net = summary?.netProfitYen ?? null;
  const hasBreakdown =
    summary !== null &&
    (summary.goodsCostYen !== undefined ||
      summary.transportCostYen !== undefined ||
      summary.postageCostYen !== undefined ||
      summary.otherCostYen !== undefined);
  const hasPayerSplit =
    summary !== null &&
    (summary.wangCostYen !== undefined || summary.longCostYen !== undefined);

  return (
    <section className={styles.wrapper} aria-label="财务汇总">
      <div className={styles.panel}>
        <Figure
          label={TERMS.totalCost}
          value={summary?.totalCostYen ?? null}
          reduceMotion={reduceMotion}
          subtitle="总投入"
        />
        <Figure
          label={TERMS.totalIncome}
          value={summary?.totalIncomeYen ?? null}
          reduceMotion={reduceMotion}
          subtitle="售出到账"
        />
        <Figure
          label={TERMS.netProfit}
          value={net}
          reduceMotion={reduceMotion}
          tone={net === null ? undefined : net >= 0 ? "positive" : "negative"}
          subtitle="收入 − 总投入"
        />
        {failed && (
          <button
            type="button"
            className={styles.retry}
            onClick={() => setAttempt((value) => value + 1)}
          >
            重试
          </button>
        )}
      </div>
      {(hasBreakdown || hasPayerSplit) && (
        <div
          className={styles.breakdownCard}
          data-testid="finance-cost-breakdown"
          aria-label="总投入分类与支出人明细"
        >
          {hasPayerSplit && (
            <div className={styles.payerRow} data-testid="finance-payer-split">
              <span>王支出 {yen(summary.wangCostYen ?? 0)}</span>
              <span className={styles.payerLong}>
                龙支出 {yen(summary.longCostYen ?? 0)}
              </span>
            </div>
          )}
          {hasBreakdown && (
            <div className={styles.breakdown}>
              <span>商品 {yen(summary.goodsCostYen ?? 0)}</span>
              <span>路费 {yen(summary.transportCostYen ?? 0)}</span>
              <span>邮费 {yen(summary.postageCostYen ?? 0)}</span>
              <span>其他 {yen(summary.otherCostYen ?? 0)}</span>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
