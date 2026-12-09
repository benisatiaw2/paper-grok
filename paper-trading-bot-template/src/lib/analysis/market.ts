import type { Candidate, FlowM15, JupiterQuote, PriceBatch, PriceQuote, SafetyCheck } from "@/lib/domain";

export interface MarketData {
  scan(signal?: AbortSignal): Promise<{ ok: boolean; candidates: Candidate[]; note: string }>;
  safety(candidate: Candidate, signal?: AbortSignal): Promise<SafetyCheck[]>;
  quoteBuy(mint: string, lamports: string, signal?: AbortSignal): Promise<JupiterQuote | null>;
  quoteSell(
    mint: string,
    tokenRaw: string,
    signal?: AbortSignal,
    opts?: { entrySpacing?: boolean },
  ): Promise<JupiterQuote | null>;
  /** One batched lookup for several mints (SOL included). Never throws; reports the HTTP status. */
  prices(mints: string[], signal?: AbortSignal): Promise<PriceBatch>;
  price(mint: string, signal?: AbortSignal): Promise<PriceQuote | null>;
  solPrice(signal?: AbortSignal): Promise<PriceQuote | null>;
  /**
   * Shadow-only batched lookup: one attempt, never retried, spends only budget
   * headroom above the real-path reserve. `skipped` says why no call was made.
   */
  shadowPrices(
    mints: string[],
    signal?: AbortSignal,
  ): Promise<{ prices: Map<string, PriceQuote>; status: number | null; skipped: "paused" | "budget" | null }>;
  /** Buys and sells over the last 15 minutes. Null when the source has no m15 window for the mint. */
  flowM15(mint: string, pairAddress: string | null, signal?: AbortSignal): Promise<FlowM15 | null>;
}
