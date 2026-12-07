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
 * Jupiter price lookup backoff (approved by the original owner, Dec 6 2026). Operational plumbing, not a trading limit:
 * a 429 or 5xx is retried after about 1.5 s, then about 3 s (each jittered by +/-25%), and the whole
 * lookup never runs longer than the budget so a tick stays inside its 15 s interval and marks stay fresh.
 */
export const PRICE_RETRY_DELAYS_MS: readonly number[] = [1_500, 3_000];
export const PRICE_RETRY_JITTER = 0.25;
export const PRICE_LOOKUP_BUDGET_MS = 10_000;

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
  sessionMs: 12 * 60 * 60 * 1000,
  minPositionUsd: 0.5,
  maxPositionFraction: 0.2,
  maxOpenPositions: 2,
  stopLossFraction: 0.15,
  takeProfitFraction: 0.3,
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
