import type { FlowM15 } from "@/lib/domain";
import type { Persisted } from "@/lib/engine/state";

/** A mint whose most recent closed trade ended by stop-loss. */
export type LastStop = { mint: string; symbol: string; closedAt: number; entryPriceUsd: number };

/**
 * Mints whose MOST RECENT closed trade ended by stop-loss, with that trade's entry price.
 * Derived from persisted trades (current session plus saved session reports), so it survives
 * a restart and counts stop-outs from before this rule existed. A later non-stop close on the
 * same mint (take-profit, session end, ...) lifts the restriction.
 */
export function lastStopOuts(state: Persisted): Map<string, LastStop> {
  const latest = new Map<string, { closedAt: number; symbol: string; entryPriceUsd: number; stop: boolean }>();
  const consider = (
    mint: string,
    symbol: string,
    closedAt: number,
    entryPriceUsd: number,
    reason: string,
  ) => {
    const prior = latest.get(mint);
    if (prior && prior.closedAt >= closedAt) return;
    latest.set(mint, { closedAt, symbol, entryPriceUsd, stop: reason === "stop_loss" });
  };
  for (const report of state.history) {
    for (const trade of report.trades) {
      consider(trade.mint, trade.symbol, trade.closedAt, trade.entryPriceUsd, trade.reason);
    }
  }
  for (const trade of state.current.trades) {
    consider(trade.mint, trade.symbol, trade.closedAt, trade.entryPriceUsd, trade.exitReason);
  }
  const out = new Map<string, LastStop>();
  for (const [mint, row] of latest) {
    if (row.stop) out.set(mint, { mint, symbol: row.symbol, closedAt: row.closedAt, entryPriceUsd: row.entryPriceUsd });
  }
  return out;
}

export function fmtPrice(value: number): string {
  return Number.isFinite(value) ? value.toPrecision(6) : "n/a";
}

export type ReentryCheck =
  | { ok: true }
  | { ok: false; code: "data_missing" | "flow"; message: string };

/**
 * Re-entry has one condition (approved by the original owner, Dec 6 2026): more buys than sells over the last 15 minutes.
 * The earlier "price above the last stopped entry" condition was removed. Missing or stale m15 data
 * blocks (fails closed). `priceUsd` is the scan price, shown for context only; nothing is decided on it.
 */
export function reentryFlowCheck(input: {
  symbol: string;
  priceUsd: number | null;
  flow: FlowM15 | null;
  now: number;
  maxAgeMs: number;
}): ReentryCheck {
  const { symbol, priceUsd, flow, now, maxAgeMs } = input;
  const at = `price ${priceUsd != null ? fmtPrice(priceUsd) : "n/a"} at block time`;
  if (!flow) {
    return { ok: false, code: "data_missing", message: `re-entry blocked ${symbol}: data missing (m15 buys/sells), ${at}` };
  }
  const age = now - flow.fetchedAt;
  if (age < 0 || age > maxAgeMs) {
    return { ok: false, code: "data_missing", message: `re-entry blocked ${symbol}: data missing (m15 stale), ${at}` };
  }
  if (!(flow.buys > flow.sells)) {
    return {
      ok: false,
      code: "flow",
      message: `re-entry blocked ${symbol}: buys<=sells m15 (buys ${flow.buys}, sells ${flow.sells}), ${at}`,
    };
  }
  return { ok: true };
}

export function reentryAllowedMessage(symbol: string, priceUsd: number | null, lastEntryUsd: number, flow: FlowM15): string {
  return `re-entry allowed ${symbol} (m15 buys ${flow.buys} > sells ${flow.sells}; scan price ${priceUsd != null ? fmtPrice(priceUsd) : "n/a"}, last stopped entry ${fmtPrice(lastEntryUsd)}, no price condition)`;
}
