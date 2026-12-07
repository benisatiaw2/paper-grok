import type { Candidate, FlowM15, JupiterQuote } from "@/lib/domain";

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function parseJupiterQuote(body: unknown, fetchedAt: number): JupiterQuote | null {
  const row = record(body);
  if (!row) return null;
  const inAmount = row.inAmount;
  const outAmount = row.outAmount;
  const otherAmountThreshold = row.otherAmountThreshold;
  const impact = num(row.priceImpactPct);
  const swapUsdValue = num(row.swapUsdValue);
  const slippageBps = num(row.slippageBps);
  if (typeof inAmount !== "string" || typeof outAmount !== "string" || typeof otherAmountThreshold !== "string") {
    return null;
  }
  if (!/^\d+$/.test(outAmount) || BigInt(outAmount) <= 0n) return null;
  if (impact == null || impact < 0 || swapUsdValue == null || !(swapUsdValue > 0) || slippageBps == null) {
    return null;
  }
  const plan = Array.isArray(row.routePlan) ? record(row.routePlan[0]) : null;
  const swapInfo = record(plan?.swapInfo);
  const label = swapInfo?.label;
  return {
    inAmount,
    outAmount,
    otherAmountThreshold,
    priceImpactFraction: impact,
    swapUsdValue,
    slippageBps,
    routeLabel: typeof label === "string" && label.length > 0 ? label : "unspecified",
    fetchedAt,
  };
}

export function parseJupiterPrice(body: unknown, mint: string, fetchedAt: number) {
  const row = record(body);
  const token = record(row?.[mint]);
  if (!token) return null;
  const usdPrice = num(token.usdPrice);
  if (usdPrice == null || !(usdPrice > 0)) return null;
  const decimals = token.decimals;
  const liquidityUsd = num(token.liquidity);
  return {
    usdPrice,
    decimals: typeof decimals === "number" && Number.isInteger(decimals) ? decimals : null,
    liquidityUsd,
    fetchedAt,
  };
}

/** Every requested mint the batched price body contains. Mints the API omits are absent. */
export function parseJupiterPrices(body: unknown, mints: string[], fetchedAt: number) {
  const out = new Map<string, NonNullable<ReturnType<typeof parseJupiterPrice>>>();
  for (const mint of mints) {
    const quote = parseJupiterPrice(body, mint, fetchedAt);
    if (quote) out.set(mint, quote);
  }
  return out;
}

type DexPair = {
  pair: Record<string, unknown>;
  liquidity: number | null;
};

export function bestDexPairPerMint(body: unknown): Map<string, Record<string, unknown>> {
  const pairs = Array.isArray(body) ? body : [];
  const best = new Map<string, DexPair>();
  for (const item of pairs) {
    const pair = record(item);
    const base = record(pair?.baseToken);
    const mint = base?.address;
    if (!pair || typeof mint !== "string" || mint.length === 0) continue;
    const liquidity = num(record(pair.liquidity)?.usd);
    const current = best.get(mint);
    if (!current || (liquidity ?? -1) > (current.liquidity ?? -1)) {
      best.set(mint, { pair, liquidity });
    }
  }
  return new Map([...best].map(([mint, row]) => [mint, row.pair]));
}

export function candidateFromDexPair(pair: Record<string, unknown>, fetchedAt: number): Candidate | null {
  const base = record(pair.baseToken);
  const mint = base?.address;
  const symbol = base?.symbol;
  if (typeof mint !== "string" || typeof symbol !== "string" || symbol.length === 0) return null;
  const txns = record(record(pair.txns)?.h1);
  const change = record(pair.priceChange);
  return {
    mint,
    symbol,
    pairAddress: typeof pair.pairAddress === "string" ? pair.pairAddress : null,
    priceUsd: num(pair.priceUsd),
    liquidityUsd: num(record(pair.liquidity)?.usd),
    priceChangeH1: num(change?.h1),
    volumeH1Usd: num(record(pair.volume)?.h1),
    buysH1: num(txns?.buys),
    sellsH1: num(txns?.sells),
    source: "dexscreener",
    fetchedAt,
  };
}

export function mintsFromBoosts(body: unknown): string[] {
  if (!Array.isArray(body)) return [];
  const mints: string[] = [];
  for (const item of body) {
    const row = record(item);
    if (row?.chainId !== "solana") continue;
    if (typeof row.tokenAddress === "string" && row.tokenAddress.length > 0) mints.push(row.tokenAddress);
  }
  return mints;
}

export function candidateFromGeckoPool(pool: unknown, fetchedAt: number): Candidate | null {
  const row = record(pool);
  const attributes = record(row?.attributes);
  const base = record(record(row?.relationships)?.base_token)?.data;
  const baseRow = record(base);
  const id = baseRow?.id;
  if (!attributes || typeof id !== "string" || !id.startsWith("solana_")) return null;
  const mint = id.slice("solana_".length);
  const name = typeof attributes.name === "string" ? attributes.name : "";
  const symbol = name.split("/")[0]?.trim();
  if (!mint || !symbol) return null;
  const change = record(attributes.price_change_percentage);
  const volume = record(attributes.volume_usd);
  const txns = record(record(attributes.transactions)?.h1);
  return {
    mint,
    symbol,
    pairAddress: typeof attributes.address === "string" ? attributes.address : null,
    priceUsd: num(attributes.base_token_price_usd),
    liquidityUsd: num(attributes.reserve_in_usd),
    priceChangeH1: num(change?.h1),
    volumeH1Usd: num(volume?.h1),
    buysH1: num(txns?.buys),
    sellsH1: num(txns?.sells),
    source: "geckoterminal",
    fetchedAt,
  };
}

export function geckoPools(body: unknown): unknown[] {
  const row = record(body);
  return Array.isArray(row?.data) ? row.data : [];
}

/**
 * Candidate universe for one scan. GeckoTerminal trending mints come first,
 * then DexScreener boosted mints, deduplicated, capped at `cap`.
 * Order only decides which mints get evaluated. No entry rule lives here.
 */
export function scanMints(geckoMints: string[], boostMints: string[], cap: number): string[] {
  return [...new Set([...geckoMints, ...boostMints])].slice(0, cap);
}

/**
 * Prefer the DexScreener pair per mint. Keep a GeckoTerminal row only for a mint
 * that is in the scanned set and that DexScreener did not return.
 */
export function mergeScanCandidates(
  dexCandidates: Candidate[],
  geckoCandidates: Candidate[],
  mints: string[],
): Candidate[] {
  const scanned = new Set(mints);
  const seen = new Set(dexCandidates.map((candidate) => candidate.mint));
  const out: Candidate[] = [...dexCandidates];
  for (const candidate of geckoCandidates) {
    if (seen.has(candidate.mint) || !scanned.has(candidate.mint)) continue;
    seen.add(candidate.mint);
    out.push(candidate);
  }
  return out;
}

export function scanNote(input: {
  evaluated: number;
  dexscreener: number;
  geckoOnly: number;
  boosted: number;
  trending: number;
  cap: number;
}): string {
  return `scan evaluated ${input.evaluated} (dexscreener ${input.dexscreener}, geckoterminal-only ${input.geckoOnly}) from ${input.trending} trending + ${input.boosted} boosted, cap ${input.cap}`;
}

/**
 * Record which list(s) put each candidate in the scan. Logging only: no rule reads it.
 */
export function tagOrigins(
  candidates: Candidate[],
  trendingMints: string[],
  boostedMints: string[],
): Candidate[] {
  const trending = new Set(trendingMints);
  const boosted = new Set(boostedMints);
  return candidates.map((candidate) => {
    const inTrending = trending.has(candidate.mint);
    const inBoosted = boosted.has(candidate.mint);
    if (!inTrending && !inBoosted) return candidate;
    return { ...candidate, origin: inTrending && inBoosted ? "both" : inTrending ? "trending" : "boosted" };
  });
}

/**
 * m15 buys and sells from a GeckoTerminal pool body (`data` is one pool) or a token-pools
 * body (`data` is a list; the pool with the most reserve is used). Null when m15 is missing.
 */
export function parseGeckoFlowM15(body: unknown, fetchedAt: number): FlowM15 | null {
  const root = record(body);
  const data = root?.data;
  let attributes: Record<string, unknown> | null = null;
  if (Array.isArray(data)) {
    let bestReserve = -1;
    for (const item of data) {
      const attrs = record(record(item)?.attributes);
      const reserve = num(attrs?.reserve_in_usd) ?? 0;
      if (attrs && reserve > bestReserve) {
        bestReserve = reserve;
        attributes = attrs;
      }
    }
  } else {
    attributes = record(record(data)?.attributes);
  }
  const m15 = record(record(attributes?.transactions)?.m15);
  const buys = num(m15?.buys);
  const sells = num(m15?.sells);
  if (buys == null || sells == null || buys < 0 || sells < 0) return null;
  return { buys, sells, fetchedAt };
}
