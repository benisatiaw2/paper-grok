import { describe, expect, it } from "vitest";
import { FORMULAS, confidenceScore, expectedValue, readinessMet, readinessScore, winRate } from "@/lib/metrics";

describe("metrics", () => {
  it("keeps confidence under 80 before 60 closed paper positions", () => {
    expect(confidenceScore(0, 0)).toBe(0);
    expect(confidenceScore(59, 59)).toBeLessThanOrEqual(79);
    expect(confidenceScore(59, 59)).toBeLessThan(80);
    expect(confidenceScore(60, 60)).toBeGreaterThanOrEqual(80);
    expect(FORMULAS.confidence).toContain("60");
    expect(FORMULAS.confidence).toContain("79");
    expect(FORMULAS.readiness).toContain("0.30");
    expect(FORMULAS.ev).toContain("realized P&L");
  });

  it("reports null win rate and EV when nothing has closed", () => {
    expect(winRate([])).toBeNull();
    expect(expectedValue([])).toBeNull();
    expect(winRate([1, -2, 0.1])).toBeCloseTo(2 / 3);
    expect(expectedValue([1, -2, 0.5])).toBeCloseTo(-0.5 / 3);
  });

  it("computes readiness from data coverage, not from profit", () => {
    const now = 10_000_000;
    expect(
      readinessScore({
        lastFetchAt: now,
        now,
        safetyAttempted: 2,
        safetyCompleted: 2,
        liquidityVerified: true,
        jupiterReachable: true,
      }),
    ).toBe(100);
    expect(
      readinessScore({
        lastFetchAt: null,
        now,
        safetyAttempted: 0,
        safetyCompleted: 0,
        liquidityVerified: false,
        jupiterReachable: false,
      }),
    ).toBeNull();
  });

  it("reports null readiness when no safety check was attempted, whatever else is healthy", () => {
    const now = 10_000_000;
    expect(
      readinessScore({
        lastFetchAt: now,
        now,
        safetyAttempted: 0,
        safetyCompleted: 0,
        liquidityVerified: true,
        jupiterReachable: true,
      }),
    ).toBeNull();
  });

  it("keeps the same score as before once checks were attempted (formula unchanged)", () => {
    const now = 10_000_000;
    // freshness 1, safety 0.5, liquidity 1, jupiter 1 -> 100 * (0.3 + 0.15 + 0.2 + 0.2) = 85
    expect(
      readinessScore({ lastFetchAt: now, now, safetyAttempted: 4, safetyCompleted: 2, liquidityVerified: true, jupiterReachable: true }),
    ).toBe(85);
    // attempted but none completed: safety part is 0 (not null), 100 * (0.3 + 0 + 0.2 + 0.2) = 70
    expect(
      readinessScore({ lastFetchAt: now, now, safetyAttempted: 3, safetyCompleted: 0, liquidityVerified: true, jupiterReachable: true }),
    ).toBe(70);
    // freshness is linear between 20 s and 120 s: 70 s old -> 0.5
    expect(
      readinessScore({ lastFetchAt: now - 70_000, now, safetyAttempted: 1, safetyCompleted: 1, liquidityVerified: false, jupiterReachable: false }),
    ).toBe(45);
  });

  it("the readiness gate fails closed on null and on non-numbers", () => {
    expect(readinessMet(null, 0)).toBe(false);
    expect(readinessMet(undefined, 0)).toBe(false);
    expect(readinessMet(Number.NaN, 0)).toBe(false);
    expect(readinessMet(79.9, 80)).toBe(false);
    expect(readinessMet(80, 80)).toBe(true);
  });
});
