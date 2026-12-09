/**
 * Fixed paper-trading limits.
 * These are operational risk limits, not knobs for making a backtest look better.
 * Do not retune them after seeing results.
 */
/**
 * Partial take-profit. Approved by the original owner on Dec 6 2026 (PARTIAL_TP_TRIGGER=0.10, PARTIAL_TP_FRACTION=0.5).
 * Once a position's fresh mark is at least +10% over its entry price, sell 50% of the tokens once.
 * The rest keeps the unchanged stop-loss (-15% from entry) and take-profit (+30% from entry).
 */
export const PARTIAL_TP_TRIGGER = 0.1;
export const PARTIAL_TP_FRACTION = 0.5;

/**
 * SHADOW ONLY (approved by the original owner, Dec 6 2026): after a partial take-profit the bot also tracks a
 * hypothetical stop at entry -5% for the remaining half. It is only recorded (trade record and decision
 * log). It is never used to place an order, size a position, or change cash.
 */
export const SHADOW_REMAINDER_STOP_FRACTION = 0.05;

/**
 * Jupiter price lookup backoff (approved by the original owner, Dec 6 2026; 429 rule Dec 7 2026).
 * Operational plumbing, not a trading limit: a 5xx is retried after about 1.5 s, then about 3 s
 * (each jittered by +/-25%), inside a 10 s budget so a tick stays inside its 15 s interval.
 * A 429 is NEVER retried (owner rule, Dec 7 2026): retrying inside the 60 s sliding window only
 * burns the shared bucket; the next tick 15 s later sees a shifted window.
 */
export const PRICE_RETRY_DELAYS_MS: readonly number[] = [1_500, 3_000];
export const PRICE_RETRY_JITTER = 0.25;
export const PRICE_LOOKUP_BUDGET_MS = 10_000;

/**
 * Entry live-check retry spacing (owner rule, Dec 7 2026): entry quotes retry CONNECTION
 * failures only (no HTTP response), spaced 5 s, at most 2 retries, then fail closed.
 * A 429 is never retried. Exit quotes do not use this spacing.
 */
export const ENTRY_RETRY_SPACING_MS = 5_000;
export const ENTRY_RETRY_MAX = 2;

/**
 * Shadow 5-second checks (measurement only, Ronde-gated; owner rule Dec 7 2026).
 * Log-only counterfactual exit timing while a position is open and near a trigger level.
 * Never places or closes anything. Adoption of real 5 s checks requires >=10 informative
 * shadow triggers, median and total counterfactual delta > 0 after impact costs, and S-4
 * passing; otherwise the spacing is dropped and shadow turns off.
 * Ronde 2 (Dec 9 2026): S-4 failed twice (shadowMinute429 = 20 on the full Ronde 1
 * session), so adoption is dead under the registered rule and polling is OFF. Ledger
 * variant scoring is unaffected (ledger-only, zero requests).
 */
export const SHADOW5S = Object.freeze({
  enabled: false,
  intervalMs: 5_000,
  proximityFraction: 0.04,
  moveFraction: 0.02,
  budgetPerMinute: 24,
  reserveTokens: 8,
  pauseAfter429Ms: 60_000,
});

/** Permanent decision log on the data volume. Defaults; DECISION_LOG_DIR / DECISION_LOG_MAX_MB override them. */
export const DECISION_LOG = Object.freeze({
  /** Total size cap over all daily files. The oldest day is deleted first; today's file is never deleted. */
  maxTotalBytes: 100 * 1024 * 1024,
  /** Daily files older than this many days are deleted. */
  maxAgeDays: 30,
  /** Writing pauses while the volume has less free space than this, so state.json can always be saved. */
  minFreeBytes: 60 * 1024 * 1024,
});

export const LIMITS = Object.freeze({
  startingCashUsd: 5,
  defaultGoalUsd: 10_005,
  longTermTargetUsd: 1_000,
  /**
   * Session length 24 h (owner-approved deviation from the template's 12 h approval unit,
   * Dec 7 2026; 12 h supervision retained via checkpoint + intra-session stop-rule wakes).
   * Snapshotted into each session at start: changing this never extends a running session.
   */
  sessionMs: 24 * 60 * 60 * 1000,
  /**
   * Chain gates (lifetime closed trades): entries halt at the gate; the session
   * finalizes when flat. Ronde 2 (Dec 9 2026) rebases the gates to its own
   * evidence count: Ronde 1 stopped at the human gate with 52 lifetime trades,
   * so the Ronde 2 human gate is 52+30 and completion is 52+60 (before the
   * gap-extension rule, which is tracked in the ledger/report, not the engine).
   */
  chainGateTrades: 82,
  chainCompleteTrades: 112,
  /**
   * Ronde 1: min position 0.5 -> 0.25 so the 50% partial leg stays viable at
   * 10% sizing on a $5 session (leg = $0.25). Below this, entries fail closed.
   */
  minPositionUsd: 0.25,
  /**
   * Ronde 1 (owner-approved Dec 8 2026): sizing 20% -> 10% to buy evidence
   * quantity per paper dollar; primary metric is EV% so sizing does not
   * distort comparison against the template baseline.
   */
  maxPositionFraction: 0.1,
  maxOpenPositions: 2,
  stopLossFraction: 0.15,
  takeProfitFraction: 0.3,
  /**
   * Ronde 1 single strategy variable: after the partial take-profit, the
   * remaining half exits on a trailing stop 10% below its peak fresh mark
   * instead of riding to the fixed take-profit/stop. Chosen from shadow
   * variant scoring (trailing10 led at chain-stop, +2.48pp EV% on 8 triggers).
   */
  trailingStopFraction: 0.1,
  /** See PARTIAL_TP_TRIGGER. Approved by the original owner, Dec 6 2026. */
  partialTpTrigger: PARTIAL_TP_TRIGGER,
  /** See PARTIAL_TP_FRACTION. Approved by the original owner, Dec 6 2026. */
  partialTpFraction: PARTIAL_TP_FRACTION,
  maxSlippageBps: 150,
  /** Jupiter `priceImpactPct` is a fraction. 0.03 means 3%. */
  maxPriceImpactFraction: 0.03,
  minLiquidityUsd: 15_000,
  maxTopHolderPct: 15,
  minLpLockedPct: 70,
  maxQuoteAgeMs: 20_000,
  /** Typical Solana signature fee. Not a price. */
  baseFeeLamports: 5_000,
  /** Flat priority-fee assumption. Public quote APIs do not return the landed priority fee. */
  priorityFeeLamports: 50_000,
  networkFeeLamports: 55_000,
  /**
   * An exit whose stop-loss or take-profit already triggered off a fresh token mark may value its
   * network fee with the last-known SOL price if it is at most this old. Fee valuation only.
   */
  exitFeeSolMaxAgeMs: 5 * 60_000,
  minSignalChangeH1Pct: 3,
  maxSignalChangeH1Pct: 25,
  minSignalVolumeH1Usd: 20_000,
  /**
   * Ronde 2 single strategy variable (Dec 9 2026): entry requires h1 buys/sells
   * ratio >= 1.5, replacing the template's buys > sells. Chosen from shadow
   * variant scoring (bsratio15 led entry variants at +1.62pp EV%, n=24) and the
   * Ronde 1 diagnosis (clean entries died at stop-loss before partial TP; the
   * trailing variable was never exercised on clean trades). Trailing stop 10%,
   * sizing 10%, and all other Ronde 1 configuration are retained unchanged.
   */
  minBuySellRatioH1: 1.5,
  /** Extra round-trip buffer, in fraction, on top of impact and slippage caps. */
  roundTripBuffer: 0.01,
  manualPreviewMs: 20_000,
  tickMs: 15_000,
  safetyFailCacheMs: 5 * 60_000,
  safetyPassCacheMs: 60_000,
  confidencePrior: 8,
  confidenceSampleTrades: 60,
  confidenceCapBeforeSample: 79,
  maxActivity: 300,
  maxHistory: 40,
});

export type Limits = typeof LIMITS;

/**
 * Most mints one scan evaluates. DexScreener `tokens/v1` takes up to 30 addresses per call.
 * This only sizes the candidate universe. It is not a signal, safety, or execution threshold.
 */
export const MAX_SCAN_MINTS = 30;

export const SOL_MINT = "So11111111111111111111111111111111111111112";

export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

export const REQUIRED_SAFETY = [
  "mint_authority_revoked",
  "freeze_authority_revoked",
  "spl_mint_program",
  "liquidity_minimum",
  "holder_concentration",
  "lp_status",
  "rugcheck_danger",
  "transfer_fee",
  "not_flagged_rugged",
] as const;

export type SafetyName = (typeof REQUIRED_SAFETY)[number];

export const JUPITER_QUOTE_URL = "https://lite-api.jup.ag/swap/v1/quote";
export const JUPITER_PRICE_URL = "https://lite-api.jup.ag/price/v3";
export const DEXSCREENER_BOOSTS_URL = "https://api.dexscreener.com/token-boosts/top/v1";
export const DEXSCREENER_TOKENS_URL = "https://api.dexscreener.com/tokens/v1/solana";
export const GECKO_TRENDING_URL =
  "https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?page=1";
/** GeckoTerminal pool and token-pool lookups. Pools carry transactions for m5, m15, m30, h1. */
export const GECKO_SOLANA_URL = "https://api.geckoterminal.com/api/v2/networks/solana";
export const RUGCHECK_URL = "https://api.rugcheck.xyz/v1/tokens";

export const SOLANA_RPCS = [
  "https://api.mainnet-beta.solana.com",
  "https://solana-rpc.publicnode.com",
];
