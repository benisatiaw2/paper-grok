import { LIMITS, type Limits } from "@/lib/config";
import { maxDrawdownFraction, winRate, expectedValue } from "@/lib/metrics";
import { networkFeeUsd, roundUsd } from "@/lib/execution/paper";

/**
 * Historical Jupiter quotes and historical safety snapshots are not on the free
 * sources this bot is allowed to use. The execution-accurate path therefore
 * refuses to fill. The candle replay below is a separate, labeled approximation.
 */

export type Candle = {
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volumeUsd: number;
};

export type ExecutionAccurateReport = {
  kind: "execution-accurate";
  available: false;
  tradeCount: 0;
  evUsd: null;
  winRate: null;
  maxDrawdown: null;
  reason: string;
  source: string;
};

export type ReplayTrade = {
  entryPriceUsd: number;
  exitPriceUsd: number;
  notionalUsd: number;
  pnlUsd: number;
  reason: "stop_loss" | "take_profit" | "session_time";
  openedAt: number;
  closedAt: number;
};

export type CandleReplayReport = {
  kind: "candle-approximation";
  label: string;
  safetyFilters: "not applied — historical safety snapshots are not available";
  fillModel: string;
  source: string;
  candlesUsed: number;
  sessionHours: number;
  tradeCount: number;
  evUsd: number | null;
  winRate: number | null;
  maxDrawdown: number | null;
  skipsNoData: number;
  unclosedBecause: string | null;
  trades: ReplayTrade[];
  note: string;
};

export const EXECUTION_ACCURATE_REASON =
  "Free sources do not provide historical Jupiter quotes, historical priority fees, or historical mint, holder, and LP snapshots at trade time. The execution-accurate backtest refused to invent those fills. Trade count is 0 and EV, win rate, and max drawdown are not reported as if they had been measured.";

export function executionAccurateBacktest(): ExecutionAccurateReport {
  return {
    kind: "execution-accurate",
    available: false,
    tradeCount: 0,
    evUsd: null,
    winRate: null,
    maxDrawdown: null,
    reason: EXECUTION_ACCURATE_REASON,
    source: "none — historical Jupiter quotes are not freely available",
  };
}

function solCloseAt(solCandles: Candle[], t: number): number | null {
  const match = solCandles.find((candle) => candle.t === t);
  if (!match || !(match.close > 0)) return null;
  return match.close;
}

export function replayCandleSession(input: {
  candles: Candle[];
  solCandles: Candle[];
  limits?: Limits;
}): CandleReplayReport {
  const limits = input.limits ?? LIMITS;
  const slip = limits.maxSlippageBps / 10_000;
  const ordered = input.candles
    .filter((candle) => candle.close > 0 && candle.open > 0 && candle.high >= candle.low)
    .slice()
    .sort((a, b) => a.t - b.t);
  const base: Omit<CandleReplayReport, "tradeCount" | "evUsd" | "winRate" | "maxDrawdown" | "trades" | "note" | "skipsNoData" | "unclosedBecause" | "candlesUsed"> = {
    kind: "candle-approximation",
    label: "NOT execution-accurate. Candle closes adjusted by the configured adverse slippage. Safety filters are off in this replay only.",
    safetyFilters: "not applied — historical safety snapshots are not available",
    fillModel:
      "Buy fill = candle close * (1 + slippage cap). Sell fill = stop, take-profit, or gap open, times (1 - slippage cap). Fee = 55,000 lamports valued at that hour's SOL/USD candle close. Missing SOL close skips the action and logs no data. No prices are interpolated across missing hours.",
    source: "GeckoTerminal hourly OHLCV. Limit about 1,000 candles per pool request. This is a pool candle, not a Jupiter quote.",
    sessionHours: limits.sessionMs / 3_600_000,
  };
  if (ordered.length === 0) {
    return {
      ...base,
      candlesUsed: 0,
      tradeCount: 0,
      evUsd: null,
      winRate: null,
      maxDrawdown: null,
      skipsNoData: 0,
      unclosedBecause: null,
      trades: [],
      note: "no data: no candles in the replay window",
    };
  }
  const end = ordered[ordered.length - 1]?.t ?? 0;
  const start = end - limits.sessionMs / 1000;
  const window = ordered.filter((candle) => candle.t >= start && candle.t <= end);
  let cash: number = limits.startingCashUsd;
  let skipsNoData = 0;
  const trades: ReplayTrade[] = [];
  const equity: number[] = [cash];
  let position: {
    entryPriceUsd: number;
    qty: number;
    stop: number;
    takeProfit: number;
    costBasis: number;
    notionalUsd: number;
    openedAt: number;
  } | null = null;
  let unclosedBecause: string | null = null;
  const closePosition = (
    exitPrice: number,
    reason: ReplayTrade["reason"],
    candle: Candle,
  ): boolean => {
    if (!position) return false;
    const sol = solCloseAt(input.solCandles, candle.t);
    const fee = networkFeeUsd(sol, limits.networkFeeLamports);
    if (fee == null) {
      skipsNoData += 1;
      return false;
    }
    const proceeds = exitPrice * position.qty;
    const pnl = roundUsd(proceeds - fee - position.costBasis);
    cash = roundUsd(cash + proceeds - fee);
    trades.push({
      entryPriceUsd: position.entryPriceUsd,
      exitPriceUsd: exitPrice,
      notionalUsd: position.notionalUsd,
      pnlUsd: pnl,
      reason,
      openedAt: position.openedAt,
      closedAt: candle.t,
    });
    position = null;
    return true;
  };

  for (const candle of window) {
    let exitedThisCandle = false;
    if (position) {
      const stop = position.stop;
      const takeProfit = position.takeProfit;
      const stopTouched = candle.low <= stop;
      const takeTouched = candle.high >= takeProfit;
      if (stopTouched || takeTouched) {
        let exitPrice: number;
        let reason: ReplayTrade["reason"];
        if (stopTouched) {
          reason = "stop_loss";
          exitPrice = (candle.open <= stop ? candle.open : stop) * (1 - slip);
        } else {
          reason = "take_profit";
          exitPrice = takeProfit * (1 - slip);
        }
        if (closePosition(exitPrice, reason, candle)) exitedThisCandle = true;
      }
    }
    if (!position && !exitedThisCandle) {
      const change = ((candle.close - candle.open) / candle.open) * 100;
      const signal =
        change >= limits.minSignalChangeH1Pct &&
        change <= limits.maxSignalChangeH1Pct &&
        candle.volumeUsd >= limits.minSignalVolumeH1Usd;
      if (signal && cash >= limits.minPositionUsd) {
        const sol = solCloseAt(input.solCandles, candle.t);
        const fee = networkFeeUsd(sol, limits.networkFeeLamports);
        if (fee == null) {
          skipsNoData += 1;
        } else {
          const notional = Math.min(cash * limits.maxPositionFraction, cash - fee);
          if (notional >= limits.minPositionUsd) {
            const entryPrice = candle.close * (1 + slip);
            const qty = notional / entryPrice;
            cash = roundUsd(cash - notional - fee);
            position = {
              entryPriceUsd: entryPrice,
              qty,
              stop: entryPrice * (1 - limits.stopLossFraction),
              takeProfit: entryPrice * (1 + limits.takeProfitFraction),
              costBasis: notional + fee,
              notionalUsd: notional,
              openedAt: candle.t,
            };
          }
        }
      }
    }
    const marked = position ? cash + position.qty * candle.close : cash;
    equity.push(marked);
  }

  const last = window[window.length - 1];
  if (position && last) {
    const exitPrice = last.close * (1 - slip);
    const closed = closePosition(exitPrice, "session_time", last);
    if (!closed) unclosedBecause = "no data: session flatten had no SOL close for the fee";
    else equity.push(cash);
  }

  const pnls = trades.map((trade) => trade.pnlUsd);
  return {
    ...base,
    candlesUsed: window.length,
    tradeCount: trades.length,
    evUsd: expectedValue(pnls),
    winRate: winRate(pnls),
    maxDrawdown: maxDrawdownFraction(equity),
    skipsNoData,
    unclosedBecause,
    trades,
    note:
      window.length === 0
        ? "no data: no candles inside the 12 hour session window"
        : "One session only. The replay does not auto-start another session. Safety filters were not applied because they cannot be verified on this history.",
  };
}
