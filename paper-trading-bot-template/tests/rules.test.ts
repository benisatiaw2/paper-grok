import { describe, expect, it } from "vitest";
import { LIMITS } from "@/lib/config";
import { buildPosition } from "@/lib/execution/paper";
import {
  activeGoal,
  confirmGoal,
  evaluateEntry,
  evaluateExit,
  sessionStopTrigger,
  simulationFromQuotes,
  stageGoal,
  startingCash,
} from "@/lib/execution/rules";
import { quote, validEntry } from "./helpers";

describe("execution risk rules", () => {
  it("approves a clean entry and ignores an analysis stop of zero", () => {
    const decision = evaluateEntry(validEntry({ analysisSuggestedStop: 0 }));
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.stopLossFraction).toBe(LIMITS.stopLossFraction);
    expect(decision.stopLossFraction).toBeGreaterThan(0);
    expect(decision.takeProfitFraction).toBe(LIMITS.takeProfitFraction);
    expect(decision.notionalUsd).toBe(1);
  });

  it("rejects a quote larger than the position cap", () => {
    const decision = evaluateEntry(
      validEntry({
        quote: { ...validEntry().quote!, swapUsdValue: 1.5 },
      }),
    );
    expect(decision.ok).toBe(false);
    if (decision.ok) return;
    expect(decision.code).toBe("position_limit");
  });

  it("rejects a second open slot past the maximum", () => {
    const decision = evaluateEntry(validEntry({ openPositions: LIMITS.maxOpenPositions }));
    expect(decision.ok).toBe(false);
    if (decision.ok) return;
    expect(decision.code).toBe("position_limit");
  });

  it("rejects size below the minimum after the cap", () => {
    const decision = evaluateEntry(validEntry({ equityUsd: 1, cashUsd: 1, requestedNotionalUsd: 0.2, quote: { ...validEntry().quote!, swapUsdValue: 0.2 } }));
    expect(decision.ok).toBe(false);
    if (decision.ok) return;
    expect(decision.code).toBe("below_minimum");
  });

  it("rejects price impact above the cap and allows the cap itself", () => {
    const above = evaluateEntry(validEntry({ quote: { ...validEntry().quote!, priceImpactFraction: 0.03001 } }));
    const atCap = evaluateEntry(validEntry({ quote: { ...validEntry().quote!, priceImpactFraction: 0.03 } }));
    expect(above.ok).toBe(false);
    if (!above.ok) expect(above.code).toBe("price_impact");
    expect(atCap.ok).toBe(true);
  });

  it("rejects slippage above the cap", () => {
    const bps = evaluateEntry(validEntry({ quote: { ...validEntry().quote!, slippageBps: 151 } }));
    const threshold = evaluateEntry(
      validEntry({ quote: { ...validEntry().quote!, otherAmountThreshold: "980000" } }),
    );
    expect(bps.ok).toBe(false);
    expect(threshold.ok).toBe(false);
    if (!bps.ok) expect(bps.code).toBe("slippage");
    if (!threshold.ok) expect(threshold.code).toBe("slippage");
  });

  it("aborts when simulation fails", () => {
    const decision = evaluateEntry(validEntry({ simulationOk: false, simulationDetail: "simulation failed: quote divergence above slippage cap" }));
    expect(decision.ok).toBe(false);
    if (decision.ok) return;
    expect(decision.code).toBe("simulation_failed");
    expect(decision.message).toContain("simulation failed");
  });

  it("logs no data for a missing or stale quote and for an unverified safety check", () => {
    const missing = evaluateEntry(validEntry({ quote: null }));
    const stale = evaluateEntry(validEntry({ quote: { ...validEntry().quote!, fetchedAt: 1 } }));
    const safety = validEntry().safety.map((check) =>
      check.name === "lp_status" ? { ...check, status: "unverified" as const } : check,
    );
    const unverified = evaluateEntry(validEntry({ safety }));
    expect(missing.ok).toBe(false);
    expect(stale.ok).toBe(false);
    expect(unverified.ok).toBe(false);
    if (!missing.ok) expect(missing.message).toContain("no data");
    if (!stale.ok) expect(stale.message).toContain("no data");
    if (!unverified.ok) expect(unverified.message).toContain("no data");
  });

  it("fails closed when a required safety check failed", () => {
    const safety = validEntry().safety.map((check) =>
      check.name === "holder_concentration" ? { ...check, status: "fail" as const } : check,
    );
    const decision = evaluateEntry(validEntry({ safety }));
    expect(decision.ok).toBe(false);
    if (decision.ok) return;
    expect(decision.code).toBe("safety");
    expect(decision.message).toContain("holder_concentration");
  });

  it("does not sell outside an approved session, even through the stop", () => {
    const decision = evaluateExit({
      mode: "blocked",
      stopPriceUsd: 0.85,
      takeProfitPriceUsd: 1.3,
      markUsd: 0.5,
      markAt: 1_000_000,
      now: 1_000_000,
      maxQuoteAgeMs: 20_000,
    });
    expect(decision.exit).toBe(false);
    if (decision.exit) return;
    expect(decision.code).toBe("outside_session");
  });

  it("fires stop-loss and take-profit only on a fresh mark inside a session", () => {
    const stop = evaluateExit({
      mode: "manage",
      stopPriceUsd: 0.85,
      takeProfitPriceUsd: 1.3,
      markUsd: 0.85,
      markAt: 1_000_000,
      now: 1_000_000,
      maxQuoteAgeMs: 20_000,
    });
    const profit = evaluateExit({
      mode: "manage",
      stopPriceUsd: 0.85,
      takeProfitPriceUsd: 1.3,
      markUsd: 1.3,
      markAt: 1_000_000,
      now: 1_000_000,
      maxQuoteAgeMs: 20_000,
    });
    const stale = evaluateExit({
      mode: "manage",
      stopPriceUsd: 0.85,
      takeProfitPriceUsd: 1.3,
      markUsd: 0.5,
      markAt: 1,
      now: 1_000_000,
      maxQuoteAgeMs: 20_000,
    });
    expect(stop).toEqual({ exit: true, reason: "stop_loss" });
    expect(profit).toEqual({ exit: true, reason: "take_profit" });
    expect(stale.exit).toBe(false);
    if (!stale.exit) expect(stale.message).toContain("no data");
  });

  it("refuses a position without a stop", () => {
    expect(() =>
      buildPosition({
        id: "pos",
        mint: "Mint111",
        symbol: "DOG",
        tokenRaw: "1000000",
        decimals: 6,
        entryNotionalUsd: 1,
        entryFeeUsd: 0,
        stopLossFraction: 0,
        takeProfitFraction: 0.3,
        openedAt: 1,
        priceImpactFraction: 0,
        routeLabel: "test",
        source: "dexscreener",
      }),
    ).toThrow(/stop_loss_required/);
  });

  it("fails simulation when the second quote diverges or the sell quote is missing", () => {
    const buy = quote(1, 1);
    const diverged = { ...buy, outAmount: "800000" };
    expect(simulationFromQuotes(buy, diverged, { ...buy, swapUsdValue: 0.97 }).ok).toBe(false);
    const missing = simulationFromQuotes(buy, buy, null);
    expect(missing.ok).toBe(false);
    expect(missing.message).toContain("no data");
  });
});

describe("session stop rules and goal confirmation", () => {
  const base = {
    now: 10_000,
    startedAt: 0,
    sessionMs: 12 * 60 * 60 * 1000,
    equityUsd: 5 as number | null,
    goalUsd: 10_005,
    cashUsd: 5,
    openPositions: 0,
    minPositionUsd: 0.5,
    kill: false,
    takeProfitNow: false,
  };

  it("stops on the first matching condition, with kill ahead of the goal", () => {
    expect(sessionStopTrigger({ ...base, kill: true, cashUsd: 20_000 })).toBe("kill_switch");
    expect(sessionStopTrigger({ ...base, takeProfitNow: true })).toBe("take_profit_now");
    expect(sessionStopTrigger({ ...base, now: base.sessionMs })).toBe("session_time");
    expect(sessionStopTrigger({ ...base, now: base.sessionMs - 1 })).toBeNull();
    expect(sessionStopTrigger({ ...base, cashUsd: 10_005, equityUsd: null })).toBe("session_goal");
    expect(sessionStopTrigger({ ...base, cashUsd: 4, equityUsd: 10_005 })).toBe("session_goal");
    expect(sessionStopTrigger({ ...base, cashUsd: 4, equityUsd: null, goalUsd: 10 })).toBeNull();
    expect(sessionStopTrigger({ ...base, cashUsd: 0.49 })).toBe("insufficient_capital");
    expect(sessionStopTrigger({ ...base, cashUsd: 0.5 })).toBeNull();
    expect(sessionStopTrigger({ ...base, cashUsd: 0.49, openPositions: 1 })).toBeNull();
  });

  it("carries ending cash only when it is above $5", () => {
    expect(startingCash(null)).toBe(5);
    expect(startingCash(5)).toBe(5);
    expect(startingCash(5.01)).toBe(5.01);
    expect(startingCash(4.99)).toBe(5);
    expect(startingCash(Number.NaN)).toBe(5);
  });

  it("does not use a staged goal until it is confirmed", () => {
    const staged = stageGoal(20, 10_005);
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    expect(activeGoal(10_005, staged.pending)).toBe(10_005);
    expect(confirmGoal(null).ok).toBe(false);
    const confirmed = confirmGoal(staged.pending);
    expect(confirmed).toEqual({ ok: true, goal: 20 });
    expect(stageGoal(-1, 10_005).ok).toBe(false);
    expect(stageGoal(Number.NaN, 10_005).ok).toBe(false);
  });
});
