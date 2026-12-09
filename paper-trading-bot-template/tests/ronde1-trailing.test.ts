import { describe, expect, it } from "vitest";
import { LIMITS } from "@/lib/config";
import { PaperEngine } from "@/lib/engine/paperEngine";
import type { PriceQuote } from "@/lib/domain";
import { FakeMarket, candidate, quote } from "./helpers";

// Ronde 1 (Dec 8 2026): sizing 10%, trailing stop 10% below peak after partial TP.
// Entry: notional 1 USD at price 1.0 (stop 0.85, TP 1.3, partial trigger 1.10).

function clock() {
  let now = 1_000_000;
  return { now: () => now, add: (ms: number) => void (now += ms) };
}

function px(usd: number, at: number): PriceQuote {
  return { usdPrice: usd, decimals: 6, liquidityUsd: 50_000, fetchedAt: at };
}

async function openWithPartial(time: ReturnType<typeof clock>, market: FakeMarket) {
  const engine = new PaperEngine({ market, now: time.now, limits: { startingCashUsd: 50 } });
  await engine.start();
  await engine.tick(); // opens at 1.0
  expect(engine.snapshot().current.positions).toHaveLength(1);
  time.add(15_000);
  market.priceQuote = px(1.15, time.now()); // partial TP fires, peak 1.15
  await engine.tick();
  const p = engine.snapshot().current.positions[0]!;
  expect(p.partialTaken).toBe(true);
  return engine;
}

describe("ronde 1 config", () => {
  it("sizes positions at 10% and trails 10%", () => {
    expect(LIMITS.maxPositionFraction).toBe(0.1);
    expect(LIMITS.trailingStopFraction).toBe(0.1);
  });
});

describe("trailing stop after partial", () => {
  it("exits the remainder when the mark falls 10% below the peak", async () => {
    const time = clock();
    const market = new FakeMarket();
    market.now = time.now;
    market.candidates = [candidate(time.now())];
    market.buyQuote = quote(1, time.now());
    market.sellQuote = quote(0.97, time.now());
    const engine = await openWithPartial(time, market);
    // Peak rises to 1.25, then mark falls to 1.12 (<= 1.25 * 0.9 = 1.125): trailing exit.
    time.add(15_000);
    market.priceQuote = px(1.25, time.now());
    await engine.tick();
    expect(engine.snapshot().current.positions).toHaveLength(1);
    time.add(15_000);
    market.priceQuote = px(1.12, time.now());
    market.sellQuote = quote(1.12, time.now());
    await engine.tick();
    const snap = engine.snapshot().current;
    expect(snap.trades).toHaveLength(1);
    expect(snap.trades[0]!.exitReason).toBe("trailing_stop");
  });

  it("does not trail before the partial is taken", async () => {
    const time = clock();
    const market = new FakeMarket();
    market.now = time.now;
    market.candidates = [candidate(time.now())];
    market.buyQuote = quote(1, time.now());
    market.sellQuote = quote(0.97, time.now());
    const engine = new PaperEngine({ market, now: time.now, limits: { startingCashUsd: 50 } });
    await engine.start();
    await engine.tick(); // opens at 1.0, peak 1.0
    time.add(15_000);
    market.priceQuote = px(0.95, time.now()); // -5% from peak, no partial yet, above stop 0.85
    await engine.tick();
    expect(engine.snapshot().current.positions).toHaveLength(1);
    expect(engine.snapshot().current.trades).toHaveLength(0);
  });
});
