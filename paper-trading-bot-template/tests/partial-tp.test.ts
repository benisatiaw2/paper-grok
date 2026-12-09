import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LIMITS, PARTIAL_TP_FRACTION, PARTIAL_TP_TRIGGER } from "@/lib/config";
import { PaperEngine } from "@/lib/engine/paperEngine";
import { migratePersisted, type Persisted } from "@/lib/engine/state";
import { loadState } from "@/lib/engine/store";
import { evaluatePartialTakeProfit } from "@/lib/execution/rules";
import { splitRaw } from "@/lib/execution/paper";
import type { PriceQuote } from "@/lib/domain";
import { FakeMarket, candidate, quote } from "./helpers";

// Entry in these tests: notional 1 USD, 1.0 token (raw 1000000, 6 decimals) -> entry price 1.0.
// Fee per leg: 55000 lamports * SOL 50 USD = 0.00275 USD. Stop 0.85, take-profit 1.3, partial trigger 1.10.
const FEE = 0.00275;

function clock() {
  let now = 1_000_000;
  return { now: () => now, add: (ms: number) => void (now += ms) };
}

function ready(time: () => number) {
  const market = new FakeMarket();
  market.now = time;
  market.candidates = [candidate(time())];
  market.buyQuote = quote(1, time());
  market.sellQuote = quote(0.97, time());
  return market;
}

function px(usd: number, at: number): PriceQuote {
  return { usdPrice: usd, decimals: 6, liquidityUsd: 50_000, fetchedAt: at };
}

async function open(
  time: ReturnType<typeof clock>,
  market: FakeMarket,
  limits: ConstructorParameters<typeof PaperEngine>[0]["limits"] = { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 },
) {
  const engine = new PaperEngine({ market, now: time.now, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1, ...limits } });
  await engine.start();
  await engine.tick();
  expect(engine.snapshot().current.positions).toHaveLength(1);
  return engine;
}

async function tickAt(
  engine: PaperEngine,
  time: ReturnType<typeof clock>,
  market: FakeMarket,
  price: number,
  advanceMs = 15_000,
) {
  time.add(advanceMs);
  market.priceQuote = px(price, time.now());
  await engine.tick();
}

const messages = (engine: PaperEngine) => engine.snapshot().activity.map((row) => row.message);
const count = (engine: PaperEngine, text: string) => messages(engine).filter((m) => m.includes(text)).length;
const pos = (engine: PaperEngine) => engine.snapshot().current.positions[0]!;

describe("partial take-profit config", () => {
  it("uses the values approved by the original owner on Dec 6 2026", () => {
    expect(PARTIAL_TP_TRIGGER).toBe(0.1);
    expect(PARTIAL_TP_FRACTION).toBe(0.5);
    expect(LIMITS.partialTpTrigger).toBe(0.1);
    expect(LIMITS.partialTpFraction).toBe(0.5);
    // Stop-loss and take-profit are unchanged.
    expect(LIMITS.stopLossFraction).toBe(0.15);
    expect(LIMITS.takeProfitFraction).toBe(0.3);
  });

  it("splitRaw keeps both parts and sums to the original", () => {
    expect(splitRaw("1000001", 0.5)).toEqual({ soldRaw: "500000", keptRaw: "500001" });
    expect(splitRaw("1", 0.5)).toBeNull();
    expect(splitRaw("abc", 0.5)).toBeNull();
  });
});

describe("evaluatePartialTakeProfit", () => {
  const base = { entryPriceUsd: 1, partialTaken: false, trigger: 0.1, now: 100_000, maxQuoteAgeMs: 20_000 };
  it("fires at +10% on a fresh mark only", () => {
    expect(evaluatePartialTakeProfit({ ...base, markUsd: 1.1, markAt: 95_000 })).toBe(true);
    expect(evaluatePartialTakeProfit({ ...base, markUsd: 1.0999, markAt: 95_000 })).toBe(false);
    expect(evaluatePartialTakeProfit({ ...base, markUsd: 1.5, markAt: 70_000 })).toBe(false);
    expect(evaluatePartialTakeProfit({ ...base, markUsd: null, markAt: null })).toBe(false);
    expect(evaluatePartialTakeProfit({ ...base, partialTaken: true, markUsd: 1.5, markAt: 99_000 })).toBe(false);
  });
});

describe("partial take-profit in the engine", () => {
  it("sells 50% once at +10%, credits cash per leg, charges one fee per leg, keeps SL/TP", async () => {
    const time = clock();
    const market = ready(time.now);
    const engine = await open(time, market);
    const before = engine.snapshot().current.cashUsd;
    expect(before).toBeCloseTo(5 - 1 - FEE, 8);
    market.sellValues = [0.55, 0.6, 0.6];
    await tickAt(engine, time, market, 1.1);
    const position = pos(engine);
    expect(position.partialTaken).toBe(true);
    expect(position.tokenRaw).toBe("500000");
    expect(position.originalTokenRaw).toBe("1000000");
    expect(position.stopPriceUsd).toBeCloseTo(0.85, 8);
    expect(position.takeProfitPriceUsd).toBeCloseTo(1.3, 8);
    expect(position.entryNotionalUsd).toBeCloseTo(0.5, 8);
    expect(position.originalEntryNotionalUsd).toBe(1);
    expect(engine.snapshot().current.cashUsd).toBeCloseTo(before + 0.55 - FEE, 8);
    expect(engine.snapshot().current.trades).toHaveLength(0);
    expect(position.partialLeg).toMatchObject({ kind: "partial_take_profit", qty: 0.5, tokenRaw: "500000", proceedsUsd: 0.55 });
    expect(position.partialLeg?.priceUsd).toBeCloseTo(1.1, 8);
    expect(position.partialLeg?.realizedPnlUsd).toBeCloseTo(0.55 - FEE - 0.5 - FEE / 2, 8);
    // A second tick above the trigger does not sell again.
    const sells = market.sellCalls;
    const cash = engine.snapshot().current.cashUsd;
    await tickAt(engine, time, market, 1.12);
    expect(market.sellCalls).toBe(sells);
    expect(engine.snapshot().current.cashUsd).toBe(cash);
    expect(engine.snapshot().current.positions).toHaveLength(1);
    // Equity: cash + remaining 0.5 token at the fresh mark.
    expect(engine.view().session.equityUsd).toBeCloseTo(cash + 0.5 * 1.12, 8);
  });

  it("shows the partial status per position in the view", async () => {
    const time = clock();
    const market = ready(time.now);
    const engine = await open(time, market);
    const waiting = engine.view().positions[0]!;
    expect(waiting).toMatchObject({ partialTaken: false, soldFraction: 0, partialLeg: null });
    expect(waiting.partialTriggerPriceUsd).toBeCloseTo(1.1, 8);
    market.sellValues = [0.55];
    await tickAt(engine, time, market, 1.1);
    const taken = engine.view().positions[0]!;
    expect(taken.partialTaken).toBe(true);
    expect(taken.soldFraction).toBe(0.5);
    expect(taken.originalQty).toBe(1);
    expect(taken.qty).toBe(0.5);
    expect(taken.partialLeg?.proceedsUsd).toBe(0.55);
  });

  it("does not trigger below +10%, or off a stale mark", async () => {
    const time = clock();
    const market = ready(time.now);
    const engine = await open(time, market);
    const base = market.sellCalls;
    await tickAt(engine, time, market, 1.09);
    expect(market.sellCalls).toBe(base);
    // A +12% mark exists but the sell quote is missing: no sale, and the mark is kept.
    market.sellValues = [];
    await tickAt(engine, time, market, 1.12);
    expect(pos(engine).partialTaken).toBe(false);
    expect(count(engine, "partial exit quote missing")).toBe(1);
    // The price feed then fails: that +12% mark goes stale and must not trigger anything.
    market.sellValues = null;
    market.priceStatus = 429;
    const sells = market.sellCalls;
    await tickAt(engine, time, market, 1.2, 60_000);
    expect(market.sellCalls).toBe(sells);
    expect(pos(engine).partialTaken).toBe(false);
    // Feed back and quote available: it fires on the next fresh tick (retry works).
    market.priceStatus = 200;
    market.sellValues = [0.56];
    await tickAt(engine, time, market, 1.12);
    expect(pos(engine).partialTaken).toBe(true);
  });

  it("stop-loss takes precedence for the whole position", async () => {
    const time = clock();
    const market = ready(time.now);
    const engine = await open(time, market);
    const base = market.sellCalls;
    market.sellValues = [0.8];
    market.flow = { buys: 1, sells: 5 }; // no immediate re-entry after the stop: only the exit sells
    await tickAt(engine, time, market, 0.8);
    expect(engine.snapshot().current.positions).toHaveLength(0);
    const trade = engine.snapshot().current.trades[0]!;
    expect(trade.exitReason).toBe("stop_loss");
    expect(trade.legs).toBeUndefined();
    expect(market.sellCalls - base).toBe(1);
  });

  it("take-profit takes precedence for the whole position when it triggers first (+30% in one jump)", async () => {
    const time = clock();
    const market = ready(time.now);
    const engine = await open(time, market);
    market.sellValues = [1.3];
    await tickAt(engine, time, market, 1.35);
    expect(engine.snapshot().current.positions).toHaveLength(0);
    const trade = engine.snapshot().current.trades[0]!;
    expect(trade.exitReason).toBe("take_profit");
    expect(trade.legs).toBeUndefined();
    // One sale of the whole position (no partial leg first): all 1.3 of proceeds in a single exit.
    expect(trade.exitNotionalUsd).toBeCloseTo(1.3, 8);
    expect(trade.tokenRaw).toBe("1000000");
  });

  it("two legs count as ONE closed trade; realized P&L is the sum; win/loss uses the combined result", async () => {
    const time = clock();
    const market = ready(time.now);
    const engine = await open(time, market);
    const startCash = engine.snapshot().current.startingCashUsd;
    market.sellValues = [0.55, 0.4];
    await tickAt(engine, time, market, 1.1);
    await tickAt(engine, time, market, 0.8);
    const session = engine.snapshot().current;
    expect(session.positions).toHaveLength(0);
    expect(session.trades).toHaveLength(1);
    const trade = session.trades[0]!;
    expect(trade.exitReason).toBe("stop_loss");
    expect(trade.legs).toHaveLength(2);
    expect(trade.legs?.map((leg) => leg.kind)).toEqual(["partial_take_profit", "final"]);
    expect(trade.legs?.[0]).toMatchObject({ qty: 0.5, proceedsUsd: 0.55 });
    expect(trade.legs?.[1]).toMatchObject({ qty: 0.5, proceedsUsd: 0.4 });
    const legSum = (trade.legs?.[0]?.realizedPnlUsd ?? 0) + (trade.legs?.[1]?.realizedPnlUsd ?? 0);
    expect(trade.realizedPnlUsd).toBeCloseTo(legSum, 8);
    expect(trade.realizedPnlUsd).toBeCloseTo(0.95 - 2 * FEE - 1 - FEE, 8);
    // The trade is the full original position.
    expect(trade.tokenRaw).toBe("1000000");
    expect(trade.entryNotionalUsd).toBe(1);
    expect(trade.entryFeeUsd).toBeCloseTo(FEE, 8);
    expect(trade.exitNotionalUsd).toBeCloseTo(0.95, 8);
    expect(trade.exitFeeUsd).toBeCloseTo(2 * FEE, 8);
    expect(trade.exitPriceUsd).toBeCloseTo(0.95, 8);
    // Cash and P&L agree with the combined result.
    expect(session.cashUsd - startCash).toBeCloseTo(trade.realizedPnlUsd, 6);
    const view = engine.view();
    expect(view.sessionTrades).toHaveLength(1);
    expect(view.sessionTrades[0]?.legs).toHaveLength(2);
    expect(view.metrics.sessionClosed).toBe(1);
    expect(view.metrics.closedPositions).toBe(1);
    expect(view.metrics.wins).toBe(0);
    expect(view.metrics.sessionWinRate).toBe(0);
    expect(view.metrics.sessionEvUsd).toBeCloseTo(trade.realizedPnlUsd, 8);
  });

  it("a partial then a take-profit is one winning trade", async () => {
    const time = clock();
    const market = ready(time.now);
    const engine = await open(time, market);
    market.sellValues = [0.55, 0.65];
    await tickAt(engine, time, market, 1.1);
    await tickAt(engine, time, market, 1.31);
    const view = engine.view();
    expect(view.metrics.sessionClosed).toBe(1);
    expect(view.metrics.wins).toBe(1);
    expect(view.sessionTrades[0]?.reason).toBe("take_profit");
    expect(view.sessionTrades[0]?.realizedPnlUsd).toBeCloseTo(1.2 - 1 - 3 * FEE, 6);
  });

  it("the position keeps its slot until fully closed (max open positions unchanged)", async () => {
    const time = clock();
    const market = ready(time.now);
    market.candidates = [candidate(time.now()), { ...candidate(time.now()), mint: "Mint222", symbol: "CAT" }];
    const engine = await open(time, market, { maxOpenPositions: 1 });
    market.sellValues = [0.55, 0.6, 0.6];
    const buys = market.buyCalls;
    await tickAt(engine, time, market, 1.1);
    await tickAt(engine, time, market, 1.11);
    expect(engine.snapshot().current.positions).toHaveLength(1);
    expect(market.buyCalls).toBe(buys);
  });

  it("skips a leg that is too small (below the existing minimum size) and keeps the full position", async () => {
    const time = clock();
    const market = ready(time.now);
    // Existing minimum position size raised only for this test: the 50% leg (~0.55) is below it.
    const engine = await open(time, market, { minPositionUsd: 0.6 });
    const base = market.sellCalls;
    await tickAt(engine, time, market, 1.1);
    await tickAt(engine, time, market, 1.1);
    expect(market.sellCalls).toBe(base);
    expect(pos(engine).partialTaken).toBe(false);
    expect(pos(engine).tokenRaw).toBe("1000000");
    expect(count(engine, "partial take-profit skipped")).toBe(1);
  });

  it("skips when the quoted proceeds fall below the minimum size, then retries later", async () => {
    const time = clock();
    const market = ready(time.now);
    const engine = await open(time, market);
    market.sellValues = [0.3];
    await tickAt(engine, time, market, 1.1);
    expect(pos(engine).partialTaken).toBe(false);
    expect(count(engine, "partial take-profit skipped")).toBe(1);
    market.sellValues = [0.55];
    await tickAt(engine, time, market, 1.1);
    expect(pos(engine).partialTaken).toBe(true);
  });

  it("fails closed on a price impact above the cap and retries next tick", async () => {
    const time = clock();
    const market = ready(time.now);
    const engine = await open(time, market);
    market.sellQuote = { ...quote(0.55, time.now()), priceImpactFraction: 0.05 };
    await tickAt(engine, time, market, 1.1);
    expect(pos(engine).partialTaken).toBe(false);
    expect(messages(engine).some((m) => m.includes("price impact above cap"))).toBe(true);
    market.sellQuote = { ...quote(0.55, time.now()), priceImpactFraction: 0.001 };
    await tickAt(engine, time, market, 1.1);
    expect(pos(engine).partialTaken).toBe(true);
  });

  it("uses the last-known SOL price for the leg fee like other triggered exits (<= 5 min), not older", async () => {
    const time = clock();
    const market = ready(time.now);
    const engine = await open(time, market);
    market.solMissing = true;
    market.sellValues = [0.55];
    await tickAt(engine, time, market, 1.1, 60_000);
    expect(pos(engine).partialTaken).toBe(true);
    expect(messages(engine).some((m) => m.includes("last-known SOL price"))).toBe(true);

    const time2 = clock();
    const market2 = ready(time2.now);
    const engine2 = await open(time2, market2);
    market2.solMissing = true;
    market2.sellValues = [0.55];
    await tickAt(engine2, time2, market2, 1.1, 6 * 60_000);
    expect(pos(engine2).partialTaken).toBe(false);
    expect(pos(engine2).tokenRaw).toBe("1000000");
  });

  it("kill switch closes the full remaining quantity after a partial", async () => {
    const time = clock();
    const market = ready(time.now);
    const engine = await open(time, market);
    market.sellValues = [0.55];
    await tickAt(engine, time, market, 1.1);
    market.sellValues = null;
    market.sellQuote = quote(0.6, time.now());
    time.add(1_000);
    await engine.kill();
    const session = engine.snapshot().current;
    expect(session.positions).toHaveLength(0);
    expect(session.status).toBe("stopped");
    const trade = session.trades[0]!;
    expect(session.trades).toHaveLength(1);
    expect(trade.exitReason).toBe("kill_switch");
    expect(trade.legs?.[1]).toMatchObject({ kind: "final", qty: 0.5, tokenRaw: "500000", proceedsUsd: 0.6 });
    expect(trade.realizedPnlUsd).toBeCloseTo(1.15 - 2 * FEE - 1 - FEE, 6);
  });

  it("'take profit now' also closes the full remaining quantity", async () => {
    const time = clock();
    const market = ready(time.now);
    const engine = await open(time, market);
    market.sellValues = [0.55];
    await tickAt(engine, time, market, 1.1);
    market.sellValues = null;
    market.sellQuote = quote(0.58, time.now());
    time.add(1_000);
    await engine.takeProfitNow();
    const session = engine.snapshot().current;
    expect(session.positions).toHaveLength(0);
    expect(session.trades[0]?.exitReason).toBe("take_profit_now");
    expect(session.trades[0]?.legs?.[1]?.qty).toBe(0.5);
  });

  it("the end-of-session report uses the combined trade", async () => {
    const time = clock();
    const market = ready(time.now);
    const engine = await open(time, market);
    market.sellValues = [0.55];
    await tickAt(engine, time, market, 1.1);
    market.sellValues = null;
    market.sellQuote = quote(0.6, time.now());
    time.add(1_000);
    await engine.kill();
    const report = engine.snapshot().history.at(-1)!;
    expect(report.tradeCount).toBe(1);
    expect(report.trades).toHaveLength(1);
    expect(report.trades[0]?.legs).toHaveLength(2);
    expect(report.pnlUsd).toBeCloseTo(report.trades[0]!.realizedPnlUsd, 6);
  });
});

describe("state migration", () => {
  async function legacyState(): Promise<Persisted> {
    const time = clock();
    const market = ready(time.now);
    const engine = await open(time, market);
    const copy = JSON.parse(JSON.stringify(engine.snapshot())) as Persisted;
    for (const position of copy.current.positions) {
      delete (position as Record<string, unknown>).partialTaken;
      delete (position as Record<string, unknown>).originalTokenRaw;
      delete (position as Record<string, unknown>).originalEntryNotionalUsd;
      delete (position as Record<string, unknown>).originalEntryFeeUsd;
      delete (position as Record<string, unknown>).partialLeg;
    }
    return copy;
  }

  it("fills defaults on an old state without changing cash, quantity, prices or stops", async () => {
    const legacy = await legacyState();
    const cash = legacy.current.cashUsd;
    const before = JSON.parse(JSON.stringify(legacy.current.positions[0]));
    const migrated = migratePersisted(legacy);
    const position = migrated.current.positions[0]!;
    expect(position.partialTaken).toBe(false);
    expect(position.originalTokenRaw).toBe(before.tokenRaw);
    expect(position.originalEntryNotionalUsd).toBe(before.entryNotionalUsd);
    expect(position.originalEntryFeeUsd).toBe(before.entryFeeUsd);
    expect(position.tokenRaw).toBe(before.tokenRaw);
    expect(position.stopPriceUsd).toBe(before.stopPriceUsd);
    expect(position.takeProfitPriceUsd).toBe(before.takeProfitPriceUsd);
    expect(migrated.current.cashUsd).toBe(cash);
    // Idempotent.
    expect(migratePersisted(JSON.parse(JSON.stringify(migrated)) as Persisted)).toEqual(migrated);
  });

  it("an engine started on an old state works and can take the partial", async () => {
    const legacy = await legacyState();
    const time = clock();
    const market = ready(time.now);
    const engine = new PaperEngine({ market, now: time.now, initial: legacy, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    expect(engine.view().positions[0]).toMatchObject({ partialTaken: false, soldFraction: 0, originalQty: 1 });
    market.sellValues = [0.55];
    await tickAt(engine, time, market, 1.1);
    expect(engine.snapshot().current.positions[0]?.partialTaken).toBe(true);
  });

  describe("loadState from a file", () => {
    const saved = process.env.PAPER_STATE_PATH;
    afterEach(() => {
      if (saved === undefined) delete process.env.PAPER_STATE_PATH;
      else process.env.PAPER_STATE_PATH = saved;
    });
    it("migrates positions when the state is read from disk", async () => {
      const legacy = await legacyState();
      const dir = mkdtempSync(path.join(tmpdir(), "paper-state-"));
      const file = path.join(dir, "state.json");
      writeFileSync(file, JSON.stringify(legacy));
      process.env.PAPER_STATE_PATH = file;
      const loaded = loadState();
      expect(loaded.current.positions[0]?.partialTaken).toBe(false);
      expect(loaded.current.positions[0]?.originalTokenRaw).toBe(legacy.current.positions[0]?.tokenRaw);
    });
  });
});

describe("readiness display (engine level)", () => {
  it("reports null readiness and the safety counts when no check ran this tick", async () => {
    const time = clock();
    const market = ready(time.now);
    market.candidates = [];
    const engine = new PaperEngine({ market, now: time.now, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    await engine.start();
    await engine.tick();
    const metrics = engine.view().metrics;
    expect(metrics.safetyAttempted).toBe(0);
    expect(metrics.safetyCompleted).toBe(0);
    expect(metrics.readiness).toBeNull();
  });

  it("reports a number once a safety check ran", async () => {
    const time = clock();
    const market = ready(time.now);
    const engine = new PaperEngine({ market, now: time.now, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    await engine.start();
    await engine.tick();
    const metrics = engine.view().metrics;
    expect(metrics.safetyAttempted).toBeGreaterThan(0);
    expect(metrics.readiness).not.toBeNull();
  });
});
