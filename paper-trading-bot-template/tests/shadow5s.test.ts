import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JupiterBudget } from "@/lib/analysis/jupiterBudget";
import { LiveMarket } from "@/lib/analysis/liveMarket";
import { FileDecisionLog } from "@/lib/engine/decisionLog";
import { PaperEngine } from "@/lib/engine/paperEngine";
import { evaluateShadowTrigger, proximityGate, shadowLevels } from "@/lib/engine/shadowCheck";
import { FakeMarket, candidate, quote } from "./helpers";

const A = "AAAA1111111111111111111111111111111111111111";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
function priceRow(usd: number) {
  return { usdPrice: usd, decimals: 6, liquidity: 1000, blockId: 1 };
}
function quoteBody() {
  return {
    inAmount: "20000000",
    outAmount: "1000000",
    otherAmountThreshold: "985000",
    priceImpactPct: 0.001,
    swapUsdValue: 1,
    slippageBps: 150,
  };
}

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("JupiterBudget (real-path reserve + 429 pause)", () => {
  it("shadow spends only headroom above the reserve; real calls always acquire", () => {
    let now = 1_000_000;
    const budget = new JupiterBudget({ maxPerMinute: 24, reserve: 8, clock: () => now });
    for (let i = 0; i < 16; i += 1) expect(budget.tryAcquireShadow()).toBe(true);
    expect(budget.tryAcquireShadow()).toBe(false); // 17th would eat the reserve
    budget.acquireReal();
    expect(budget.usedInWindow()).toBe(17);
    now += 61_000;
    expect(budget.usedInWindow()).toBe(0);
    expect(budget.tryAcquireShadow()).toBe(true);
  });

  it("any 429 pauses shadow for a full 60 s window", () => {
    let now = 1_000_000;
    const budget = new JupiterBudget({ clock: () => now });
    budget.record429();
    expect(budget.shadowPaused()).toBe(true);
    expect(budget.tryAcquireShadow()).toBe(false);
    now += 59_999;
    expect(budget.tryAcquireShadow()).toBe(false);
    now += 2;
    expect(budget.tryAcquireShadow()).toBe(true);
  });
});

describe("shadow proximity gate and trigger evaluation", () => {
  const levels = shadowLevels({ entryPriceUsd: 1, stopPriceUsd: 0.85, takeProfitPriceUsd: 1.3, partialTaken: false });

  it("levels include partial only before it is taken", () => {
    expect(levels.map((l) => l.level)).toEqual(["stop_loss", "take_profit", "partial_tp"]);
    const after = shadowLevels({ entryPriceUsd: 1, stopPriceUsd: 0.85, takeProfitPriceUsd: 1.3, partialTaken: true });
    expect(after.map((l) => l.level)).toEqual(["stop_loss", "take_profit"]);
  });

  it("gate opens within 4% of a level, stays shut far away", () => {
    expect(proximityGate(0.88, null, levels)).toBe(true); // 3.4% above stop
    expect(proximityGate(1.0, null, levels)).toBe(false); // 15% from stop, 10% from partial
    expect(proximityGate(1.26, null, levels)).toBe(true); // 3.2% below take-profit
  });

  it("gate opens on a >=2% move toward the nearest level", () => {
    expect(proximityGate(0.93, 0.97, levels)).toBe(true); // closed 4 points toward stop
    expect(proximityGate(0.99, 0.97, levels)).toBe(false); // moved away
  });

  it("trigger precedence: stop, then take-profit, then partial", () => {
    expect(evaluateShadowTrigger(0.84, levels)?.level).toBe("stop_loss");
    expect(evaluateShadowTrigger(1.31, levels)?.level).toBe("take_profit");
    expect(evaluateShadowTrigger(1.11, levels)?.level).toBe("partial_tp");
    expect(evaluateShadowTrigger(1.0, levels)).toBeNull();
  });
});

describe("entry quote spacing (connection failures only, 5 s, max 2)", () => {
  it("retries a connection failure after 5 s and succeeds", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(json(quoteBody()));
    vi.stubGlobal("fetch", fetchMock);
    const waits: number[] = [];
    const market = new LiveMarket({ sleep: async (ms) => void waits.push(ms) });
    const q = await market.quoteBuy(A, "20000000");
    expect(q).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(waits).toEqual([5_000]);
  });

  it("never retries a 429 on the entry path", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn(async () => json({ code: 429 }, 429));
    vi.stubGlobal("fetch", fetchMock);
    const waits: number[] = [];
    const market = new LiveMarket({ sleep: async (ms) => void waits.push(ms) });
    expect(await market.quoteBuy(A, "20000000")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(waits).toEqual([]);
  });

  it("gives up after 2 spacing retries and fails closed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    vi.stubGlobal("fetch", fetchMock);
    const waits: number[] = [];
    const market = new LiveMarket({ sleep: async (ms) => void waits.push(ms) });
    expect(await market.quoteBuy(A, "20000000")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([5_000, 5_000]);
  });

  it("exit quotes do not use entry spacing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    vi.stubGlobal("fetch", fetchMock);
    const market = new LiveMarket({ sleep: async () => undefined });
    expect(await market.quoteSell(A, "1000000")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("S-4 mock 429 scenarios (shadow isolation)", () => {
  it("1) shadow 429: no shadow retry, 60 s pause, real path still works", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let now = 1_000_000;
    const budget = new JupiterBudget({ clock: () => now });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ code: 429 }, 429))
      .mockImplementation(async () => json({ [A]: priceRow(0.5) }));
    vi.stubGlobal("fetch", fetchMock);
    const market = new LiveMarket({ budget, clock: () => now, retryDelaysMs: [0] });
    const first = await market.shadowPrices([A]);
    expect(first.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1); // shadow never retries
    const second = await market.shadowPrices([A]);
    expect(second.skipped).toBe("paused");
    expect(fetchMock).toHaveBeenCalledTimes(1); // paused: no call spent
    const real = await market.prices([A]);
    expect(real.ok).toBe(true); // real path unaffected
    now += 61_000;
    const third = await market.shadowPrices([A]);
    expect(third.skipped).toBeNull();
    expect(third.prices.get(A)?.usdPrice).toBe(0.5);
  });

  it("2) real-path 429 pauses shadow on the next interval", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const now = 1_000_000;
    const budget = new JupiterBudget({ clock: () => now });
    const fetchMock = vi.fn(async () => json({ code: 429 }, 429));
    vi.stubGlobal("fetch", fetchMock);
    const market = new LiveMarket({ budget, clock: () => now, retryDelaysMs: [0] });
    const real = await market.prices([A]);
    expect(real).toMatchObject({ ok: false, status: 429, retried: false });
    const shadow = await market.shadowPrices([A]);
    expect(shadow.skipped).toBe("paused");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("3) two consecutive windows: shadow resumes, second 429 re-pauses", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let now = 1_000_000;
    const budget = new JupiterBudget({ clock: () => now });
    const fetchMock = vi.fn(async () => json({ code: 429 }, 429));
    vi.stubGlobal("fetch", fetchMock);
    const market = new LiveMarket({ budget, clock: () => now, retryDelaysMs: [0] });
    expect((await market.shadowPrices([A])).status).toBe(429);
    now += 61_000;
    expect((await market.shadowPrices([A])).status).toBe(429); // allowed again, hits 429 again
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((await market.shadowPrices([A])).skipped).toBe("paused");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("engine shadowTick (log-only counterfactual triggers)", () => {
  function clock() {
    let now = 1_700_000_000_000;
    return { now: () => now, add: (ms: number) => void (now += ms) };
  }
  async function setup() {
    const time = clock();
    const market = new FakeMarket();
    market.now = time.now;
    market.candidates = [candidate(time.now())];
    market.buyQuote = quote(1, time.now());
    market.sellQuote = quote(0.97, time.now());
    market.flow = { buys: 1, sells: 5 };
    const dir = mkdtempSync(path.join(tmpdir(), "shadow5s-log-"));
    dirs.push(dir);
    const engine = new PaperEngine({ market, now: time.now, decisions: new FileDecisionLog({ dir }), limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 }, shadowEnabled: true });
    await engine.start();
    await engine.tick();
    expect(engine.snapshot().current.positions).toHaveLength(1);
    const tick = async (price: number) => {
      time.add(15_000);
      market.priceQuote = { usdPrice: price, decimals: 6, liquidityUsd: 50_000, fetchedAt: time.now() };
      await engine.tick();
    };
    const events = () => {
      const file = readdirSync(dir).find((f) => f.endsWith(".jsonl"))!;
      return readFileSync(path.join(dir, file), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
    };
    return { time, market, engine, tick, events };
  }

  it("stays silent far from levels, triggers once near the stop, summarizes at close", async () => {
    const { engine, market, tick, events } = await setup();
    const mint = engine.snapshot().current.positions[0]!.mint;
    await tick(1.0);
    await engine.shadowTick();
    expect(market.shadowCalls).toHaveLength(0); // 15% from stop: gate shut

    await tick(0.88); // real mark within 4% of the 0.85 stop
    market.shadowPriceByMint.set(mint, 0.84); // shadow sees the crossing first
    await engine.shadowTick();
    expect(market.shadowCalls).toHaveLength(1);
    expect(market.shadowCalls[0]).toEqual([mint]); // one batched call
    const triggers = events().filter((e) => e.kind === "shadow5s_trigger");
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toMatchObject({ level: "stop_loss", markUsd: 0.84 });

    await engine.shadowTick(); // same crossing again: no duplicate trigger
    expect(events().filter((e) => e.kind === "shadow5s_trigger")).toHaveLength(1);
    expect(engine.snapshot().current.trades).toHaveLength(0); // shadow never trades

    market.sellValues = [0.84];
    await tick(0.84); // real stop-loss exit
    expect(engine.snapshot().current.trades).toHaveLength(1);
    await engine.shadowTick(); // position gone: summary emitted
    const summaries = events().filter((e) => e.kind === "shadow5s_summary");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ checks: 2, skipped: 0 });
    expect((summaries[0]!.triggers as unknown[]).length).toBe(1);
  });

  it("counts skipped intervals when the budget blocks shadow", async () => {
    const { engine, market, tick, events } = await setup();
    await tick(0.88);
    market.shadowSkipped = "budget";
    await engine.shadowTick();
    expect(events().filter((e) => e.kind === "shadow5s_check")).toHaveLength(0);
    market.sellValues = [0.84];
    await tick(0.84);
    await engine.shadowTick();
    const summaries = events().filter((e) => e.kind === "shadow5s_summary");
    expect(summaries[0]).toMatchObject({ checks: 0, skipped: 1 });
  });
});
