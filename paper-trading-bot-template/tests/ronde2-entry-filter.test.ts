import { describe, expect, it } from "vitest";
import { LIMITS, SHADOW5S } from "@/lib/config";
import { candidateVerdicts, selectCandidate } from "@/lib/analysis/strategy";
import { candidate } from "./helpers";

// Ronde 2 (Dec 9 2026): single variable vs Ronde 1 — entry requires h1
// buys/sells ratio >= 1.5 (was buys > sells). Trailing 10% after partial TP,
// sizing 10%, and shadow 5 s polling OFF are retained Ronde 1 configuration.

describe("ronde 2 config", () => {
  it("requires h1 buys/sells >= 1.5 and keeps ronde 1 sizing/trailing", () => {
    expect(LIMITS.minBuySellRatioH1).toBe(1.5);
    expect(LIMITS.maxPositionFraction).toBe(0.1);
    expect(LIMITS.minPositionUsd).toBe(0.25);
    expect(LIMITS.trailingStopFraction).toBe(0.1);
  });

  it("rebases chain gates to the ronde 2 evidence count (52 lifetime)", () => {
    expect(LIMITS.chainGateTrades).toBe(82);
    expect(LIMITS.chainCompleteTrades).toBe(112);
  });

  it("keeps shadow 5s polling off (S-4 failed twice)", () => {
    expect(SHADOW5S.enabled).toBe(false);
  });
});

describe("ronde 2 entry filter (h1 buys/sells >= 1.5)", () => {
  const at = (buys: number | null, sells: number | null) => ({
    ...candidate(1_000_000),
    buysH1: buys,
    sellsH1: sells,
  });

  it("passes at exactly 1.5 and above", () => {
    expect(selectCandidate([at(30, 20)]).ok).toBe(true); // ratio 1.5
    expect(selectCandidate([at(100, 40)]).ok).toBe(true); // ratio 2.5
    expect(candidateVerdicts([at(30, 20)])[0]?.verdict).toBe("pass");
  });

  it("rejects ratios below 1.5 even when buys > sells", () => {
    expect(selectCandidate([at(29, 20)]).ok).toBe(false); // ratio 1.45
    expect(selectCandidate([at(21, 20)]).ok).toBe(false); // ratio 1.05, template would pass
    expect(selectCandidate([at(20, 20)]).ok).toBe(false); // ratio 1.0
    expect(candidateVerdicts([at(29, 20)])[0]?.verdict).toBe("buy_sell_ratio_below_min");
  });

  it("fails closed when buys/sells data is missing", () => {
    expect(selectCandidate([at(null, 20)]).ok).toBe(false);
    expect(selectCandidate([at(30, null)]).ok).toBe(false);
    expect(selectCandidate([at(null, null)]).ok).toBe(false);
    expect(candidateVerdicts([at(null, 20)])[0]?.verdict).toBe("fields_missing");
  });

  it("handles zero sells: buys-only passes, no flow fails", () => {
    expect(selectCandidate([at(10, 0)]).ok).toBe(true);
    expect(selectCandidate([at(0, 0)]).ok).toBe(false);
    expect(selectCandidate([at(0, 5)]).ok).toBe(false);
  });

  it("skips a below-ratio candidate in favor of a passing one", () => {
    const weak = { ...at(21, 20), mint: "Weak111", priceChangeH1: 24 };
    const strong = { ...at(60, 20), mint: "Strong111", priceChangeH1: 5 };
    const selection = selectCandidate([weak, strong]);
    expect(selection.ok).toBe(true);
    if (selection.ok) expect(selection.candidate.mint).toBe("Strong111");
  });
});
