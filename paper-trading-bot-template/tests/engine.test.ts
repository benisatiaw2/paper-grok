import { describe, expect, it } from "vitest";
import { PaperEngine } from "@/lib/engine/paperEngine";
import { buildPosition } from "@/lib/execution/paper";
import { initialState } from "@/lib/engine/state";
import { FakeMarket, candidate, quote, waitFor } from "./helpers";

function clock() {
  let now = 1_000_000;
  return {
    now: () => now,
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

describe("paper engine", () => {
  it("opens from a live-shaped quote, then stop-loss sells inside the session", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = new PaperEngine({ market, now: time.now, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    await engine.start();
    await engine.tick();
    const open = engine.snapshot().current;
    expect(open.positions).toHaveLength(1);
    expect(open.positions[0]?.stopPriceUsd).toBeCloseTo(0.85, 6);
    expect(open.cashUsd).toBeCloseTo(3.99725, 4);
    market.priceQuote = { usdPrice: 0.8, decimals: 6, liquidityUsd: 50_000, fetchedAt: time.now() };
    market.sellQuote = quote(0.7, time.now());
    await engine.tick();
    const closed = engine.snapshot().current;
    expect(closed.positions).toHaveLength(0);
    expect(closed.trades[0]?.exitReason).toBe("stop_loss");
    expect(closed.trades[0]?.realizedPnlUsd).toBeLessThan(0);
    expect(closed.cashUsd).toBeCloseTo(4.6945, 4);
  });

  it("kill switch during an in-flight quote opens nothing and stops the session", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    let release: () => void = () => undefined;
    market.gate = new Promise((resolve) => {
      release = resolve;
    });
    const engine = new PaperEngine({ market, now: time.now, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    await engine.start();
    const tick = engine.tick();
    await waitFor(() => market.buyCalls >= 1);
    const killed = engine.kill();
    release();
    await tick;
    await killed;
    expect(engine.snapshot().current.positions).toHaveLength(0);
    expect(engine.snapshot().current.status).toBe("stopped");
    expect(engine.snapshot().current.stopReason).toBe("kill_switch");
    expect(engine.snapshot().history[0]?.finalCashUsd).toBe(5);
    expect(engine.snapshot().history[0]?.tradeCount).toBe(0);
    const buys = market.buyCalls;
    await engine.tick();
    expect(market.buyCalls).toBe(buys);
    expect(engine.snapshot().current.status).toBe("stopped");
  });

  it("closes an open position on kill and reports the final balance", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = new PaperEngine({ market, now: time.now, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    await engine.start();
    await engine.tick();
    expect(engine.snapshot().current.positions).toHaveLength(1);
    market.sellQuote = quote(1.1, time.now());
    const killed = await engine.kill();
    expect(engine.snapshot().current.status).toBe("stopped");
    expect(engine.snapshot().current.stopReason).toBe("kill_switch");
    expect(engine.snapshot().current.positions).toHaveLength(0);
    expect(killed.view.history[0]?.stopReason).toBe("kill_switch");
    expect(killed.view.history[0]?.finalCashUsd).toBeCloseTo(engine.snapshot().bankrollUsd ?? 0, 6);
  });

  it("does not sell a parked position unless the owner confirms the shown price", async () => {
    const time = clock();
    const market = new FakeMarket();
    market.now = time.now;
    market.sellQuote = quote(1.2, time.now());
    const position = buildPosition({
      id: "parked1",
      mint: "Mint111",
      symbol: "DOG",
      tokenRaw: "1000000",
      decimals: 6,
      entryNotionalUsd: 1,
      entryFeeUsd: 0.00275,
      stopLossFraction: 0.15,
      takeProfitFraction: 0.3,
      openedAt: time.now(),
      priceImpactFraction: 0.001,
      routeLabel: "test",
      source: "dexscreener",
    });
    const initial = initialState();
    initial.bankrollUsd = 4;
    initial.parked = [position];
    const engine = new PaperEngine({ market, now: time.now, initial, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    market.priceQuote = { usdPrice: 0.1, decimals: 6, liquidityUsd: 50_000, fetchedAt: time.now() };
    await engine.tick();
    expect(market.sellCalls).toBe(0);
    expect(engine.snapshot().parked).toHaveLength(1);
    const preview = await engine.previewManualSell("parked1");
    expect(preview.ok).toBe(true);
    expect(preview.view.manualPreview?.priceUsd).toBeCloseTo(1.2, 6);
    expect(preview.view.manualPreview?.profitUsd).toBeCloseTo(1.2 - 0.00275 - 1 - 0.00275, 4);
    expect(engine.snapshot().parked).toHaveLength(1);
    expect(engine.snapshot().bankrollUsd).toBe(4);
    const confirmed = await engine.confirmManualSell(preview.view.manualPreview?.id ?? "");
    expect(confirmed.ok).toBe(true);
    expect(engine.snapshot().parked).toHaveLength(0);
    expect(engine.snapshot().manualCloses[0]?.exitReason).toBe("manual_confirmed");
    expect(engine.snapshot().bankrollUsd).toBeGreaterThan(4);
  });

  it("holds the manual sell when the requote moves and waits for the new price", async () => {
    const time = clock();
    const market = new FakeMarket();
    market.now = time.now;
    market.sellQuote = quote(1.2, time.now());
    market.sellValues = [1.2, 0.5, 0.5];
    const position = buildPosition({
      id: "parked2",
      mint: "Mint111",
      symbol: "DOG",
      tokenRaw: "1000000",
      decimals: 6,
      entryNotionalUsd: 1,
      entryFeeUsd: 0,
      stopLossFraction: 0.15,
      takeProfitFraction: 0.3,
      openedAt: time.now(),
      priceImpactFraction: 0,
      routeLabel: "test",
      source: "dexscreener",
    });
    const initial = initialState();
    initial.bankrollUsd = 4;
    initial.parked = [position];
    const engine = new PaperEngine({ market, now: time.now, initial, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    const preview = await engine.previewManualSell("parked2");
    const moved = await engine.confirmManualSell(preview.view.manualPreview?.id ?? "");
    expect(moved.ok).toBe(false);
    expect(moved.error).toMatch(/Price moved/);
    expect(engine.snapshot().parked).toHaveLength(1);
    expect(engine.snapshot().bankrollUsd).toBe(4);
    const filled = await engine.confirmManualSell(engine.snapshot().manualPreview?.id ?? "");
    expect(filled.ok).toBe(true);
    expect(engine.snapshot().parked).toHaveLength(0);
  });

  it("stops for time, goal, insufficient cash, and take-profit-now", async () => {
    const time = clock();
    const market = new FakeMarket();
    market.now = time.now;
    const engine = new PaperEngine({ market, now: time.now, limits: { sessionMs: 1_000 } });
    await engine.start();
    time.set(time.now() + 1_000);
    await engine.tick();
    expect(engine.snapshot().current.stopReason).toBe("session_time");
    expect(market.buyCalls).toBe(0);

    const goal = new PaperEngine({ market, now: time.now, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    await goal.start();
    await goal.stageGoal(4);
    expect(goal.snapshot().current.goalUsd).toBe(10_005);
    expect(goal.snapshot().current.pendingGoalUsd).toBe(4);
    await goal.tick();
    expect(goal.snapshot().current.status).toBe("active");
    await goal.confirmGoal();
    expect(goal.snapshot().current.status).toBe("stopped");
    expect(goal.snapshot().current.stopReason).toBe("session_goal");

    const poor = initialState();
    poor.current = {
      ...poor.current,
      status: "active",
      approved: true,
      id: "poor",
      startedAt: time.now(),
      endsAt: time.now() + 10_000,
      startingCashUsd: 0.4,
      cashUsd: 0.4,
      goalUsd: 10_005,
    };
    const insufficient = new PaperEngine({ market, now: time.now, initial: poor, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    await insufficient.tick();
    expect(insufficient.snapshot().current.stopReason).toBe("insufficient_capital");

    const profit = new PaperEngine({ market, now: time.now, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    await profit.start();
    const done = await profit.takeProfitNow();
    expect(done.ok).toBe(true);
    expect(profit.snapshot().current.stopReason).toBe("take_profit_now");
    expect(profit.snapshot().history[0]?.tradeCount).toBe(0);
  });

  it("carries bankroll above $5 and resets when the last session ended below $5", async () => {
    const time = clock();
    const market = new FakeMarket();
    market.now = time.now;
    const rich = initialState();
    rich.bankrollUsd = 6;
    const carried = new PaperEngine({ market, now: time.now, initial: rich, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    await carried.start();
    expect(carried.snapshot().current.cashUsd).toBe(6);
    const poor = initialState();
    poor.bankrollUsd = 4;
    const reset = new PaperEngine({ market, now: time.now, initial: poor, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    await reset.start();
    expect(reset.snapshot().current.cashUsd).toBe(5);
  });

  it("does not sell when kill is pressed with no session", async () => {
    const time = clock();
    const market = new FakeMarket();
    market.now = time.now;
    const engine = new PaperEngine({ market, now: time.now, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    const result = await engine.kill();
    expect(result.ok).toBe(true);
    expect(result.error).toMatch(/Nothing was sold/);
    expect(market.sellCalls).toBe(0);
  });
});
