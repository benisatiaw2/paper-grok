import { describe, expect, it } from "vitest";
import { parseGeckoFlowM15, tagOrigins } from "@/lib/analysis/parse";
import { PaperEngine } from "@/lib/engine/paperEngine";
import { present, toTradeReport } from "@/lib/engine/present";
import {
  lastStopOuts,
  reentryAllowedMessage,
  reentryFlowCheck,
} from "@/lib/engine/reentry";
import { initialState, type ClosedTrade, type Persisted } from "@/lib/engine/state";
import { buildPosition } from "@/lib/execution/paper";
import { FakeMarket, candidate, quote } from "./helpers";

const HOUR = 60 * 60 * 1000;

function clock() {
  let now = 1_000_000;
  return {
    now: () => now,
    add: (ms: number) => {
      now += ms;
    },
    set: (value: number) => {
      now = value;
    },
  };
}

function readyMarket(time: () => number) {
  const market = new FakeMarket();
  market.now = time;
  market.candidates = [candidate(time())];
  market.buyQuote = quote(1, time());
  market.sellQuote = quote(0.97, time());
  return market;
}

function setPrice(market: FakeMarket, usd: number, at: number) {
  market.priceQuote = { usdPrice: usd, decimals: 6, liquidityUsd: 50_000, fetchedAt: at };
}

/** One entry at price 1.0 on Mint111, then a stop-loss. Equity is lower afterwards. */
async function stopOutOnce(time: ReturnType<typeof clock>, market: FakeMarket) {
  const engine = new PaperEngine({ market, now: time.now, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
  await engine.start();
  await engine.tick();
  expect(engine.snapshot().current.positions).toHaveLength(1);
  expect(engine.snapshot().current.positions[0]?.entryPriceUsd).toBeCloseTo(1, 6);
  setPrice(market, 0.8, time.now());
  market.sellQuote = quote(0.7, time.now());
  // m15 sellers dominate right after the stop, so the same tick does not buy the mint back.
  market.flow = { buys: 1, sells: 5 };
  await engine.tick();
  expect(engine.snapshot().current.trades[0]?.exitReason).toBe("stop_loss");
  expect(engine.snapshot().current.positions).toHaveLength(0);
  return engine;
}

/** After the loss the position cap is lower, so quote a smaller buy. */
function readyForReentry(market: FakeMarket, time: ReturnType<typeof clock>, priceUsd: number) {
  market.candidates = [candidate(time.now())];
  setPrice(market, priceUsd, time.now());
  market.buyQuote = quote(0.9, time.now());
  market.sellQuote = quote(0.87, time.now());
}

const messages = (engine: PaperEngine) => engine.snapshot().activity.map((row) => row.message);

function closedTrade(
  mint: string,
  symbol: string,
  reason: ClosedTrade["exitReason"],
  closedAt: number,
  entryNotionalUsd = 1,
): ClosedTrade {
  const position = buildPosition({
    id: `pos_${mint}_${closedAt}`,
    mint,
    symbol,
    tokenRaw: "1000000",
    decimals: 6,
    entryNotionalUsd,
    entryFeeUsd: 0.003,
    stopLossFraction: 0.15,
    takeProfitFraction: 0.3,
    openedAt: closedAt - 60_000,
    priceImpactFraction: 0.001,
    routeLabel: "test",
    source: "dexscreener",
  });
  return {
    ...position,
    exitPriceUsd: 0.8,
    exitNotionalUsd: 0.8,
    exitFeeUsd: 0.003,
    exitPriceImpactFraction: 0.001,
    realizedPnlUsd: -0.2,
    exitReason: reason,
    closedAt,
  };
}

function activeStateWith(trades: ClosedTrade[], now: number): Persisted {
  const state = initialState();
  state.current = {
    ...state.current,
    status: "active",
    id: "ses_seed",
    approved: true,
    startedAt: now - 10 * 60_000,
    endsAt: now + 11 * HOUR,
    startingCashUsd: 5,
    cashUsd: 4.5,
    equityCurve: [5],
    trades,
  };
  return state;
}

describe("last stop-out per mint (derived from saved trades)", () => {
  it("returns the entry price of the most recent trade when it closed by stop-loss", () => {
    const now = 10 * HOUR;
    const state = activeStateWith(
      [closedTrade("A", "A", "stop_loss", now - 3 * HOUR, 2), closedTrade("A", "A", "stop_loss", now - HOUR, 3)],
      now,
    );
    const map = lastStopOuts(state);
    expect(map.get("A")?.entryPriceUsd).toBeCloseTo(3, 6);
    expect(map.get("A")?.closedAt).toBe(now - HOUR);
  });

  it("is lifted when a later trade on the same mint closed any other way", () => {
    const now = 10 * HOUR;
    const state = activeStateWith(
      [closedTrade("A", "A", "stop_loss", now - 3 * HOUR), closedTrade("A", "A", "take_profit", now - HOUR)],
      now,
    );
    expect(lastStopOuts(state).size).toBe(0);
  });

  it("ignores take-profit and time exits and keeps mints apart", () => {
    const now = 10 * HOUR;
    const state = activeStateWith(
      [
        closedTrade("A", "A", "take_profit", now - 60_000),
        closedTrade("B", "B", "session_time", now - 60_000),
        closedTrade("C", "C", "stop_loss", now - 60_000),
      ],
      now,
    );
    expect([...lastStopOuts(state).keys()]).toEqual(["C"]);
  });

  it("counts stop-outs in the current session and in saved session reports", () => {
    const now = 10 * HOUR;
    const state = activeStateWith([closedTrade("Mint111", "DOG", "stop_loss", now - 30 * 60_000)], now);
    state.history.push({
      id: "ses_old",
      startedAt: now - 30 * HOUR,
      stoppedAt: now - 25 * HOUR,
      stopReason: "session_time",
      startingCashUsd: 5,
      finalCashUsd: 4.8,
      pnlUsd: -0.2,
      tradeCount: 1,
      wins: 0,
      winRate: 0,
      evUsd: -0.2,
      maxDrawdown: 0.04,
      sessionConfidence: 0,
      lifetimeConfidence: 0,
      readiness: 70,
      trades: [toTradeReport(closedTrade("Old333", "OLD", "stop_loss", now - 26 * HOUR, 0.5))],
    });
    const map = lastStopOuts(state);
    expect([...map.keys()].sort()).toEqual(["Mint111", "Old333"]);
    expect(map.get("Old333")?.entryPriceUsd).toBeCloseTo(0.5, 6);
  });
});

describe("re-entry checks fail closed", () => {
  const now = 1_000_000;
  it("has no price condition: the decision is the same whatever the price is, even with none", () => {
    const flow = { buys: 11, sells: 10, fetchedAt: now };
    for (const priceUsd of [0.1, 1, 50, null]) {
      expect(reentryFlowCheck({ symbol: "DOG", priceUsd, flow, now, maxAgeMs: 20_000 }).ok).toBe(true);
    }
    const bad = { buys: 10, sells: 10, fetchedAt: now };
    for (const priceUsd of [0.1, 50, null]) {
      expect(reentryFlowCheck({ symbol: "DOG", priceUsd, flow: bad, now, maxAgeMs: 20_000 })).toMatchObject({ ok: false, code: "flow" });
    }
  });

  it("m15 buys must exceed sells; equal, zero and missing data block", () => {
    const base = { symbol: "DOG", priceUsd: 1.2, now, maxAgeMs: 20_000 };
    expect(reentryFlowCheck({ ...base, flow: { buys: 11, sells: 10, fetchedAt: now } }).ok).toBe(true);
    const equal = reentryFlowCheck({ ...base, flow: { buys: 10, sells: 10, fetchedAt: now } });
    expect(equal).toMatchObject({ ok: false, code: "flow" });
    expect(!equal.ok && equal.message).toContain("buys<=sells m15");
    expect(!equal.ok && equal.message).toContain("price 1.20000 at block time");
    expect(!equal.ok && equal.message).not.toContain("last stop entry");
    expect(reentryFlowCheck({ ...base, flow: { buys: 0, sells: 0, fetchedAt: now } })).toMatchObject({ ok: false, code: "flow" });
    expect(reentryFlowCheck({ ...base, flow: null })).toMatchObject({ ok: false, code: "data_missing" });
    expect(reentryFlowCheck({ ...base, flow: { buys: 9, sells: 1, fetchedAt: now - 30_000 } })).toMatchObject({
      ok: false,
      code: "data_missing",
    });
  });

  it("formats the allowed line", () => {
    expect(reentryAllowedMessage("DOG", 1.2, 1, { buys: 10, sells: 4, fetchedAt: 0 })).toBe(
      "re-entry allowed DOG (m15 buys 10 > sells 4; scan price 1.20000, last stopped entry 1.00000, no price condition)",
    );
    expect(reentryAllowedMessage("DOG", null, 1, { buys: 10, sells: 4, fetchedAt: 0 })).toContain("scan price n/a");
  });
});

describe("GeckoTerminal m15 parsing", () => {
  const pool = (reserve: string, m15: unknown) => ({ attributes: { reserve_in_usd: reserve, transactions: { m15 } } });
  it("reads one pool", () => {
    expect(parseGeckoFlowM15({ data: pool("5", { buys: 7, sells: 3 }) }, 9)).toEqual({ buys: 7, sells: 3, fetchedAt: 9 });
  });
  it("reads the pool with the most reserve from a token-pools list", () => {
    const body = { data: [pool("0", { buys: 0, sells: 0 }), pool("900", { buys: 30, sells: 20 }), pool("10", { buys: 1, sells: 5 })] };
    expect(parseGeckoFlowM15(body, 1)).toEqual({ buys: 30, sells: 20, fetchedAt: 1 });
  });
  it("returns null when m15 is missing, instead of guessing from another window", () => {
    expect(parseGeckoFlowM15({ data: { attributes: { transactions: { h1: { buys: 5, sells: 1 } } } } }, 1)).toBeNull();
    expect(parseGeckoFlowM15({ data: pool("5", { buys: "x", sells: 3 }) }, 1)).toBeNull();
    expect(parseGeckoFlowM15(null, 1)).toBeNull();
  });
});

describe("conditional re-entry in the engine", () => {
  it("allows re-entry even when the price is at or below the last stopped entry, if m15 buys exceed sells", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = await stopOutOnce(time, market);
    time.add(30_000);
    readyForReentry(market, time, 0.8); // Jupiter price 0.8 <= last stopped entry 1.0
    market.flow = { buys: 10, sells: 4 };
    await engine.tick();
    const open = engine.snapshot().current.positions;
    expect(open).toHaveLength(1);
    expect(messages(engine).some((m) => m.startsWith("re-entry blocked DOG: price"))).toBe(false);
    expect(messages(engine)).toContain(
      "re-entry allowed DOG (m15 buys 10 > sells 4; scan price 1.00000, last stopped entry 1.00000, no price condition)",
    );
    expect(open[0]?.entryContext).toMatchObject({ isReentry: true, reentryM15Buys: 10, reentryM15Sells: 4 });
  });

  it("allows re-entry when price is above the last stop entry and m15 buys exceed sells, and records it", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = await stopOutOnce(time, market);
    time.add(30_000);
    readyForReentry(market, time, 1.2);
    market.flow = { buys: 10, sells: 4 };
    await engine.tick();
    const open = engine.snapshot().current.positions;
    expect(open).toHaveLength(1);
    expect(open[0]?.entryContext).toMatchObject({
      isReentry: true,
      reentryLastStopEntryUsd: expect.closeTo(1, 6),
      reentryPriceUsd: 1, // the scan price, context only
      reentryM15Buys: 10,
      reentryM15Sells: 4,
    });
    expect(engine.view().positions[0]?.entryContext?.isReentry).toBe(true);
  });

  it("blocks when m15 buys do not exceed sells", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = await stopOutOnce(time, market);
    time.add(30_000);
    readyForReentry(market, time, 1.2);
    market.flow = { buys: 5, sells: 5 };
    await engine.tick();
    expect(engine.snapshot().current.positions).toHaveLength(0);
    expect(messages(engine).some((m) => m.startsWith("re-entry blocked DOG: buys<=sells m15"))).toBe(true);
    expect(messages(engine).some((m) => m.includes("price 1.00000 at block time"))).toBe(true);
  });

  it("fails closed when the m15 window is missing", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = await stopOutOnce(time, market);
    time.add(30_000);
    readyForReentry(market, time, 1.2);
    market.flow = null;
    await engine.tick();
    expect(engine.snapshot().current.positions).toHaveLength(0);
    expect(messages(engine).some((m) => m.startsWith("re-entry blocked DOG: data missing (m15"))).toBe(true);
  });

  it("does not need a Jupiter price to decide: the m15 check still runs with the price feed empty", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = await stopOutOnce(time, market);
    time.add(30_000);
    readyForReentry(market, time, 1.2);
    market.priceQuote = null;
    market.flow = { buys: 10, sells: 4 };
    const before = market.flowCalls;
    await engine.tick();
    expect(market.flowCalls).toBe(before + 1);
    expect(messages(engine).some((m) => m.startsWith("re-entry allowed DOG"))).toBe(true);
    expect(messages(engine).some((m) => m.includes("data missing (price"))).toBe(false);
  });

  it("still applies the normal safety checks after the re-entry conditions pass", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = await stopOutOnce(time, market);
    time.add(90_000); // past the 60 s safety pass cache, so safety is re-run with fresh data
    readyForReentry(market, time, 1.2);
    market.flow = { buys: 10, sells: 4 };
    market.safetyChecks = market.safetyChecks.map((check, index) =>
      index === 0 ? { ...check, status: "fail" as const } : check,
    );
    await engine.tick();
    expect(engine.snapshot().current.positions).toHaveLength(0);
    expect(messages(engine).some((m) => m.startsWith("execution: safety fail DOG"))).toBe(true);
  });

  it("falls through to another mint and never asks for flow on a mint with no stop-out", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = await stopOutOnce(time, market);
    time.add(30_000);
    readyForReentry(market, time, 0.8);
    market.flow = { buys: 1, sells: 5 }; // DOG (stopped out) is blocked on m15
    market.candidates = [
      { ...candidate(time.now()), priceChangeH1: 20 },
      { ...candidate(time.now()), mint: "Other222", symbol: "CAT", priceChangeH1: 8 },
    ];
    const before = market.flowCalls;
    await engine.tick();
    const open = engine.snapshot().current.positions;
    expect(open).toHaveLength(1);
    expect(open[0]?.mint).toBe("Other222");
    expect(open[0]?.entryContext?.isReentry).toBe(false);
    expect(market.flowCalls).toBe(before + 1); // asked once for DOG, never for CAT
  });

  it("logs a blocked mint once per 5 minutes, not every tick", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = await stopOutOnce(time, market);
    const blockedLines = () => messages(engine).filter((m) => m.startsWith("re-entry blocked DOG: buys<=sells"));
    const before = blockedLines().length; // stopOutOnce's own stop tick already wrote one
    for (let i = 0; i < 3; i += 1) {
      time.add(15_000);
      readyForReentry(market, time, 0.8);
      market.flow = { buys: 1, sells: 5 };
      await engine.tick();
    }
    expect(blockedLines()).toHaveLength(before);
    time.add(5 * 60_000);
    readyForReentry(market, time, 0.8);
    market.flow = { buys: 1, sells: 5 };
    await engine.tick();
    expect(blockedLines()).toHaveLength(before + 1);
  });

  it("survives a restart: seeded stop-out and a JSON round trip both still gate the mint", async () => {
    const time = clock();
    time.set(10 * HOUR);
    const seeded = activeStateWith([closedTrade("Mint111", "DOG", "stop_loss", time.now() - 30 * 60_000)], time.now());
    const market = readyMarket(time.now);
    setPrice(market, 0.9, time.now());
    market.flow = { buys: 1, sells: 5 };
    const first = new PaperEngine({ market, now: time.now, initial: seeded, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    await first.tick();
    expect(first.snapshot().current.positions).toHaveLength(0);
    expect(messages(first).some((m) => m.startsWith("re-entry blocked DOG: buys<=sells m15"))).toBe(true);
    const restored = JSON.parse(JSON.stringify(first.snapshot())) as Persisted;
    const second = new PaperEngine({ market, now: time.now, initial: restored, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    time.add(15_000);
    setPrice(market, 0.9, time.now());
    await second.tick();
    expect(second.snapshot().current.positions).toHaveLength(0);
  });
});

describe("entry context logging", () => {
  it("stores what the bot saw on a normal entry and shows it in the view", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    market.candidates = [{ ...candidate(time.now()), origin: "trending" }];
    const engine = new PaperEngine({ market, now: time.now, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    await engine.start();
    await engine.tick();
    const position = engine.snapshot().current.positions[0];
    expect(position?.entryContext).toEqual({
      source: "dexscreener",
      origin: "trending",
      priceChangeH1: 10,
      volumeH1Usd: 40_000,
      liquidityUsd: 50_000,
      buysH1: 100,
      sellsH1: 40,
      priceImpactFraction: 0.001,
      quoteSlippageBps: 150,
      quoteDivergenceFraction: 0,
      solUsd: 50,
      isReentry: false,
      reentryLastStopEntryUsd: null,
      reentryPriceUsd: null,
      reentryM15Buys: null,
      reentryM15Sells: null,
    });
    expect(engine.view().positions[0]?.entryContext).toEqual(position?.entryContext);
  });

  it("carries the context into closed trades and into the saved session report", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = await stopOutOnce(time, market);
    const view = engine.view();
    expect(view.sessionTrades).toHaveLength(1);
    expect(view.sessionTrades[0]?.entryContext?.priceChangeH1).toBe(10);
    await engine.kill();
    expect(engine.snapshot().history.at(-1)?.trades[0]?.entryContext?.liquidityUsd).toBe(50_000);
  });

  it("is optional: records without it still load and present", () => {
    const now = 10 * HOUR;
    const legacy = closedTrade("Old", "OLD", "stop_loss", now - 5 * HOUR);
    expect(legacy.entryContext).toBeUndefined();
    expect("entryContext" in toTradeReport(legacy)).toBe(false);
    const state = activeStateWith([legacy], now);
    state.current.positions.push(closedTrade("Legacy", "LEG", "stop_loss", now));
    const view = present(state, now);
    expect(view.positions[0]?.entryContext).toBeNull();
    expect(view.sessionTrades[0]?.entryContext).toBeUndefined();
  });

  it("tags where a scanned mint came from", () => {
    const rows = [
      { ...candidate(1), mint: "T" },
      { ...candidate(1), mint: "B" },
      { ...candidate(1), mint: "X" },
      { ...candidate(1), mint: "Z" },
    ];
    const out = tagOrigins(rows, ["T", "X"], ["B", "X"]);
    expect(out.map((row) => row.origin)).toEqual(["trending", "boosted", "both", undefined]);
  });
});
