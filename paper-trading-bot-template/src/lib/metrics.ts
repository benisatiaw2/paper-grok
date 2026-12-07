import { LIMITS } from "@/lib/config";

export const FORMULAS = {
  winRate:
    "Win rate = wins / closed paper trades. A win is a closed trade with realized P&L > 0. The value is null when there are no closed trades.",
  ev: "Expected value per trade (EV) = sum(realized P&L in USD) / closed paper trades. Null when there are no closed trades. This is the mean result of trades already closed, not a forecast.",
  readiness:
    "Readiness = 100 * (0.30 * freshness + 0.30 * safetyCoverage + 0.20 * liquidityOk + 0.20 * jupiterOk). Freshness is 1 when the newest successful market fetch is at most 20 seconds old, 0 when the fetch is missing or at least 120 seconds old, and linear between those ages. safetyCoverage is the fraction of tokens evaluated on this tick whose required safety checks all returned a verified pass or a verified fail. An unverified check does not count as completed. This is coverage of checks, not a pass rate and not a profit probability. liquidityOk is 1 when at least one scanned pool published liquidity at or above the minimum. jupiterOk is 1 when the Jupiter price or quote endpoint responded on this tick. When no safety check was attempted on the last tick, readiness is null (no data): it is not 0 and it is not a partial score, and a readiness gate treats null as not met.",
  confidence:
    "If closed paper trades n = 0, confidence = 0. Otherwise smoothedWin = (wins + 8) / (n + 16), which is a Beta(8, 8) prior centered at 50%. sample = min(n / 60, 1). raw = 100 * sample * smoothedWin. If n < 60, confidence = min(raw, 79). If n >= 60, confidence = min(raw, 100). The result is rounded to one decimal place. Confidence cannot reach 80 with fewer than 60 closed paper positions. Backtests are not included.",
} as const;

export function winRate(pnls: number[]): number | null {
  if (pnls.length === 0) return null;
  return pnls.filter((pnl) => pnl > 0).length / pnls.length;
}

export function expectedValue(pnls: number[]): number | null {
  if (pnls.length === 0) return null;
  return pnls.reduce((sum, pnl) => sum + pnl, 0) / pnls.length;
}

export function confidenceScore(wins: number, closed: number): number {
  if (closed <= 0 || wins < 0) return 0;
  const smoothed = (wins + LIMITS.confidencePrior) / (closed + LIMITS.confidencePrior * 2);
  const sample = Math.min(closed / LIMITS.confidenceSampleTrades, 1);
  const raw = 100 * sample * smoothed;
  const capped =
    closed < LIMITS.confidenceSampleTrades
      ? Math.min(raw, LIMITS.confidenceCapBeforeSample)
      : Math.min(raw, 100);
  return Math.round(capped * 10) / 10;
}

/**
 * Readiness score, or null when no safety check was attempted in the measurement window (the
 * last tick). With zero attempts the safety part has no data, so the number would be made up:
 * it is reported as null ("tidak ada data"), not 0 and not a partial score. When there are
 * attempts, the formula, weights and thresholds are exactly as before.
 */
export function readinessScore(input: {
  lastFetchAt: number | null;
  now: number;
  safetyAttempted: number;
  safetyCompleted: number;
  liquidityVerified: boolean;
  jupiterReachable: boolean;
}): number | null {
  if (!(input.safetyAttempted > 0)) return null;
  const age = input.lastFetchAt == null ? Number.POSITIVE_INFINITY : input.now - input.lastFetchAt;
  let freshness = 0;
  if (age <= 20_000) freshness = 1;
  else if (age < 120_000) freshness = 1 - (age - 20_000) / 100_000;
  const safety = Math.min(1, input.safetyCompleted / input.safetyAttempted);
  const liquidity = input.liquidityVerified ? 1 : 0;
  const jupiter = input.jupiterReachable ? 1 : 0;
  const raw = 100 * (0.3 * freshness + 0.3 * safety + 0.2 * liquidity + 0.2 * jupiter);
  return Math.round(raw * 10) / 10;
}

export function maxDrawdownFraction(equityCurve: number[]): number | null {
  if (equityCurve.length === 0) return null;
  let peak = equityCurve[0] ?? 0;
  let maxDd = 0;
  for (const value of equityCurve) {
    if (value > peak) peak = value;
    if (peak > 0) maxDd = Math.max(maxDd, (peak - value) / peak);
  }
  return maxDd;
}

/**
 * Readiness gate for any future real-money step (none exists: LIVE_EXECUTION_IMPLEMENTED is false).
 * Fails closed: null (no data) or a non-finite value is never "met".
 */
export function readinessMet(readiness: number | null | undefined, minimum: number): boolean {
  if (readiness == null || !Number.isFinite(readiness)) return false;
  return readiness >= minimum;
}
