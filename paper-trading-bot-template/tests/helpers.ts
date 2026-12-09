import { REQUIRED_SAFETY } from "@/lib/config";
import { SOL_MINT } from "@/lib/config";
import type { Candidate, FlowM15, JupiterQuote, PriceAttempt, PriceBatch, PriceQuote, SafetyCheck } from "@/lib/domain";
import type { EntryFacts } from "@/lib/execution/rules";
import type { MarketData } from "@/lib/analysis/market";

export function allPass(): SafetyCheck[] {
  return REQUIRED_SAFETY.map((name) => ({ name, status: "pass" as const, detail: "ok" }));
}

export function validEntry(overrides: Partial<EntryFacts> = {}): EntryFacts {
  return {
    now: 1_000_000,
    cashUsd: 10,
    equityUsd: 10,
    openPositions: 0,
    heldMints: [],
    mint: "Mint111",
    requestedNotionalUsd: 1,
    feeUsd: 0.00275,
    liquidityUsd: 50_000,
    safety: allPass(),
    signalReady: true,
    quote: {
      inAmount: "20000000",
      outAmount: "1000000",
      otherAmountThreshold: "985000",
      priceImpactFraction: 0.001,
      swapUsdValue: 1,
      slippageBps: 150,
      routeLabel: "test",
      fetchedAt: 1_000_000,
      decimals: 6,
    },
    simulationOk: true,
    simulationDetail: "simulation passed",
    ...overrides,
  };
}

export function candidate(now: number): Candidate {
  return {
    mint: "Mint111",
    symbol: "DOG",
    pairAddress: "pair",
    priceUsd: 1,
    liquidityUsd: 50_000,
    priceChangeH1: 10,
    volumeH1Usd: 40_000,
    buysH1: 100,
    sellsH1: 40,
    source: "dexscreener",
    fetchedAt: now,
  };
}

export function quote(swapUsdValue: number, now: number): JupiterQuote {
  return {
    inAmount: "20000000",
    outAmount: "1000000",
    otherAmountThreshold: "985000",
    priceImpactFraction: 0.001,
    swapUsdValue,
    slippageBps: 150,
    routeLabel: "test",
    fetchedAt: now,
  };
}

function abortReject(signal?: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (!signal) return;
    const fail = () => reject(new Error("aborted"));
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}

export class FakeMarket implements MarketData {
  now = () => 1_000_000;
  candidates: Candidate[] = [];
  scanOk = true;
  safetyChecks: SafetyCheck[] = allPass();
  buyQuote: JupiterQuote | null = null;
  sellQuote: JupiterQuote | null = null;
  sellValues: number[] | null = null;
  priceQuote: PriceQuote | null = {
    usdPrice: 1,
    decimals: 6,
    liquidityUsd: 50_000,
    fetchedAt: 1_000_000,
  };
  /** Per-mint mark override for the batched lookup (multi-position tests). */
  priceByMint = new Map<string, number>();
  sol = 50;
  /** When true the batched lookup leaves SOL out, as the API does when it has no price for it. */
  solMissing = false;
  /** HTTP status the batched price lookup reports. Anything but 200 returns no prices. */
  priceStatus: number | null = 200;
  /** When set, the batched lookup reports these HTTP attempts (to model retries for the decision log). */
  priceAttempts: PriceAttempt[] | null = null;
  /** Mint lists asked for, one entry per batched call. */
  priceCalls: string[][] = [];
  /** Last-15-minute pool flow returned by flowM15. Null means the source has no m15 data. */
  flow: { buys: number; sells: number } | null = { buys: 10, sells: 4 };
  flowCalls = 0;
  buyCalls = 0;
  sellCalls = 0;
  gate: Promise<void> | null = null;

  async scan(): Promise<{ ok: boolean; candidates: Candidate[]; note: string }> {
    return { ok: this.scanOk, candidates: this.candidates, note: this.scanOk ? "fake scan" : "no data: market scan failed" };
  }

  async safety(): Promise<SafetyCheck[]> {
    return this.safetyChecks;
  }

  async quoteBuy(_mint: string, _lamports: string, signal?: AbortSignal): Promise<JupiterQuote | null> {
    this.buyCalls += 1;
    if (this.gate) {
      try {
        await Promise.race([this.gate, abortReject(signal)]);
      } catch {
        return null;
      }
    }
    if (signal?.aborted || !this.buyQuote) return null;
    return { ...this.buyQuote, fetchedAt: this.now() };
  }

  /** Shadow lookup knobs: prices by mint, skip reason, and call log. */
  shadowPriceByMint = new Map<string, number>();
  shadowSkipped: "paused" | "budget" | null = null;
  shadowStatus: number | null = 200;
  shadowCalls: string[][] = [];

  async shadowPrices(mints: string[]): Promise<{
    prices: Map<string, PriceQuote>;
    status: number | null;
    skipped: "paused" | "budget" | null;
  }> {
    this.shadowCalls.push([...mints]);
    const prices = new Map<string, PriceQuote>();
    if (!this.shadowSkipped) {
      for (const mint of mints) {
        const usd = this.shadowPriceByMint.get(mint);
        if (usd != null) prices.set(mint, { usdPrice: usd, decimals: 6, liquidityUsd: 50_000, fetchedAt: this.now() });
      }
    }
    return { prices, status: this.shadowStatus, skipped: this.shadowSkipped };
  }

  async quoteSell(): Promise<JupiterQuote | null> {
    this.sellCalls += 1;
    const swap = this.sellValues?.shift();
    if (this.sellValues && swap == null) return null;
    const base = this.sellQuote ?? this.buyQuote;
    if (!base && swap == null) return null;
    return { ...(base as JupiterQuote), swapUsdValue: swap ?? (base as JupiterQuote).swapUsdValue, fetchedAt: this.now() };
  }

  async price(): Promise<PriceQuote | null> {
    if (!this.priceQuote) return null;
    return { ...this.priceQuote, fetchedAt: this.now() };
  }

  async prices(mints: string[]): Promise<PriceBatch> {
    this.priceCalls.push([...mints]);
    const prices = new Map<string, PriceQuote>();
    if (this.priceStatus !== 200) {
      return {
        prices,
        ok: false,
        status: this.priceStatus,
        retried: (this.priceAttempts?.length ?? 1) > 1,
        error: `http ${this.priceStatus}`,
        ...(this.priceAttempts ? { attempts: this.priceAttempts } : {}),
      };
    }
    for (const mint of mints) {
      if (mint === SOL_MINT) {
        if (!this.solMissing) {
          prices.set(mint, { usdPrice: this.sol, decimals: 9, liquidityUsd: 1_000_000, fetchedAt: this.now() });
        }
      } else if (this.priceQuote) {
        prices.set(mint, {
          ...this.priceQuote,
          usdPrice: this.priceByMint.get(mint) ?? this.priceQuote.usdPrice,
          fetchedAt: this.now(),
        });
      }
    }
    return {
      prices,
      ok: true,
      status: 200,
      retried: (this.priceAttempts?.length ?? 1) > 1,
      error: null,
      ...(this.priceAttempts ? { attempts: this.priceAttempts } : {}),
    };
  }

  async flowM15(): Promise<FlowM15 | null> {
    this.flowCalls += 1;
    return this.flow ? { ...this.flow, fetchedAt: this.now() } : null;
  }

  async solPrice(): Promise<PriceQuote | null> {
    return { usdPrice: this.sol, decimals: 9, liquidityUsd: 1_000_000, fetchedAt: this.now() };
  }
}

export async function waitFor(predicate: () => boolean, ms = 1000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
