import { describe, expect, it } from "vitest";
import { LIMITS, TOKEN_PROGRAM } from "@/lib/config";
import { checksFromMintAccount, checksFromRugcheck, parseMintAuthorities } from "@/lib/analysis/safety";
import { selectCandidate } from "@/lib/analysis/strategy";
import { executionAccurateBacktest, replayCandleSession, type Candle } from "@/lib/backtest/replay";
import { candidate } from "./helpers";

function mintBytes(mintRevoked: boolean, freezeRevoked: boolean): string {
  const buffer = Buffer.alloc(82);
  buffer.writeUInt32LE(mintRevoked ? 0 : 1, 0);
  buffer.writeUInt32LE(freezeRevoked ? 0 : 1, 46);
  return buffer.toString("base64");
}

describe("safety parsing", () => {
  it("treats only a zero authority option as revoked", () => {
    expect(parseMintAuthorities(mintBytes(true, true))).toEqual({ mintRevoked: true, freezeRevoked: true });
    expect(parseMintAuthorities(mintBytes(false, true))?.mintRevoked).toBe(false);
    const checks = checksFromMintAccount(true, { owner: TOKEN_PROGRAM, dataBase64: mintBytes(true, false) });
    expect(checks.find((check) => check.name === "freeze_authority_revoked")?.status).toBe("fail");
    const down = checksFromMintAccount(false, null);
    expect(down.every((check) => check.status === "unverified")).toBe(true);
    expect(down[0]?.detail).toContain("no data");
  });

  it("fails closed when rugcheck fields are missing and when danger is present", () => {
    const missing = checksFromRugcheck({ full: null, summary: null });
    expect(missing.every((check) => check.status === "unverified")).toBe(true);
    const danger = checksFromRugcheck({
      summary: { lpLockedPct: 95, risks: [{ name: "Creator history", level: "danger" }] },
      full: {
        topHolders: [{ pct: 4 }],
        transferFee: { pct: 0 },
        rugged: false,
      },
    });
    expect(danger.find((check) => check.name === "rugcheck_danger")?.status).toBe("fail");
    expect(danger.find((check) => check.name === "holder_concentration")?.status).toBe("pass");
  });
});

describe("strategy boundary", () => {
  it("returns a candidate and not an order", () => {
    const picked = selectCandidate([candidate(1)]);
    expect(picked.ok).toBe(true);
    if (!picked.ok) return;
    expect(Object.keys(picked)).toEqual(["ok", "candidate"]);
    expect(picked.candidate.symbol).toBe("DOG");
    const quiet = selectCandidate([{ ...candidate(1), priceChangeH1: 0 }]);
    expect(quiet.ok).toBe(false);
    const missing = selectCandidate([{ ...candidate(1), buysH1: null }]);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.message).toContain("no data");
  });
});

describe("backtest honesty", () => {
  it("refuses execution-accurate fills without historical quotes", () => {
    const report = executionAccurateBacktest();
    expect(report.tradeCount).toBe(0);
    expect(report.evUsd).toBeNull();
    expect(report.winRate).toBeNull();
    expect(report.maxDrawdown).toBeNull();
    expect(report.reason.toLowerCase()).toContain("jupiter");
  });

  it("replays stop, take-profit, and position size on candle closes", () => {
    const start = 1_700_000_000;
    const sol = (t: number): Candle => ({ t, open: 50, high: 51, low: 49, close: 50, volumeUsd: 1_000_000 });
    const entry: Candle = { t: start, open: 1, high: 1.12, low: 0.99, close: 1.1, volumeUsd: 50_000 };
    const stopped: Candle = { t: start + 3600, open: 0.9, high: 0.92, low: 0.8, close: 0.88, volumeUsd: 10_000 };
    const stopReplay = replayCandleSession({
      candles: [entry, stopped],
      solCandles: [sol(start), sol(start + 3600)],
    });
    expect(stopReplay.tradeCount).toBe(1);
    expect(stopReplay.trades[0]?.reason).toBe("stop_loss");
    expect(stopReplay.trades[0]?.notionalUsd).toBeLessThanOrEqual(LIMITS.startingCashUsd * LIMITS.maxPositionFraction);
    expect(stopReplay.safetyFilters).toContain("not applied");
    const entryPrice = 1.1 * (1 + LIMITS.maxSlippageBps / 10_000);
    const stopPrice = entryPrice * (1 - LIMITS.stopLossFraction);
    expect(stopReplay.trades[0]?.exitPriceUsd).toBeCloseTo(0.9 * (1 - LIMITS.maxSlippageBps / 10_000), 6);
    expect(stopPrice).toBeGreaterThan(0.9);

    const rallied: Candle = { t: start + 3600, open: 1.12, high: 1.6, low: 1.11, close: 1.5, volumeUsd: 10_000 };
    const profit = replayCandleSession({
      candles: [entry, rallied],
      solCandles: [sol(start), sol(start + 3600)],
    });
    expect(profit.trades[0]?.reason).toBe("take_profit");

    const both: Candle = { t: start + 3600, open: 1.12, high: 2, low: 0.5, close: 1.2, volumeUsd: 10_000 };
    const adverse = replayCandleSession({
      candles: [entry, both],
      solCandles: [sol(start), sol(start + 3600)],
    });
    expect(adverse.trades[0]?.reason).toBe("stop_loss");
    expect(adverse.trades[0]?.exitPriceUsd).toBeCloseTo(stopPrice * (1 - LIMITS.maxSlippageBps / 10_000), 6);

    const noSol = replayCandleSession({ candles: [entry, stopped], solCandles: [] });
    expect(noSol.tradeCount).toBe(0);
    expect(noSol.skipsNoData).toBeGreaterThan(0);
  });
});
