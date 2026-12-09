import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveMarket } from "@/lib/analysis/liveMarket";
import { candidateVerdicts, selectCandidate } from "@/lib/analysis/strategy";
import { LIMITS, SOL_MINT } from "@/lib/config";
import type { Candidate } from "@/lib/domain";
import { FileDecisionLog, NullDecisionLog, dayKey, wibStamp, type DecisionSink } from "@/lib/engine/decisionLog";
import { PaperEngine } from "@/lib/engine/paperEngine";
import { FakeMarket, candidate, quote } from "./helpers";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "decision-log-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const T0 = Date.UTC(2026, 11, 6, 13, 0, 0); // 20:00 WIB on 6 Dec 2026

function lines(file: string): Record<string, unknown>[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("daily file naming (Asia/Jakarta day)", () => {
  it("rolls over at 00:00 WIB = 17:00 UTC", () => {
    expect(dayKey(Date.UTC(2026, 11, 6, 16, 59, 59))).toBe("20261206");
    expect(dayKey(Date.UTC(2026, 11, 6, 17, 0, 0))).toBe("20261207");
    expect(wibStamp(T0)).toBe("2026-12-06 20:00:00");
  });
});

describe("FileDecisionLog", () => {
  it("appends one JSON line per event with a timestamp, in the volume directory, and never rewrites old lines", () => {
    const log = new FileDecisionLog({ dir: path.join(dir, "logs") });
    log.record({ kind: "tick", a: 1 }, T0);
    const file = path.join(dir, "logs", "decisions-20261206.jsonl");
    const first = readFileSync(file, "utf8");
    // A second instance (a restart) appends to the same file.
    const again = new FileDecisionLog({ dir: path.join(dir, "logs") });
    again.record({ kind: "activity", message: "x" }, T0 + 15_000);
    const text = readFileSync(file, "utf8");
    expect(text.startsWith(first)).toBe(true);
    expect(lines(file)).toEqual([
      { t: T0, wib: "2026-12-06 20:00:00", kind: "tick", a: 1 },
      { t: T0 + 15_000, wib: "2026-12-06 20:00:15", kind: "activity", message: "x" },
    ]);
    expect(log.status()).toMatchObject({ enabled: true, files: 1, eventsWritten: 1, lastWriteAt: T0, lastError: null });
  });

  it("rotates daily", () => {
    const log = new FileDecisionLog({ dir });
    log.record({ kind: "a" }, Date.UTC(2026, 11, 6, 16, 59, 0));
    log.record({ kind: "b" }, Date.UTC(2026, 11, 6, 17, 1, 0));
    expect(readdirSync(dir).sort()).toEqual(["decisions-20261206.jsonl", "decisions-20261207.jsonl"]);
  });

  it("deletes the oldest days past the total size cap and past the age limit, never today's file", () => {
    const old = (day: string, bytes: number) => writeFileSync(path.join(dir, `decisions-${day}.jsonl`), "x".repeat(bytes));
    old("20261101", 400);
    old("20261201", 400);
    old("20261204", 400);
    writeFileSync(path.join(dir, "notes.txt"), "keep me");
    const log = new FileDecisionLog({ dir, maxTotalBytes: 700, maxAgeDays: 30 });
    log.record({ kind: "tick" }, T0); // new day -> maintenance
    const left = readdirSync(dir).sort();
    expect(left).not.toContain("decisions-20261101.jsonl"); // older than 30 days
    expect(left).not.toContain("decisions-20261201.jsonl"); // oldest, over the cap
    expect(left).toContain("decisions-20261204.jsonl");
    expect(left).toContain("decisions-20261206.jsonl");
    expect(left).toContain("notes.txt"); // never touches other files
  });

  it("stops writing (and counts drops) when today's file alone is over the cap, without throwing", () => {
    const log = new FileDecisionLog({ dir, maxTotalBytes: 50 });
    writeFileSync(path.join(dir, "decisions-20261206.jsonl"), "x".repeat(200));
    log.record({ kind: "tick" }, T0);
    log.record({ kind: "tick" }, T0 + 1);
    const status = log.status();
    expect(status.eventsWritten).toBe(0);
    expect(status.eventsDropped).toBe(2);
    expect(status.paused).toContain("size cap");
    expect(readFileSync(path.join(dir, "decisions-20261206.jsonl"), "utf8")).toBe("x".repeat(200));
  });

  it("pauses while the volume is below the free-space guard", () => {
    const log = new FileDecisionLog({ dir, minFreeBytes: Number.MAX_SAFE_INTEGER });
    log.record({ kind: "tick" }, T0);
    expect(log.status().paused).toContain("free space");
    expect(log.status().eventsWritten).toBe(0);
  });

  it("never throws when the directory cannot be created", () => {
    const blocker = path.join(dir, "file");
    writeFileSync(blocker, "x");
    const log = new FileDecisionLog({ dir: path.join(blocker, "sub") });
    expect(() => log.record({ kind: "tick" }, T0)).not.toThrow();
    expect(log.status().eventsDropped).toBe(1);
    expect(log.status().lastError).toBeTruthy();
  });

  it("reads the tail, filters by kind, skips a torn line, and refuses a path-like date", async () => {
    const log = new FileDecisionLog({ dir });
    for (let i = 0; i < 10; i += 1) log.record({ kind: i % 2 ? "tick" : "reentry", i }, T0 + i);
    appendFileSync(path.join(dir, "decisions-20261206.jsonl"), '{"kind":"tick","t":'); // crash mid-write
    const all = log.readTail("20261206", 4);
    expect(all?.events).toHaveLength(4);
    expect((all?.events.at(-1) as { i: number }).i).toBe(9);
    const reentry = log.readTail("20261206", 100, "reentry");
    expect(reentry?.events).toHaveLength(5);
    expect(log.readTail("20250101", 5)).toBeNull();
    expect(log.readTail("../etc/passwd", 5)).toBeNull();
    expect(log.filePath("../x")).toBeNull();
    const streamed = log.stream("20261206");
    expect(streamed?.bytes).toBeGreaterThan(0);
    let streamedBytes = 0;
    for await (const chunk of streamed!.stream) streamedBytes += (chunk as Buffer).length;
    expect(streamedBytes).toBe(streamed!.bytes);
    expect(log.stream("20250101")).toBeNull();
  });

  it("the null log is a no-op", () => {
    const sink: DecisionSink = new NullDecisionLog();
    sink.record({ kind: "x" }, 1);
    expect(sink.status().enabled).toBe(false);
  });
});

function clock() {
  let now = T0;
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

function px(usd: number, at: number) {
  return { usdPrice: usd, decimals: 6, liquidityUsd: 50_000, fetchedAt: at };
}

function eventsOf(kind?: string) {
  const file = path.join(dir, `decisions-${dayKey(T0)}.jsonl`);
  if (!existsSync(file)) return [];
  const rows = lines(file);
  return kind ? rows.filter((row) => row.kind === kind) : rows;
}

describe("decision log in the engine", () => {
  it("writes a tick line with SOL, price-feed status and open marks, even with no session", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = new PaperEngine({ market, now: time.now, decisions: new FileDecisionLog({ dir }), limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    await engine.tick();
    const ticks = eventsOf("tick");
    expect(ticks).toHaveLength(1);
    expect(ticks[0]).toMatchObject({
      status: "inactive",
      sol: { usd: 50, ageMs: 0 },
      price: { ok: true, status: 200 },
      scan: { ok: true, candidates: 1 },
      positions: [],
    });
  });

  it("records entry candidates with pass/fail reasons, the selection, the opened position and its context", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    market.candidates = [
      candidate(time.now()),
      { ...candidate(time.now()), mint: "Cold333", symbol: "COLD", priceChangeH1: 1 },
      { ...candidate(time.now()), mint: "Thin444", symbol: "THIN", liquidityUsd: 100 },
    ];
    const engine = new PaperEngine({ market, now: time.now, decisions: new FileDecisionLog({ dir }), limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    await engine.start();
    await engine.tick();
    const evalLine = eventsOf("entry_eval")[0] as {
      scanned: number;
      counts: Record<string, number>;
      passing: { s: string }[];
      nearMisses: { s: string; v: string }[];
    };
    expect(evalLine.scanned).toBe(3);
    expect(evalLine.counts).toEqual({ pass: 1, h1_change_below_min: 1, liquidity_below_min: 1 });
    expect(evalLine.passing.map((row) => row.s)).toEqual(["DOG"]);
    expect(evalLine.nearMisses.map((row) => `${row.s}:${row.v}`).sort()).toEqual(["COLD:h1_change_below_min", "THIN:liquidity_below_min"]);
    expect(eventsOf("entry_select")[0]).toMatchObject({ symbol: "DOG", reentry: false });
    expect(eventsOf("entry_opened")[0]).toMatchObject({
      symbol: "DOG",
      entryContext: { priceChangeH1: 10, liquidityUsd: 50_000, isReentry: false },
    });
  });

  it("records safety failures, exits and every activity line, while the 60-line activity view is unchanged", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = new PaperEngine({ market, now: time.now, decisions: new FileDecisionLog({ dir }), limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    const plain = new PaperEngine({ market: readyMarket(time.now), now: time.now, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    for (const e of [engine, plain]) {
      await e.start();
      await e.tick();
      time.add(15_000);
    }
    // Same in-memory activity with and without the file log.
    expect(engine.snapshot().activity.map((row) => row.message)).toEqual(plain.snapshot().activity.map((row) => row.message));
    expect(engine.view().activity.length).toBeLessThanOrEqual(60);
    market.priceQuote = px(0.8, time.now());
    market.sellQuote = quote(0.7, time.now());
    market.flow = { buys: 1, sells: 5 };
    await engine.tick();
    expect(eventsOf("exit_trigger")[0]).toMatchObject({ symbol: "DOG", reason: "stop_loss", markUsd: 0.8 });
    expect(eventsOf("exit")[0]).toMatchObject({ symbol: "DOG", reason: "stop_loss", legs: 1, tradePnlUsd: expect.any(Number) });
    const mirrored = eventsOf("activity").map((row) => row.message);
    for (const row of engine.snapshot().activity) expect(mirrored).toContain(row.message);
  });

  it("persists every re-entry decision with its inputs, including repeated blocks the activity log rate-limits", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = new PaperEngine({ market, now: time.now, decisions: new FileDecisionLog({ dir }), limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    await engine.start();
    await engine.tick();
    time.add(15_000);
    market.priceQuote = px(0.8, time.now());
    market.sellQuote = quote(0.7, time.now());
    market.flow = { buys: 1, sells: 5 };
    await engine.tick(); // stop-loss, then blocked on m15
    for (let i = 0; i < 3; i += 1) {
      time.add(15_000);
      market.candidates = [candidate(time.now())];
      market.priceQuote = px(0.8, time.now());
      await engine.tick();
    }
    time.add(15_000);
    market.candidates = [candidate(time.now())];
    market.priceQuote = px(0.8, time.now());
    market.buyQuote = quote(0.9, time.now());
    market.sellQuote = quote(0.87, time.now());
    market.flow = { buys: 9, sells: 3 };
    await engine.tick(); // allowed
    const rows = eventsOf("reentry") as {
      decision: string;
      code: string;
      symbol: string;
      lastStopEntryUsd: number;
      m15Buys: number;
      m15Sells: number;
      m15AgeMs: number;
    }[];
    expect(rows.filter((row) => row.decision === "blocked")).toHaveLength(4); // 1 + 3: none dropped
    expect(rows[0]).toMatchObject({ decision: "blocked", code: "flow", symbol: "DOG", m15Buys: 1, m15Sells: 5, m15AgeMs: 0 });
    expect(rows[0]?.lastStopEntryUsd).toBeCloseTo(1, 6);
    expect(rows.at(-1)).toMatchObject({ decision: "allowed", code: "ok", m15Buys: 9, m15Sells: 3 });
    // The 60-line activity log still rate-limits the blocked lines (one per 5 minutes).
    const blockedInActivity = engine.snapshot().activity.filter((row) => row.message.startsWith("re-entry blocked DOG"));
    expect(blockedInActivity).toHaveLength(1);
  });

  it("logs missing m15 data as a blocked re-entry with code data_missing", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = new PaperEngine({ market, now: time.now, decisions: new FileDecisionLog({ dir }), limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    await engine.start();
    await engine.tick();
    time.add(15_000);
    market.priceQuote = px(0.8, time.now());
    market.sellQuote = quote(0.7, time.now());
    market.flow = null;
    await engine.tick();
    expect(eventsOf("reentry")[0]).toMatchObject({ decision: "blocked", code: "data_missing", m15Buys: null });
    expect(engine.snapshot().current.positions).toHaveLength(0);
  });

  it("logs each price retry (succeeded or failed) and counts them in the diagnostics", async () => {
    const time = clock();
    const market = readyMarket(time.now);
    const engine = new PaperEngine({ market, now: time.now, decisions: new FileDecisionLog({ dir }), limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    market.priceAttempts = [
      { attempt: 1, status: 429, ok: false, delayMs: 0, ms: 80 },
      { attempt: 2, status: 429, ok: false, delayMs: 1500, ms: 90 },
      { attempt: 3, status: 200, ok: true, delayMs: 3000, ms: 120 },
    ];
    await engine.tick();
    market.priceStatus = 429;
    market.priceAttempts = [
      { attempt: 1, status: 429, ok: false, delayMs: 0, ms: 80 },
      { attempt: 2, status: 429, ok: false, delayMs: 1400, ms: 70 },
      { attempt: 3, status: 429, ok: false, delayMs: 3100, ms: 70 },
    ];
    time.add(15_000);
    await engine.tick();
    const retries = eventsOf("price_retry");
    expect(retries).toHaveLength(2);
    expect(retries[0]).toMatchObject({ ok: true, retriesSucceeded: 1, retriesFailed: 1 });
    expect(retries[1]).toMatchObject({ ok: false, status: 429, retriesSucceeded: 0, retriesFailed: 2 });
    const feed = engine.view().diagnostics?.priceFeed;
    expect(feed).toMatchObject({
      lookups: 2,
      firstAttemptFailures: 2,
      retriesAttempted: 4,
      retriesSucceeded: 1,
      retriesFailed: 3,
      lookupsFailed: 1,
      lastStatus: 429,
    });
    expect(eventsOf("tick")[1]).toMatchObject({ sol: null, price: { ok: false, status: 429 } });
  });

  it("a broken sink never changes trading", async () => {
    const throwing: DecisionSink = {
      record() {
        throw new Error("disk exploded");
      },
      status: () => new NullDecisionLog().status(),
    };
    const run = async (decisions?: DecisionSink) => {
      const time = clock();
      const market = readyMarket(time.now);
      const engine = new PaperEngine({ market, now: time.now, decisions, limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
      await engine.start();
      await engine.tick();
      time.add(15_000);
      market.priceQuote = px(0.8, time.now());
      market.sellQuote = quote(0.7, time.now());
      market.flow = { buys: 1, sells: 5 };
      await engine.tick();
      const session = engine.snapshot().current;
      return { cash: session.cashUsd, trades: session.trades.map((trade) => [trade.exitReason, trade.realizedPnlUsd]) };
    };
    expect(await run(throwing)).toEqual(await run());
  });

  it("writes a boot line with the limits in force", () => {
    const engine = new PaperEngine({ market: readyMarket(clock().now), now: clock().now, decisions: new FileDecisionLog({ dir }), limits: { maxPositionFraction: 0.2, minPositionUsd: 0.5, trailingStopFraction: 1 } });
    engine.recordBoot();
    expect(eventsOf("boot")[0]).toMatchObject({
      limits: { stopLossFraction: 0.15, takeProfitFraction: 0.3, partialTpTrigger: 0.1, partialTpFraction: 0.5, maxOpenPositions: 2 },
      shadowRemainderStopFraction: 0.05,
    });
  });
});

describe("candidateVerdicts (decision log only)", () => {
  const base = (over: Partial<Candidate>): Candidate => ({ ...candidate(1), ...over });

  it("labels each failure reason", () => {
    const rows = candidateVerdicts(
      [
        base({ mint: "ok" }),
        base({ mint: "nf", priceChangeH1: null }),
        base({ mint: "liq", liquidityUsd: LIMITS.minLiquidityUsd - 1 }),
        base({ mint: "lo", priceChangeH1: LIMITS.minSignalChangeH1Pct - 0.1 }),
        base({ mint: "hi", priceChangeH1: LIMITS.maxSignalChangeH1Pct + 0.1 }),
        base({ mint: "vol", volumeH1Usd: LIMITS.minSignalVolumeH1Usd - 1 }),
        base({ mint: "sell", buysH1: 5, sellsH1: 5 }),
        base({ mint: "held" }),
      ],
      LIMITS,
      new Set(["held"]),
    );
    expect(Object.fromEntries(rows.map((row) => [row.mint, row.verdict]))).toEqual({
      ok: "pass",
      nf: "fields_missing",
      liq: "liquidity_below_min",
      lo: "h1_change_below_min",
      hi: "h1_change_above_max",
      vol: "volume_below_min",
      sell: "buy_sell_ratio_below_min",
      held: "excluded_held_or_safety_fail",
    });
  });

  it("agrees with selectCandidate: the best passing row is the selected candidate, for many random sets", () => {
    let seed = 12345;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let round = 0; round < 300; round += 1) {
      const rows: Candidate[] = Array.from({ length: 1 + Math.floor(rnd() * 8) }, (_, i) => ({
        ...candidate(1),
        mint: `M${i}`,
        symbol: `S${i}`,
        priceChangeH1: rnd() < 0.1 ? null : rnd() * 40 - 5,
        liquidityUsd: rnd() < 0.2 ? 5_000 : 20_000 + rnd() * 80_000,
        volumeH1Usd: rnd() < 0.3 ? 1_000 : 25_000,
        buysH1: Math.floor(rnd() * 100),
        sellsH1: Math.floor(rnd() * 100),
      }));
      const exclude = new Set(rnd() < 0.3 ? ["M0"] : []);
      const verdicts = candidateVerdicts(rows, LIMITS, exclude).filter((row) => row.verdict === "pass");
      const selected = selectCandidate(rows, LIMITS, exclude);
      if (verdicts.length === 0) expect(selected.ok).toBe(false);
      else {
        const best = Math.max(...verdicts.map((row) => row.priceChangeH1 as number));
        expect(selected.ok && selected.candidate.priceChangeH1).toBe(best);
      }
    }
  });
});

const A = "AAAA1111111111111111111111111111111111111111";
const B = "BBBB2222222222222222222222222222222222222222";

function priceRow(usd: number) {
  return { usdPrice: usd, decimals: 6, liquidity: 1000, blockId: 1 };
}
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("longer jittered 5xx backoff (429 is never retried) (LiveMarket.prices)", () => {
  const quiet = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);

  it("retries twice with about 1.5 s then 3 s, and reports whether each retry worked", async () => {
    const warn = quiet();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({}, 503))
      .mockResolvedValueOnce(json({}, 503))
      .mockResolvedValueOnce(json({ [A]: priceRow(0.5) }));
    vi.stubGlobal("fetch", fetchMock);
    const waits: number[] = [];
    const batch = await new LiveMarket({ random: () => 0.5, sleep: async (ms) => void waits.push(ms) }).prices([A]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([1500, 3000]);
    expect(batch).toMatchObject({ ok: true, retried: true, status: 200 });
    expect(batch.attempts?.map((row) => [row.attempt, row.status, row.ok, row.delayMs])).toEqual([
      [1, 503, false, 0],
      [2, 503, false, 1500],
      [3, 200, true, 3000],
    ]);
    expect(batch.prices.get(A)?.usdPrice).toBe(0.5);
    const text = warn.mock.calls.map((call) => String(call[0]));
    expect(text.some((line) => line.includes("retry 1 failed: 503"))).toBe(true);
    expect(text.some((line) => line.includes("retry 2 succeeded"))).toBe(true);
  });

  it("jitters each wait by at most +/-25%", async () => {
    quiet();
    vi.stubGlobal("fetch", vi.fn(async () => json({}, 503)));
    for (const [random, first, second] of [
      [0, 1125, 2250],
      [1, 1875, 3750],
    ] as const) {
      const waits: number[] = [];
      await new LiveMarket({ random: () => random, sleep: async (ms) => void waits.push(ms), budgetMs: 60_000 }).prices([A]);
      expect(waits).toEqual([first, second]);
    }
  });

  it("gives up after the last retry and keeps the status", async () => {
    const warn = quiet();
    const fetchMock = vi.fn(async () => json({}, 503));
    vi.stubGlobal("fetch", fetchMock);
    const batch = await new LiveMarket({ random: () => 0.5, sleep: async () => undefined }).prices([SOL_MINT, A]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(batch).toMatchObject({ ok: false, status: 503, retried: true });
    expect(batch.attempts).toHaveLength(3);
    expect(batch.prices.size).toBe(0);
    expect(warn.mock.calls.some((call) => String(call[0]).includes("failed: 503") && String(call[0]).includes("3 attempt"))).toBe(true);
  });

  it("never runs past its budget: a retry that would not fit inside it is skipped", async () => {
    const warn = quiet();
    let now = 0;
    const fetchMock = vi.fn(async () => {
      now += 400; // each HTTP attempt takes 400 ms
      return json({}, 503);
    });
    vi.stubGlobal("fetch", fetchMock);
    const waits: number[] = [];
    const batch = await new LiveMarket({
      random: () => 0.5,
      clock: () => now,
      sleep: async (ms) => {
        waits.push(ms);
        now += ms;
      },
      budgetMs: 10_000,
    }).prices([A]);
    // 400 + 1500 + 400 = 2300 ms used; the 3 s wait would need 2300 + 3000 + 1500 > ... fits, so it runs: 5300 + 400 = 5700.
    expect(waits).toEqual([1500, 3000]);
    expect(now).toBeLessThanOrEqual(10_000);
    expect(batch.attempts).toHaveLength(3);
    // With a 5 s budget the second retry no longer fits and is skipped.
    now = 0;
    fetchMock.mockClear();
    waits.length = 0;
    const tight = await new LiveMarket({
      random: () => 0.5,
      clock: () => now,
      sleep: async (ms) => {
        waits.push(ms);
        now += ms;
      },
      budgetMs: 5_000,
    }).prices([A]);
    expect(waits).toEqual([1500]);
    expect(tight.attempts).toHaveLength(2);
    expect(now).toBeLessThanOrEqual(5_000);
    expect(warn.mock.calls.some((call) => String(call[0]).includes("retry 2 skipped"))).toBe(true);
  });

  it("the default schedule fits well inside the 15 s tick", () => {
    // worst case: 8 s first call is capped by the 10 s budget; waits 1.5*1.25 + 3*1.25 = 5.6 s max.
    expect(1500 * 1.25 + 3000 * 1.25).toBeLessThan(LIMITS.tickMs);
  });

  it("does not retry a 404 or a network failure, and stops when aborted", async () => {
    quiet();
    const notFound = vi.fn(async () => json({}, 404));
    vi.stubGlobal("fetch", notFound);
    expect((await new LiveMarket({ sleep: async () => undefined }).prices([B])).attempts).toHaveLength(1);
    const controller = new AbortController();
    const fetch503 = vi.fn(async () => {
      controller.abort();
      return json({}, 503);
    });
    vi.stubGlobal("fetch", fetch503);
    await new LiveMarket({ sleep: async () => undefined }).prices([B], controller.signal);
    expect(fetch503).toHaveBeenCalledTimes(1);
  });

  it("has no hidden extra attempt when the first call works", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ [A]: priceRow(1) })));
    const batch = await new LiveMarket().prices([A]);
    expect(batch.retried).toBe(false);
    expect(batch.attempts).toHaveLength(1);
  });
});

