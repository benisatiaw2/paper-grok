import type { Candle } from "@/lib/backtest/replay";
import { getJson } from "@/lib/analysis/http";

const GECKO = "https://api.geckoterminal.com/api/v2";

export async function fetchCandleReplayInputs(): Promise<
  | { ok: true; token: Candle[]; sol: Candle[]; tokenPool: string; solPool: string }
  | { ok: false; message: string }
> {
  const tokenPool = await pickPool("bonk", (name) => /bonk/i.test(name) && /sol/i.test(name));
  const solPool = await pickPool("SOL USDC", (name) => /sol/i.test(name) && /usd/i.test(name));
  if (!tokenPool || !solPool) {
    return { ok: false, message: "no data: geckoterminal pool search failed" };
  }
  const [token, sol] = await Promise.all([
    fetchOhlcv(tokenPool.address),
    fetchOhlcv(solPool.address),
  ]);
  if (!token || !sol) return { ok: false, message: "no data: geckoterminal ohlcv unavailable" };
  return { ok: true, token, sol, tokenPool: tokenPool.address, solPool: solPool.address };
}

async function pickPool(
  query: string,
  accept: (name: string) => boolean,
): Promise<{ address: string; liquidity: number } | null> {
  const body = await getJson(
    `${GECKO}/search/pools?query=${encodeURIComponent(query)}&network=solana`,
    undefined,
    12_000,
  );
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return null;
  let best: { address: string; liquidity: number } | null = null;
  for (const item of data) {
    const attributes = (item as { attributes?: { name?: unknown; address?: unknown; reserve_in_usd?: unknown } })
      .attributes;
    const name = typeof attributes?.name === "string" ? attributes.name : "";
    const address = typeof attributes?.address === "string" ? attributes.address : "";
    const liquidity = Number(attributes?.reserve_in_usd);
    if (!accept(name) || !address || !Number.isFinite(liquidity)) continue;
    if (!best || liquidity > best.liquidity) best = { address, liquidity };
  }
  return best;
}

async function fetchOhlcv(pool: string): Promise<Candle[] | null> {
  const body = await getJson(
    `${GECKO}/networks/solana/pools/${pool}/ohlcv/hour?aggregate=1&limit=1000`,
    undefined,
    15_000,
  );
  const list = (
    body as { data?: { attributes?: { ohlcv_list?: unknown } } } | null
  )?.data?.attributes?.ohlcv_list;
  if (!Array.isArray(list)) return null;
  const candles: Candle[] = [];
  for (const row of list) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const [t, open, high, low, close, volumeUsd] = row.map((value) => Number(value));
    if (![t, open, high, low, close, volumeUsd].every(Number.isFinite)) continue;
    if (open <= 0 || close <= 0 || high < low) continue;
    candles.push({ t, open, high, low, close, volumeUsd });
  }
  return candles.length > 0 ? candles : null;
}
