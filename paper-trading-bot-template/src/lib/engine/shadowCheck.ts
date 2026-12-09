import { PARTIAL_TP_TRIGGER, SHADOW5S } from "@/lib/config";

/**
 * Shadow 5-second price checks (measurement only).
 *
 * While a position is open and its real 15 s mark is near a trigger level,
 * the shadow loop fetches one extra batched Jupiter price every 5 s and
 * records when a level would first have been crossed. It never places,
 * sizes, or closes anything: the evidence feeds a later Ronde decision on
 * whether real 5 s checks improve exit timing. Adoption rule (registered
 * before data collection): real 5 s checks only if >=10 informative shadow
 * triggers, median and total counterfactual delta > 0 after impact costs,
 * and S-4 passes; otherwise the 5 s spacing is dropped and shadow turns off.
 */
export type ShadowLevelName = "stop_loss" | "partial_tp" | "take_profit";

export type ShadowLevel = { level: ShadowLevelName; priceUsd: number };

export type ShadowPositionView = {
  entryPriceUsd: number;
  stopPriceUsd: number;
  takeProfitPriceUsd: number;
  partialTaken?: boolean;
};

export function shadowLevels(position: ShadowPositionView): ShadowLevel[] {
  const levels: ShadowLevel[] = [
    { level: "stop_loss", priceUsd: position.stopPriceUsd },
    { level: "take_profit", priceUsd: position.takeProfitPriceUsd },
  ];
  if (position.partialTaken !== true) {
    levels.push({ level: "partial_tp", priceUsd: position.entryPriceUsd * (1 + PARTIAL_TP_TRIGGER) });
  }
  return levels.filter((l) => l.priceUsd > 0);
}

function nearestDistance(markUsd: number, levels: ShadowLevel[]): number {
  let best = Number.POSITIVE_INFINITY;
  for (const l of levels) best = Math.min(best, Math.abs(markUsd - l.priceUsd));
  return best;
}

/**
 * Shadow runs only near a decision: the real mark is within
 * `proximityFraction` of a trigger level, or it moved toward the nearest
 * level by at least `moveFraction` since the previous real mark.
 */
export function proximityGate(
  markUsd: number,
  prevMarkUsd: number | null,
  levels: ShadowLevel[],
  proximityFraction: number = SHADOW5S.proximityFraction,
  moveFraction: number = SHADOW5S.moveFraction,
): boolean {
  if (!(markUsd > 0) || levels.length === 0) return false;
  const dist = nearestDistance(markUsd, levels);
  if (dist / markUsd <= proximityFraction) return true;
  if (prevMarkUsd != null && prevMarkUsd > 0) {
    const prevDist = nearestDistance(prevMarkUsd, levels);
    if (dist < prevDist && (prevDist - dist) / markUsd >= moveFraction) return true;
  }
  return false;
}

/** First crossed level at this shadow mark, in real-exit precedence order. */
export function evaluateShadowTrigger(markUsd: number, levels: ShadowLevel[]): ShadowLevel | null {
  if (!(markUsd > 0)) return null;
  for (const name of ["stop_loss", "take_profit", "partial_tp"] as const) {
    const l = levels.find((x) => x.level === name);
    if (!l) continue;
    if (name === "stop_loss" && markUsd <= l.priceUsd) return l;
    if (name !== "stop_loss" && markUsd >= l.priceUsd) return l;
  }
  return null;
}
