import {
  DEXSCREENER_BOOSTS_URL,
  DEXSCREENER_TOKENS_URL,
  ENTRY_RETRY_MAX,
  ENTRY_RETRY_SPACING_MS,
  GECKO_SOLANA_URL,
  GECKO_TRENDING_URL,
  JUPITER_PRICE_URL,
  JUPITER_QUOTE_URL,
  LIMITS,
  MAX_SCAN_MINTS,
  PRICE_LOOKUP_BUDGET_MS,
  PRICE_RETRY_DELAYS_MS,
  PRICE_RETRY_JITTER,
  RUGCHECK_URL,
  SHADOW5S,
  SOL_MINT,
  SOLANA_RPCS,
} from "@/lib/config";
import { JupiterBudget } from "@/lib/analysis/jupiterBudget";
import type {
  Candidate,
  FlowM15,
  JupiterQuote,
  PriceAttempt,
  PriceBatch,
  PriceQuote,
  SafetyCheck,
} from "@/lib/domain";
import { checksFromMintAccount, checksFromRugcheck, liquidityCheck } from "@/lib/analysis/safety";
import {
  bestDexPairPerMint,
  candidateFromDexPair,
  candidateFromGeckoPool,
  geckoPools,
  mergeScanCandidates,
  mintsFromBoosts,
  parseGeckoFlowM15,
  parseJupiterPrices,
  parseJupiterQuote,
  scanMints,
  scanNote,
  tagOrigins,
} from "@/lib/analysis/parse";
import { fetchJson, getJson, postJson } from "@/lib/analysis/http";
import type { MarketData } from "@/lib/analysis/market";

/** Jupiter lite price v3 accepts at most 50 ids per call. */
const MAX_PRICE_IDS = 50;

/** 5xx only. A 429 is never retried (owner rule, Dec 7 2026). */
function retryable(status: number | null): boolean {
  return status != null && status >= 500;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/** Shortest time worth spending on one more attempt: below this the budget is considered used up. */
const MIN_ATTEMPT_MS = 1_500;

export type LiveMarketOptions = {
  /** Waits before retry 1, retry 2, ...; default 1.5 s then 3 s. Use [] for no retry. */
  retryDelaysMs?: readonly number[];
  /** Each wait is multiplied by 1 +/- jitter (default 0.25). Waits of 0 are never jittered. */
  jitter?: number;
  /** The whole price lookup (all attempts and waits) stays inside this budget. Default 10 s. */
  budgetMs?: number;
  /** Entry-quote connection-failure retry spacing. Default 5 s, max 2 retries. */
  entryRetrySpacingMs?: number;
  entryRetryMax?: number;
  /** Shared Jupiter token budget (real path priority, shadow reserve). */
  budget?: JupiterBudget;
  /** Test hooks. */
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  clock?: () => number;
};

export class LiveMarket implements MarketData {
  private readonly retryDelaysMs: readonly number[];
  private readonly jitter: number;
  private readonly budgetMs: number;
  private readonly entryRetrySpacingMs: number;
  private readonly entryRetryMax: number;
  private readonly budget: JupiterBudget;
  private readonly random: () => number;
  private readonly wait: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly clock: () => number;

  constructor(options: LiveMarketOptions = {}) {
    this.retryDelaysMs = options.retryDelaysMs ?? PRICE_RETRY_DELAYS_MS;
    this.jitter = options.jitter ?? PRICE_RETRY_JITTER;
    this.budgetMs = options.budgetMs ?? PRICE_LOOKUP_BUDGET_MS;
    this.entryRetrySpacingMs = options.entryRetrySpacingMs ?? ENTRY_RETRY_SPACING_MS;
    this.entryRetryMax = options.entryRetryMax ?? ENTRY_RETRY_MAX;
    this.clock = options.clock ?? Date.now;
    this.budget =
      options.budget ??
      new JupiterBudget({
        maxPerMinute: SHADOW5S.budgetPerMinute,
        reserve: SHADOW5S.reserveTokens,
        pauseAfter429Ms: SHADOW5S.pauseAfter429Ms,
        clock: this.clock,
      });
    this.random = options.random ?? Math.random;
    this.wait = options.sleep ?? sleep;
  }

  private jittered(baseMs: number): number {
    if (!(baseMs > 0) || !(this.jitter > 0)) return Math.max(0, baseMs);
    return Math.round(baseMs * (1 + (this.random() * 2 - 1) * this.jitter));
  }

  async scan(signal?: AbortSignal): Promise<{ ok: boolean; candidates: Candidate[]; note: string }> {
    const now = Date.now();
    const [boosts, trending] = await Promise.all([
      getJson(DEXSCREENER_BOOSTS_URL, signal),
      getJson(GECKO_TRENDING_URL, signal),
    ]);
    const gecko = geckoPools(trending)
      .map((pool) => candidateFromGeckoPool(pool, now))
      .filter((candidate): candidate is Candidate => candidate != null);
    const boostMints = mintsFromBoosts(boosts);
    const mints = scanMints(
      gecko.map((candidate) => candidate.mint),
      boostMints,
      MAX_SCAN_MINTS,
    );
    let dexCandidates: Candidate[] = [];
    if (mints.length > 0) {
      const body = await getJson(`${DEXSCREENER_TOKENS_URL}/${mints.join(",")}`, signal);
      const pairs = bestDexPairPerMint(body);
      dexCandidates = [...pairs.values()]
        .map((pair) => candidateFromDexPair(pair, now))
        .filter((candidate): candidate is Candidate => candidate != null);
    }
    const candidates = tagOrigins(
      mergeScanCandidates(dexCandidates, gecko, mints),
      gecko.map((candidate) => candidate.mint),
      boostMints,
    );
    const ok = boosts != null || trending != null;
    const note = ok
      ? scanNote({
          evaluated: candidates.length,
          dexscreener: dexCandidates.length,
          geckoOnly: candidates.length - dexCandidates.length,
          boosted: boostMints.length,
          trending: gecko.length,
          cap: MAX_SCAN_MINTS,
        })
      : "no data: market scan failed";
    return { ok, candidates, note };
  }

  async safety(candidate: Candidate, signal?: AbortSignal): Promise<SafetyCheck[]> {
    const [rpc, summary, full] = await Promise.all([
      this.mintAccount(candidate.mint, signal),
      getJson(`${RUGCHECK_URL}/${candidate.mint}/report/summary`, signal, 10_000),
      getJson(`${RUGCHECK_URL}/${candidate.mint}/report`, signal, 12_000),
    ]);
    return [
      ...checksFromMintAccount(rpc.ok, rpc.value),
      liquidityCheck(candidate.liquidityUsd, LIMITS),
      ...checksFromRugcheck({ summary, full }, LIMITS),
    ];
  }

  async quoteBuy(mint: string, lamports: string, signal?: AbortSignal): Promise<JupiterQuote | null> {
    // Buys only happen on the entry path: connection failures retry at 5 s spacing, max 2.
    return this.quote(SOL_MINT, mint, lamports, signal, true);
  }

  async quoteSell(
    mint: string,
    tokenRaw: string,
    signal?: AbortSignal,
    opts?: { entrySpacing?: boolean },
  ): Promise<JupiterQuote | null> {
    return this.quote(mint, SOL_MINT, tokenRaw, signal, opts?.entrySpacing === true);
  }

  /**
   * One call per 50 ids: `price/v3?ids=SOL,mint1,mint2`. A 5xx is retried after a jittered,
   * growing wait (default about 1.5 s, then 3 s), as long as the whole lookup stays inside the budget
   * (default 10 s, so a 15 s tick keeps its interval and marks stay fresh). A 429 is never retried.
   * Every attempt, with its HTTP status and whether it succeeded, is returned in `attempts`.
   */
  async prices(mints: string[], signal?: AbortSignal): Promise<PriceBatch> {
    const ids = [...new Set(mints)].filter((id) => id.length > 0);
    const prices = new Map<string, PriceQuote>();
    const attempts: PriceAttempt[] = [];
    const batch: PriceBatch = { prices, ok: true, status: null, retried: false, error: null, attempts };
    const started = this.clock();
    for (let i = 0; i < ids.length; i += MAX_PRICE_IDS) {
      const chunk = ids.slice(i, i + MAX_PRICE_IDS);
      const url = `${JUPITER_PRICE_URL}?ids=${chunk.map((id) => encodeURIComponent(id)).join(",")}`;
      let delayMs = 0;
      let result = await this.priceAttempt(url, attempts, delayMs, started, signal);
      for (let retry = 1; !result.ok && retryable(result.status) && !signal?.aborted; retry += 1) {
        const base = this.retryDelaysMs[retry - 1];
        if (base == null) break;
        delayMs = this.jittered(base);
        if (this.clock() - started + delayMs + MIN_ATTEMPT_MS > this.budgetMs) {
          console.warn(
            `jupiter price api http ${result.status} for ${chunk.length} id(s), retry ${retry} skipped: ${this.budgetMs} ms budget would be exceeded`,
          );
          break;
        }
        console.warn(
          `jupiter price api http ${result.status} for ${chunk.length} id(s), retry ${retry}/${this.retryDelaysMs.length} in ${delayMs} ms`,
        );
        await this.wait(delayMs, signal);
        if (signal?.aborted) break;
        result = await this.priceAttempt(url, attempts, delayMs, started, signal);
        console.warn(
          result.ok
            ? `jupiter price api retry ${retry} succeeded`
            : `jupiter price api retry ${retry} failed: ${result.status ?? result.error}`,
        );
      }
      batch.status = result.status;
      if (!result.ok) {
        console.warn(
          `jupiter price api failed: ${result.status ?? result.error} for ${chunk.length} id(s) after ${attempts.length} attempt(s)`,
        );
        batch.ok = false;
        batch.error = result.error;
        continue;
      }
      const fetchedAt = Date.now();
      for (const [mint, quote] of parseJupiterPrices(result.body, chunk, fetchedAt)) prices.set(mint, quote);
    }
    batch.retried = attempts.length > 1;
    return batch;
  }

  private async priceAttempt(
    url: string,
    attempts: PriceAttempt[],
    delayMs: number,
    started: number,
    signal?: AbortSignal,
  ) {
    const t0 = this.clock();
    // The HTTP timeout never reaches past the budget (but is never below one attempt's worth).
    const timeout = Math.max(MIN_ATTEMPT_MS, Math.min(8_000, this.budgetMs - (t0 - started)));
    this.budget.acquireReal();
    const result = await fetchJson(url, signal, timeout);
    if (result.status === 429) this.budget.record429();
    attempts.push({ attempt: attempts.length + 1, status: result.status, ok: result.ok, delayMs, ms: this.clock() - t0 });
    return result;
  }

  /**
   * Shadow-only batched price lookup: one attempt, never retried, spends only
   * budget headroom above the real-path reserve. Returns `skipped` when the
   * budget or a 429 pause blocks the call.
   */
  async shadowPrices(
    mints: string[],
    signal?: AbortSignal,
  ): Promise<{ prices: Map<string, PriceQuote>; status: number | null; skipped: "paused" | "budget" | null }> {
    const ids = [...new Set(mints)].filter((id) => id.length > 0).slice(0, MAX_PRICE_IDS);
    const prices = new Map<string, PriceQuote>();
    if (ids.length === 0) return { prices, status: null, skipped: null };
    if (!this.budget.tryAcquireShadow()) {
      return { prices, status: null, skipped: this.budget.shadowPaused() ? "paused" : "budget" };
    }
    const url = `${JUPITER_PRICE_URL}?ids=${ids.map((id) => encodeURIComponent(id)).join(",")}`;
    const result = await fetchJson(url, signal, 4_000);
    if (result.status === 429) this.budget.record429();
    if (!result.ok) return { prices, status: result.status, skipped: null };
    const fetchedAt = Date.now();
    for (const [mint, quote] of parseJupiterPrices(result.body, ids, fetchedAt)) prices.set(mint, quote);
    return { prices, status: result.status, skipped: null };
  }

  async price(mint: string, signal?: AbortSignal): Promise<PriceQuote | null> {
    return (await this.prices([mint], signal)).prices.get(mint) ?? null;
  }

  async solPrice(signal?: AbortSignal): Promise<PriceQuote | null> {
    return this.price(SOL_MINT, signal);
  }

  async flowM15(mint: string, pairAddress: string | null, signal?: AbortSignal): Promise<FlowM15 | null> {
    if (pairAddress) {
      const pool = await getJson(`${GECKO_SOLANA_URL}/pools/${encodeURIComponent(pairAddress)}`, signal, 10_000);
      const flow = parseGeckoFlowM15(pool, Date.now());
      if (flow) return flow;
    }
    const pools = await getJson(`${GECKO_SOLANA_URL}/tokens/${encodeURIComponent(mint)}/pools?page=1`, signal, 10_000);
    return parseGeckoFlowM15(pools, Date.now());
  }

  private async quote(
    inputMint: string,
    outputMint: string,
    amount: string,
    signal?: AbortSignal,
    entrySpacing = false,
  ): Promise<JupiterQuote | null> {
    const url = new URL(JUPITER_QUOTE_URL);
    url.searchParams.set("inputMint", inputMint);
    url.searchParams.set("outputMint", outputMint);
    url.searchParams.set("amount", amount);
    url.searchParams.set("slippageBps", String(LIMITS.maxSlippageBps));
    for (let attempt = 0; ; attempt += 1) {
      this.budget.acquireReal();
      const result = await fetchJson(url.toString(), signal);
      if (result.status === 429) this.budget.record429();
      if (result.ok) return parseJupiterQuote(result.body, Date.now());
      // Entry spacing (owner rule): connection failures only (no HTTP response),
      // 5 s apart, at most ENTRY_RETRY_MAX retries, then fail closed. 429/5xx never retry here.
      const connectionFailure = result.status == null && !signal?.aborted;
      if (!entrySpacing || !connectionFailure || attempt >= this.entryRetryMax) {
        console.warn(`jupiter quote api failed: ${result.status ?? result.error}`);
        return null;
      }
      console.warn(
        `jupiter quote connection failure, entry retry ${attempt + 1}/${this.entryRetryMax} in ${this.entryRetrySpacingMs} ms`,
      );
      await this.wait(this.entryRetrySpacingMs, signal);
      if (signal?.aborted) return null;
    }
  }

  private async mintAccount(
    mint: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; value: { owner: string; dataBase64: string } | null }> {
    for (const rpc of SOLANA_RPCS) {
      const body = await postJson(
        rpc,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "getAccountInfo",
          params: [mint, { encoding: "base64" }],
        },
        signal,
      );
      const value = readAccount(body);
      if (value.attempted) return { ok: true, value: value.account };
    }
    return { ok: false, value: null };
  }
}

function readAccount(body: unknown): {
  attempted: boolean;
  account: { owner: string; dataBase64: string } | null;
} {
  if (!body || typeof body !== "object") return { attempted: false, account: null };
  const result = (body as { result?: unknown; error?: unknown }).result;
  if ((body as { error?: unknown }).error) return { attempted: false, account: null };
  if (!result || typeof result !== "object") return { attempted: false, account: null };
  const value = (result as { value?: unknown }).value;
  if (value == null) return { attempted: true, account: null };
  if (!value || typeof value !== "object") return { attempted: false, account: null };
  const owner = (value as { owner?: unknown }).owner;
  const data = (value as { data?: unknown }).data;
  const encoded = Array.isArray(data) ? data[0] : null;
  if (typeof owner !== "string" || typeof encoded !== "string") return { attempted: false, account: null };
  return { attempted: true, account: { owner, dataBase64: encoded } };
}
