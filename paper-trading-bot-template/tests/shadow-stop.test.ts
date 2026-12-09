import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SHADOW_REMAINDER_STOP_FRACTION } from "@/lib/config";
import type { PriceQuote } from "@/lib/domain";
import { FileDecisionLog } from "@/lib/engine/decisionLog";
import { PaperEngine } from "@/lib/engine/paperEngine";
import { migratePersisted } from "@/lib/engine/state";
import { FakeMarket, candidate, quote } from "./helpers";

// Entry: notional 1 USD, 1.0 token -> entry price 1.0. Partial at 1.10 sells half. Shadow stop = 0.95.
// Fee per leg 0.00275 USD (55000 lamports * SOL 50 USD).
const FEE = 0.00275;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function clock() {
  let now = 1_700_000_000_000;
  return { now: () => now, add: (ms: number) => void (now += ms) };
}

function px(usd: number, at: number): PriceQuote {
  return { usdPrice: usd, decimals: 6, liquidityUsd: 50_000, fetchedAt: at };
}

async function setup(withLog = false) {
  const time = clock();
  const market = new FakeMarket();
  market.now = time.now;
  market.candidates = [candidate(time.now())];
  market.buyQuote = quote(1, time.now());
  market.sellQuote = quote(0.97, time.now());
  market.flow = { buys: 1, sells: 5 }; // no re-entry after a stop-out: keeps the numbers simple
  let dir = "";
  if (withLog) {
    dir = mkdtempSync(path.join(tmpdir(), "shadow-log-"));
    dirs.push(dir);
  }
  const engine = new PaperEngine({ market, now: time.now, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 }, ...(withLog ? { decisions: new FileDecisionLog({ dir }) } : {}) });
  await engine.start();
  await engine.tick();
  expect(engine.snapshot().current.positions).toHaveLength(1);
  const tick = async (price: number) => {
    time.add(15_000);
    market.priceQuote = px(price, time.now());
    await engine.tick();
  };
  return { time, market, engine, tick, dir };
}

const pos = (engine: PaperEngine) => engine.snapshot().current.positions[0]!;
const trade = (engine: PaperEngine) => engine.snapshot().current.trades[0]!;

describe("shadow remainder stop (entry -5%)", () => {
  it("is exactly the approved variant and does not touch the real rules", () => {
    expect(SHADOW_REMAINDER_STOP_FRACTION).toBe(0.05);
  });

  it("is armed only at the partial take-profit, at entry -5%, and the real stop stays at -15%", async () => {
    const { engine, market, tick } = await setup();
    expect(pos(engine).shadow).toBeUndefined();
    await tick(1.05);
    expect(pos(engine).shadow).toBeUndefined();
    market.sellValues = [0.55];
    await tick(1.1);
    expect(pos(engine).partialTaken).toBe(true);
    expect(pos(engine).shadow).toMatchObject({
      variant: "remainder_stop_entry_minus_5pct",
      stopFraction: 0.05,
      triggeredAt: null,
      hypotheticalExitPriceUsd: null,
    });
    expect((pos(engine).shadow as { stopPriceUsd: number }).stopPriceUsd).toBeCloseTo(0.95, 10);
    expect(pos(engine).stopPriceUsd).toBeCloseTo(0.85, 10);
    const view = engine.view();
    expect(view.positions[0]?.shadowStop).toMatchObject({ stopPriceUsd: expect.closeTo(0.95, 8), triggeredAt: null });
  });

  it("when it would have triggered, it records the hypothetical exit but does not sell, change cash or move the real stop", async () => {
    const { engine, market, tick } = await setup();
    market.sellValues = [0.55];
    await tick(1.1);
    const before = { cash: engine.snapshot().current.cashUsd, raw: pos(engine).tokenRaw, stop: pos(engine).stopPriceUsd, sells: market.sellCalls };
    await tick(0.94); // below the shadow stop (0.95), above the real stop (0.85)
    expect(market.sellCalls).toBe(before.sells);
    expect(engine.snapshot().current.cashUsd).toBe(before.cash);
    expect(pos(engine).tokenRaw).toBe(before.raw);
    expect(pos(engine).stopPriceUsd).toBe(before.stop);
    expect(engine.snapshot().current.trades).toHaveLength(0);
    const shadow = pos(engine).shadow as { triggeredAt: number; hypotheticalExitPriceUsd: number; hypotheticalFinalLegPnlUsd: number };
    expect(shadow.triggeredAt).toBeGreaterThan(0);
    expect(shadow.hypotheticalExitPriceUsd).toBeCloseTo(0.94, 10);
    expect(shadow.hypotheticalFinalLegPnlUsd).toBeCloseTo(0.5 * 0.94 - FEE - 0.5 - FEE / 2, 6);
    expect(engine.view().shadow).toMatchObject({ openTriggered: 1, openWatching: 0, closedTrades: 0 });
    // Later, lower marks do not overwrite the first hypothetical exit.
    await tick(0.9);
    expect((pos(engine).shadow as { hypotheticalExitPriceUsd: number }).hypotheticalExitPriceUsd).toBeCloseTo(0.94, 10);
  });

  it("compares with the real outcome: real stop-loss after the shadow triggered earlier (shadow better)", async () => {
    const { engine, market, tick } = await setup();
    market.sellValues = [0.55, 0.4];
    await tick(1.1);
    await tick(0.94);
    await tick(0.8); // real stop-loss at -15%
    expect(engine.snapshot().current.positions).toHaveLength(0);
    const closed = trade(engine);
    expect(closed.exitReason).toBe("stop_loss");
    const shadow = closed.shadow!;
    expect(shadow.actualReason).toBe("stop_loss");
    expect(shadow.deltaUsd).toBeCloseTo(0.47 - 0.4, 6);
    expect(shadow.hypotheticalTradePnlUsd - shadow.actualTradePnlUsd).toBeCloseTo(shadow.deltaUsd, 8);
    // Accounting is the real one: partial leg + real final leg, not the hypothetical.
    expect(closed.realizedPnlUsd).toBeCloseTo(shadow.actualTradePnlUsd, 8);
    expect(closed.realizedPnlUsd).toBeCloseTo(0.55 + 0.4 - 1 - 3 * FEE, 6);
    expect(engine.snapshot().current.cashUsd).toBeCloseTo(5 + closed.realizedPnlUsd, 6);
    expect(engine.view().shadow).toMatchObject({ closedTrades: 1, triggered: 1, shadowBetter: 1, shadowWorse: 0 });
    expect(engine.view().shadow.deltaSumUsd).toBeCloseTo(0.07, 6);
  });

  it("shadow worse: it triggered, then the price recovered to the real take-profit", async () => {
    const { engine, market, tick } = await setup();
    market.sellValues = [0.55, 0.65];
    await tick(1.1);
    await tick(0.94);
    await tick(1.35); // real take-profit at +30%
    const closed = trade(engine);
    expect(closed.exitReason).toBe("take_profit");
    expect(closed.shadow!.deltaUsd).toBeCloseTo(0.47 - 0.65, 6);
    expect(engine.view().shadow).toMatchObject({ closedTrades: 1, triggered: 1, shadowBetter: 0, shadowWorse: 1 });
    expect(engine.view().shadow.deltaSumUsd).toBeCloseTo(-0.18, 6);
  });

  it("never triggered: delta is exactly 0 and the hypothetical equals the real trade", async () => {
    const { engine, market, tick } = await setup();
    market.sellValues = [0.55, 0.65];
    await tick(1.1);
    await tick(1.02);
    await tick(1.35);
    const shadow = trade(engine).shadow!;
    expect(shadow.triggeredAt).toBeNull();
    expect(shadow.hypotheticalExitPriceUsd).toBeNull();
    expect(shadow.deltaUsd).toBe(0);
    expect(shadow.hypotheticalTradePnlUsd).toBeCloseTo(shadow.actualTradePnlUsd, 10);
    expect(engine.view().shadow).toMatchObject({ closedTrades: 1, triggered: 0, deltaSumUsd: 0 });
  });

  it("a stop-loss before any partial has no shadow", async () => {
    const { engine, market, tick } = await setup();
    market.sellValues = [0.8];
    await tick(0.8);
    expect(trade(engine).exitReason).toBe("stop_loss");
    expect(trade(engine).shadow).toBeUndefined();
    expect(engine.view().shadow.closedTrades).toBe(0);
  });

  it("ignores a stale mark (no hypothetical exit off old data)", async () => {
    const { engine, market, tick, time } = await setup();
    market.sellValues = [0.55];
    await tick(1.1);
    market.priceStatus = 429; // feed down: the old 1.1 mark just ages
    time.add(60_000);
    market.priceQuote = px(0.9, time.now());
    await engine.tick();
    expect((pos(engine).shadow as { triggeredAt: number | null }).triggeredAt).toBeNull();
  });

  it("survives the state file round trip", async () => {
    const { engine, market, tick } = await setup();
    market.sellValues = [0.55, 0.4];
    await tick(1.1);
    await tick(0.94);
    const open = migratePersisted(JSON.parse(JSON.stringify(engine.snapshot())));
    expect((open.current.positions[0]?.shadow as { triggeredAt: number | null }).triggeredAt).not.toBeNull();
    await tick(0.8);
    const closed = migratePersisted(JSON.parse(JSON.stringify(engine.snapshot())));
    expect(closed.current.trades[0]?.shadow?.deltaUsd).toBeCloseTo(0.07, 6);
  });

  it("writes armed, trigger and result lines to the decision log", async () => {
    const { engine, market, tick, dir } = await setup(true);
    market.sellValues = [0.55, 0.4];
    await tick(1.1);
    await tick(0.94);
    await tick(0.8);
    const files = (engine.decisions as FileDecisionLog).listFiles();
    expect(files).toHaveLength(1);
    const rows = readFileSync(path.join(dir, files[0]!.name), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const kinds = rows.map((row) => row.kind);
    expect(kinds).toContain("partial");
    expect(kinds.indexOf("shadow_armed")).toBeLessThan(kinds.indexOf("shadow_trigger"));
    expect(kinds.indexOf("shadow_trigger")).toBeLessThan(kinds.indexOf("shadow_result"));
    const result = rows.find((row) => row.kind === "shadow_result") as { deltaUsd: number; actualReason: string };
    expect(result.actualReason).toBe("stop_loss");
    expect(result.deltaUsd).toBeCloseTo(0.07, 6);
    const exit = rows.find((row) => row.kind === "exit") as { legs: number; shadowDeltaUsd: number | null };
    expect(exit.legs).toBe(2);
  });
});
