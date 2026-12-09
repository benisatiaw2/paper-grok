import { describe, expect, it } from "vitest";
import { PaperEngine } from "@/lib/engine/paperEngine";
import type { DecisionEvent, DecisionSink } from "@/lib/engine/decisionLog";
import { FakeMarket, candidate, quote } from "./helpers";

class Sink implements DecisionSink {
  events: DecisionEvent[] = [];
  record(event: DecisionEvent): void {
    this.events.push(event);
  }
  status() {
    return { enabled: true, path: "mem", lastWriteAt: 1, lastError: null };
  }
}

function setup(limits: Record<string, number> = {}) {
  let t = 1_000_000;
  const market = new FakeMarket();
  market.now = () => t;
  market.candidates = [candidate(t)];
  market.buyQuote = quote(1, t);
  market.sellQuote = quote(0.97, t); // entry round-trip simulation passes
  const sink = new Sink();
  const engine = new PaperEngine({
    market,
    now: () => t,
    limits: { chainGateTrades: 1, chainCompleteTrades: 2, maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1, ...limits },
    decisions: sink,
  });
  return {
    market,
    engine,
    sink,
    setT: (v: number) => {
      t = v;
    },
    getT: () => t,
  };
}

describe("chain gate (30/60 lifetime trades)", () => {
  it("finalizes as human_gate once flat at the gate target, exits stay signal-driven", async () => {
    const { market, engine } = setup();
    await engine.start();
    await engine.tick(); // enter DOG at 1.0
    expect(engine.snapshot().current.positions).toHaveLength(1);

    market.priceQuote = { usdPrice: 0.84, decimals: 6, liquidityUsd: 50_000, fetchedAt: 1_000_000 };
    market.sellQuote = quote(0.84, 1_000_000);
    await engine.tick(); // stop-loss exit -> lifetime 1 = gate -> finalize

    const state = engine.snapshot();
    expect(state.current.status).toBe("stopped");
    expect(state.current.stopReason).toBe("human_gate");
    expect(state.history).toHaveLength(1);
    expect(state.history[0]?.trades[0]?.reason).toBe("stop_loss");
    expect(state.history[0]?.sessionMs).toBe(24 * 60 * 60 * 1000);
  });

  it("halts entries at the gate while a position is open, finalizes after it exits", async () => {
    const { market, engine } = setup();
    market.candidates = [candidate(1_000_000), { ...candidate(1_000_000), mint: "Mint222", symbol: "CAT" }];
    await engine.start();
    await engine.tick(); // enter DOG
    await engine.tick(); // enter CAT
    expect(engine.snapshot().current.positions).toHaveLength(2);

    market.priceByMint.set("Mint111", 0.84);
    market.priceByMint.set("Mint222", 1.0);
    market.sellQuote = quote(0.84, 1_000_000);
    await engine.tick(); // DOG stop-loss; lifetime 1 = gate; CAT still open

    let state = engine.snapshot();
    expect(state.current.status).toBe("active");
    expect(state.current.positions).toHaveLength(1);
    expect(state.current.positions[0]?.symbol).toBe("CAT");

    const buyCalls = market.buyCalls;
    await engine.tick(); // gate reached: no new entry attempt
    state = engine.snapshot();
    expect(market.buyCalls).toBe(buyCalls);
    expect(state.current.positions).toHaveLength(1);
    expect(state.current.status).toBe("active");

    market.priceByMint.set("Mint222", 0.84);
    await engine.tick(); // CAT stop-loss -> flat -> finalize at gate
    state = engine.snapshot();
    expect(state.current.status).toBe("stopped");
    expect(state.current.stopReason).toBe("human_gate");
    expect(state.history[0]?.trades.map((trade) => trade.reason)).toEqual(["stop_loss", "stop_loss"]);
  });

  it("a session started past the human gate targets chain_complete", async () => {
    const { market, engine } = setup();
    await engine.start();
    await engine.tick();
    market.priceQuote = { usdPrice: 0.84, decimals: 6, liquidityUsd: 50_000, fetchedAt: 1_000_000 };
    market.sellQuote = quote(0.84, 1_000_000);
    await engine.tick(); // lifetime 1 -> human_gate finalize
    expect(engine.snapshot().current.stopReason).toBe("human_gate");

    await engine.start(); // lifetime 1 >= gate 1 -> target becomes chainComplete (2)
    expect(engine.snapshot().current.gateTarget).toBe(2);
    market.priceQuote = { usdPrice: 1, decimals: 6, liquidityUsd: 50_000, fetchedAt: 1_000_000 };
    market.sellQuote = quote(0.97, 1_000_000);
    await engine.tick(); // enter
    market.priceQuote = { usdPrice: 0.84, decimals: 6, liquidityUsd: 50_000, fetchedAt: 1_000_000 };
    market.sellQuote = quote(0.84, 1_000_000);
    await engine.tick(); // exit -> lifetime 2 -> chain_complete
    expect(engine.snapshot().current.stopReason).toBe("chain_complete");
  });

  it("a session started at/after chain_complete finalizes immediately as chain_complete", async () => {
    const { market, engine } = setup();
    // Two gate cycles: lifetime 1 (human_gate), then lifetime 2 (chain_complete).
    for (let cycle = 0; cycle < 2; cycle += 1) {
      await engine.start();
      market.priceQuote = { usdPrice: 1, decimals: 6, liquidityUsd: 50_000, fetchedAt: 1_000_000 };
      market.sellQuote = quote(0.97, 1_000_000);
      await engine.tick();
      market.priceQuote = { usdPrice: 0.84, decimals: 6, liquidityUsd: 50_000, fetchedAt: 1_000_000 };
      market.sellQuote = quote(0.84, 1_000_000);
      await engine.tick();
    }
    expect(engine.snapshot().current.stopReason).toBe("chain_complete");

    await engine.start(); // lifetime 2 >= chainComplete 2 already
    await engine.tick();
    const state = engine.snapshot();
    expect(state.current.status).toBe("stopped");
    expect(state.current.stopReason).toBe("chain_complete");
    expect(state.history[state.history.length - 1]?.tradeCount).toBe(0);
  });

  it("gate finalize is not masked by insufficient_capital when flat", async () => {
    const { engine } = setup();
    const { initialState } = await import("@/lib/engine/state");
    const initial = initialState();
    initial.current = {
      ...initial.current,
      status: "active",
      id: "ses_mask",
      approved: true,
      startedAt: 1_000_000,
      endsAt: 1_000_000 + 86_400_000,
      sessionMs: 86_400_000,
      gateTarget: 1,
      startingCashUsd: 5,
      cashUsd: 0.4, // below min position: insufficient_capital would fire
      trades: [{ realizedPnlUsd: -4.6 } as never],
    };
    const masked = new PaperEngine({
      market: new FakeMarket(),
      now: () => 1_000_000,
      limits: { chainGateTrades: 1, chainCompleteTrades: 2 },
      initial,
    });
    await masked.tick();
    expect(masked.snapshot().current.stopReason).toBe("human_gate");
    void engine;
  });
});

describe("sessionMs snapshot", () => {
  it("a config change after start never extends the running session", async () => {
    const first = setup({ sessionMs: 60_000, chainGateTrades: 99, chainCompleteTrades: 100 });
    await first.engine.start();
    const persisted = structuredClone(first.engine.snapshot());
    expect(persisted.current.sessionMs).toBe(60_000);

    // "Restart" with a different configured session length: the snapshot governs.
    const second = setup({ sessionMs: 1_000, chainGateTrades: 99, chainCompleteTrades: 100 });
    const resumed = new PaperEngine({
      market: second.market,
      now: () => second.getT(),
      limits: { sessionMs: 1_000, chainGateTrades: 99, chainCompleteTrades: 100 },
      initial: persisted,
    });
    second.setT(1_000_000 + 2_000);
    await resumed.tick();
    expect(resumed.snapshot().current.status).toBe("active");
    second.setT(1_000_000 + 60_001);
    await resumed.tick();
    expect(resumed.snapshot().current.status).toBe("stopped");
    expect(resumed.snapshot().current.stopReason).toBe("session_time");
  });

  it("boot event carries buildId, sessionMs and gate thresholds", () => {
    const { engine, sink } = setup();
    engine.recordBoot();
    const boot = sink.events.find((event) => event.kind === "boot");
    expect(boot?.sessionMs).toBe(24 * 60 * 60 * 1000);
    expect(boot?.chainGateTrades).toBe(1);
    expect(boot?.chainCompleteTrades).toBe(2);
    expect(typeof boot?.buildId).toBe("string");
  });
});
