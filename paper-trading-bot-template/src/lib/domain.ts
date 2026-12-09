import type { SafetyName } from "@/lib/config";

export type SafetyStatus = "pass" | "fail" | "unverified";

export type SafetyCheck = {
  name: SafetyName | string;
  status: SafetyStatus;
  detail: string;
};

export type Candidate = {
  mint: string;
  symbol: string;
  pairAddress: string | null;
  priceUsd: number | null;
  liquidityUsd: number | null;
  priceChangeH1: number | null;
  volumeH1Usd: number | null;
  buysH1: number | null;
  sellsH1: number | null;
  source: "dexscreener" | "geckoterminal";
  /** Which list put this mint in the scan. Optional: older rows and tests do not set it. */
  origin?: "trending" | "boosted" | "both";
  fetchedAt: number;
};

/**
 * What the bot saw when it opened a position. Logging only: nothing reads it
 * for a decision. Every field can be null, and old records have none.
 */
export type EntryContext = {
  source: string | null;
  origin: string | null;
  priceChangeH1: number | null;
  volumeH1Usd: number | null;
  liquidityUsd: number | null;
  buysH1: number | null;
  sellsH1: number | null;
  priceImpactFraction: number | null;
  quoteSlippageBps: number | null;
  quoteDivergenceFraction: number | null;
  solUsd: number | null;
  /** True when this mint's most recent earlier trade closed by stop-loss. Absent on old records. */
  isReentry?: boolean;
  reentryLastStopEntryUsd?: number | null;
  reentryPriceUsd?: number | null;
  reentryM15Buys?: number | null;
  reentryM15Sells?: number | null;
};

/** Pool transactions over the last 15 minutes, from GeckoTerminal. */
export type FlowM15 = { buys: number; sells: number; fetchedAt: number };

export type JupiterQuote = {
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  priceImpactFraction: number;
  swapUsdValue: number;
  slippageBps: number;
  routeLabel: string;
  fetchedAt: number;
};

export type PriceQuote = {
  usdPrice: number;
  decimals: number | null;
  liquidityUsd: number | null;
  fetchedAt: number;
};

/** One HTTP attempt of a batched price lookup. `delayMs` is the wait before this attempt (0 for the first). */
export type PriceAttempt = { attempt: number; status: number | null; ok: boolean; delayMs: number; ms: number };

/** Result of one batched Jupiter price lookup. `prices` holds only mints the API returned. */
export type PriceBatch = {
  prices: Map<string, PriceQuote>;
  ok: boolean;
  /** HTTP status of the last attempt, or null when no response arrived. */
  status: number | null;
  retried: boolean;
  error: string | null;
  /** Every HTTP attempt, in order, for the decision log. Absent on fakes that do not model retries. */
  attempts?: PriceAttempt[];
};

/** One sell leg of a position. A position that took its partial take-profit has two legs. */
export type ExitLeg = {
  kind: "partial_take_profit" | "final";
  at: number;
  priceUsd: number;
  /** Tokens sold in this leg, in UI units and in raw units. */
  qty: number;
  tokenRaw: string;
  proceedsUsd: number;
  feeUsd: number;
  /** Proceeds minus fee minus the cost basis (entry notional + entry fee) of the tokens sold. */
  realizedPnlUsd: number;
  /** The fresh token mark that triggered the leg. Absent on the final leg. */
  markUsd?: number;
};

/**
 * Shadow stop for the remaining half of a position that took its partial take-profit. Pure bookkeeping:
 * it is filled in as marks arrive and never causes a sale. Hypothetical numbers use the first fresh mark
 * at or below the shadow stop as the exit price and one entry-sized network fee, with no price impact,
 * so they are slightly optimistic compared with a real quoted exit.
 */
export type ShadowStop = {
  variant: "remainder_stop_entry_minus_5pct";
  stopFraction: number;
  /** Entry price * (1 - stopFraction). */
  stopPriceUsd: number;
  armedAt: number;
  triggeredAt: number | null;
  triggerMarkUsd: number | null;
  hypotheticalExitPriceUsd: number | null;
  hypotheticalProceedsUsd: number | null;
  hypotheticalFeeUsd: number | null;
  /** P&L of the remaining half only, same cost basis the real final leg uses. */
  hypotheticalFinalLegPnlUsd: number | null;
};

/** The shadow stop compared with what really happened, written when the trade closes. */
export type ShadowResult = ShadowStop & {
  closedAt: number;
  actualReason: string;
  actualFinalPriceUsd: number;
  actualFinalLegPnlUsd: number;
  /** Partial leg + the shadow's remainder (equals the real trade when the shadow never triggered). */
  hypotheticalTradePnlUsd: number;
  actualTradePnlUsd: number;
  /** hypothetical - actual for the whole trade. Positive = the shadow stop would have done better. */
  deltaUsd: number;
};

export type ExitReason =
  | "stop_loss"
  | "take_profit"
  | "trailing_stop"
  | "kill_switch"
  | "take_profit_now"
  | "session_goal"
  | "session_time"
  | "manual_confirmed";

export type StopReason =
  | "kill_switch"
  | "take_profit_now"
  | "session_time"
  | "session_goal"
  | "insufficient_capital"
  | "human_gate"
  | "chain_complete";
