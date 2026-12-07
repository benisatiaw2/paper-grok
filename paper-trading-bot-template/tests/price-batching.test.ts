import { afterEach, describe, expect, it, vi } from "vitest";
import { SOL_MINT } from "@/lib/config";
import { LiveMarket } from "@/lib/analysis/liveMarket";
import { PaperEngine } from "@/lib/engine/paperEngine";
import { FakeMarket, candidate, quote } from "./helpers";

const A = "AAAA1111111111111111111111111111111111111111";
const B = "BBBB2222222222222222222222222222222222222222";

function priceRow(usd: number) {
  return { usdPrice: usd, decimals: 6, liquidity: 1000, blockId: 1 };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("batched Jupiter price lookup (LiveMarket.prices)", () => {
  it("asks for SOL and every mint in ONE call and reads each price", async () => {
    const fetchMock = vi.fn(async () => json({ [SOL_MINT]: priceRow(60), [A]: priceRow(0.5), [B]: priceRow(2) }));
    vi.stubGlobal("fetch", fetchMock);
    const batch = await new LiveMarket({ retryDelaysMs: [0] }).prices([SOL_MINT, A, B]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = String((fetchMock.mock.calls[0] as unknown[])[0]);
    expect(url).toBe(`https://lite-api.jup.ag/price/v3?ids=${SOL_MINT},${A},${B}`);
    expect(batch.ok).toBe(true);
    expect(batch.status).toBe(200);
    expect(batch.retried).toBe(false);
    expect(batch.prices.get(A)?.usdPrice).toBe(0.5);
    expect(batch.prices.get(SOL_MINT)?.usdPrice).toBe(60);
    expect(batch.prices.get(B)?.decimals).toBe(6);
  });

  it("de-duplicates ids and leaves out a mint the API did not return", async () => {
    const fetchMock = vi.fn(async () => json({ [A]: priceRow(0.5) }));
    vi.stubGlobal("fetch", fetchMock);
    const batch = await new LiveMarket({ retryDelaysMs: [0] }).prices([A, A, B]);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe(`https://lite-api.jup.ag/price/v3?ids=${A},${B}`);
    expect(batch.prices.has(A)).toBe(true);
    expect(batch.prices.has(B)).toBe(false);
    expect(batch.ok).toBe(true);
  });

  it("retries once after a 429 and reports that it did", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ code: 429 }, 429))
      .mockResolvedValueOnce(json({ [A]: priceRow(0.5) }));
    vi.stubGlobal("fetch", fetchMock);
    const batch = await new LiveMarket({ retryDelaysMs: [0] }).prices([A]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(batch.ok).toBe(true);
    expect(batch.retried).toBe(true);
    expect(batch.prices.get(A)?.usdPrice).toBe(0.5);
    expect(warn.mock.calls.some((call) => String(call[0]).includes("429"))).toBe(true);
  });

  it("gives up after one retry and never swallows the status", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn(async () => json({ code: 429 }, 429));
    vi.stubGlobal("fetch", fetchMock);
    const batch = await new LiveMarket({ retryDelaysMs: [0] }).prices([SOL_MINT, A]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(batch).toMatchObject({ ok: false, status: 429, retried: true });
    expect(batch.prices.size).toBe(0);
    expect(warn.mock.calls.some((call) => String(call[0]).includes("failed: 429"))).toBe(true);
  });

  it("retries a 5xx once, but not a 404", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fiveHundred = vi.fn(async () => json({}, 503));
    vi.stubGlobal("fetch", fiveHundred);
    const down = await new LiveMarket({ retryDelaysMs: [0] }).prices([A]);
    expect(fiveHundred).toHaveBeenCalledTimes(2);
    expect(down).toMatchObject({ ok: false, status: 503, retried: true });
    const notFound = vi.fn(async () => json({}, 404));
    vi.stubGlobal("fetch", notFound);
    const gone = await new LiveMarket({ retryDelaysMs: [0] }).prices([A]);
    expect(notFound).toHaveBeenCalledTimes(1);
    expect(gone).toMatchObject({ ok: false, status: 404, retried: false });
  });

  it("reports a network failure with no status and does not retry it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn(async () => {
      throw new Error("socket hang up");
    });
    vi.stubGlobal("fetch", fetchMock);
    const batch = await new LiveMarket({ retryDelaysMs: [0] }).prices([A]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(batch).toMatchObject({ ok: false, status: null, retried: false });
    expect(batch.error).toContain("socket hang up");
  });

  it("splits more than 50 ids across calls", async () => {
    const fetchMock = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", fetchMock);
    const ids = Array.from({ length: 51 }, (_, i) => `Mint${String(i).padStart(40, "0")}`);
    await new LiveMarket({ retryDelaysMs: [0] }).prices(ids);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

function clock() {
  let now = 1_000_000;
  return { now: () => now, add: (ms: number) => void (now += ms) };
}

function readyMarket(time: () => number) {
  const market = new FakeMarket();
  market.now = time;
  market.candidates = [candidate(time())];
  market.buyQuote = quote(1, time());
  market.sellQuote = quote(0.97, time());
  return market;
}

async function openOne(time: ReturnType<typeof clock>, market: FakeMarket) {
  const engine = new PaperEngine({ market, now: time.now });
  await engine.start();
  await engine.tick();
  expect(engine.snapshot().current.positions).toHaveLength(1);
  return engine;
}

const messages = (engine: PaperEngine) => engine.snapshot().activity.map((row) => row.message);
const count = (engine: PaperEngine, text: string) => messages(engine).filter((m) => m.includes(text)).length;

describe("engine price batching", () => {
  it("makes one batched price call per tick with SOL and every open position", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = await openOne(time, market);
    // First tick: SOL batch, then one lookup for the entry candidate.
    expect(market.priceCalls[0]).toEqual([SOL_MINT]);
    expect(market.priceCalls.length).toBeLessThanOrEqual(2);
    const before = market.priceCalls.length;
    time.add(15_000);
    await engine.tick();
    expect(market.priceCalls.length - before).toBe(1);
    expect(market.priceCalls.at(-1)).toEqual([SOL_MINT, "Mint111"]);
  });
});

describe("price API outage and log limiting", () => {
  it("logs the HTTP status once, then limits repeats, then logs recovery", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = await openOne(time, market);
    market.priceStatus = 429;
    for (let i = 0; i < 3; i += 1) {
      time.add(15_000);
      await engine.tick();
    }
    expect(count(engine, "no data: jupiter price api http 429")).toBe(1);
    expect(count(engine, "no data: SOL price missing")).toBe(1);
    expect(count(engine, "no data: mark missing for DOG")).toBe(1);
    time.add(60_000);
    await engine.tick();
    expect(count(engine, "no data: jupiter price api http 429")).toBe(2);
    expect(messages(engine).some((m) => m.includes("more in the last minute"))).toBe(true);
    market.priceStatus = 200;
    time.add(15_000);
    await engine.tick();
    expect(count(engine, "recovered: SOL price available again")).toBe(1);
    expect(count(engine, "recovered: jupiter price api answering again")).toBe(1);
    expect(count(engine, "recovered: mark available again for DOG")).toBe(1);
  });

  it("a stale token mark never triggers an exit", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = await openOne(time, market);
    // Mark falls below the stop, but the sell quote is unavailable, so the position stays open.
    time.add(15_000);
    market.priceQuote = { usdPrice: 0.8, decimals: 6, liquidityUsd: 50_000, fetchedAt: time.now() };
    market.sellValues = [];
    await engine.tick();
    expect(engine.snapshot().current.positions).toHaveLength(1);
    expect(engine.snapshot().current.marks.Mint111?.usd).toBe(0.8);
    // The price API goes down. That 0.8 mark is now older than 20 s and must not fire a stop.
    time.add(60_000);
    market.priceStatus = 429;
    market.sellValues = null;
    const sellsBefore = market.sellCalls;
    await engine.tick();
    expect(market.sellCalls).toBe(sellsBefore);
    expect(engine.snapshot().current.positions).toHaveLength(1);
    expect(engine.snapshot().current.trades).toHaveLength(0);
    expect(count(engine, "no data: mark missing for DOG")).toBeGreaterThanOrEqual(1);
  });
});

describe("triggered exit with the SOL price missing", () => {
  async function triggered(solAgeMs: number) {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = await openOne(time, market);
    time.add(solAgeMs);
    market.solMissing = true;
    market.priceQuote = { usdPrice: 0.8, decimals: 6, liquidityUsd: 50_000, fetchedAt: time.now() };
    market.sellQuote = quote(0.7, time.now());
    await engine.tick();
    return { time, market, engine };
  }

  it("closes a triggered stop-loss using the last-known SOL price (about a minute old)", async () => {
    const { engine } = await triggered(60_000);
    const state = engine.snapshot().current;
    expect(state.positions).toHaveLength(0);
    expect(state.trades[0]?.exitReason).toBe("stop_loss");
    expect(state.trades[0]?.exitFeeUsd).toBeGreaterThan(0);
    expect(messages(engine).some((m) => m.includes("valued with last-known SOL price"))).toBe(true);
  });

  it("keeps failing closed when the last-known SOL price is older than 5 minutes", async () => {
    const { engine, time, market } = await triggered(6 * 60_000);
    expect(engine.snapshot().current.positions).toHaveLength(1);
    expect(engine.snapshot().current.trades).toHaveLength(0);
    expect(messages(engine).some((m) => m.includes("older than 300s"))).toBe(true);
    // SOL comes back: the very next tick closes it on the normal path.
    market.solMissing = false;
    time.add(15_000);
    market.priceQuote = { usdPrice: 0.8, decimals: 6, liquidityUsd: 50_000, fetchedAt: time.now() };
    market.sellQuote = quote(0.7, time.now());
    await engine.tick();
    expect(engine.snapshot().current.trades[0]?.exitReason).toBe("stop_loss");
  });

  it("does not use the stale SOL price for anything but a triggered exit (kill switch still fails closed)", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = await openOne(time, market);
    time.add(60_000);
    market.solMissing = true;
    await engine.kill();
    expect(engine.snapshot().current.positions).toHaveLength(1);
    expect(engine.snapshot().current.trades).toHaveLength(0);
  });

  it("never invents an exit when the token mark itself is fresh but above the stop", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = await openOne(time, market);
    time.add(60_000);
    market.solMissing = true;
    market.priceQuote = { usdPrice: 0.95, decimals: 6, liquidityUsd: 50_000, fetchedAt: time.now() };
    await engine.tick();
    expect(engine.snapshot().current.positions).toHaveLength(1);
    expect(engine.snapshot().current.trades).toHaveLength(0);
  });
});
