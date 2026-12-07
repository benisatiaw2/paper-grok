import { LIMITS, REQUIRED_SAFETY, type Limits } from "@/lib/config";
import type { JupiterQuote, SafetyCheck, StopReason } from "@/lib/domain";

/**
 * Execution rules. Analysis can propose a mint. It cannot waive these checks,
 * choose a larger size, or remove the stop-loss.
 */

export type EntryFacts = {
  now: number;
  cashUsd: number;
  equityUsd: number;
  openPositions: number;
  heldMints: string[];
  mint: string;
  requestedNotionalUsd: number;
  feeUsd: number;
  liquidityUsd: number | null;
  safety: SafetyCheck[];
  signalReady: boolean;
  quote: (JupiterQuote & { decimals: number }) | null;
  simulationOk: boolean;
  simulationDetail: string;
  /** Ignored. Present so a test can prove analysis cannot set the stop. */
  analysisSuggestedStop?: number;
};

export type EntryDecision =
  | {
      ok: true;
      notionalUsd: number;
      stopLossFraction: number;
      takeProfitFraction: number;
    }
  | { ok: false; code: string; message: string };

export type ExitDecision =
  | { exit: false; code: "outside_session" | "no_data" | "hold"; message: string }
  | { exit: true; reason: "stop_loss" | "take_profit" };

function noData(detail: string): EntryDecision {
  return { ok: false, code: "no_data", message: `no data: ${detail}` };
}

export function fractionGap(leftRaw: string, rightRaw: string): number | null {
  try {
    const left = BigInt(leftRaw);
    const right = BigInt(rightRaw);
    if (left <= 0n || right <= 0n) return null;
    const diff = left > right ? left - right : right - left;
    return Number((diff * 1_000_000n) / left) / 1_000_000;
  } catch {
    return null;
  }
}

export function impliedSlippage(outAmount: string, threshold: string): number | null {
  try {
    const out = BigInt(outAmount);
    const minOut = BigInt(threshold);
    if (out <= 0n || minOut < 0n || minOut > out) return null;
    return Number(((out - minOut) * 1_000_000n) / out) / 1_000_000;
  } catch {
    return null;
  }
}

export function minRoundTripRetention(limits: Limits = LIMITS): number {
  return (
    1 -
    2 * limits.maxPriceImpactFraction -
    limits.maxSlippageBps / 10_000 -
    limits.roundTripBuffer
  );
}

export function simulationFromQuotes(
  first: JupiterQuote | null,
  second: JupiterQuote | null,
  sell: JupiterQuote | null,
  limits: Limits = LIMITS,
): { ok: boolean; message: string } {
  if (!first || !second || !sell) {
    return { ok: false, message: "no data: simulation quote missing" };
  }
  const impacts = [first.priceImpactFraction, second.priceImpactFraction, sell.priceImpactFraction];
  if (impacts.some((impact) => !Number.isFinite(impact) || impact < 0)) {
    return { ok: false, message: "no data: simulation price impact missing" };
  }
  if (impacts.some((impact) => impact > limits.maxPriceImpactFraction)) {
    return { ok: false, message: "simulation failed: price impact above cap" };
  }
  const divergence = fractionGap(first.outAmount, second.outAmount);
  if (divergence == null) return { ok: false, message: "no data: simulation output empty" };
  if (divergence > limits.maxSlippageBps / 10_000) {
    return { ok: false, message: "simulation failed: quote divergence above slippage cap" };
  }
  if (!(sell.swapUsdValue > 0) || !(second.swapUsdValue > 0)) {
    return { ok: false, message: "no data: simulation usd value missing" };
  }
  const retention = sell.swapUsdValue / second.swapUsdValue;
  if (retention < minRoundTripRetention(limits)) {
    return { ok: false, message: "simulation failed: round trip loss above the impact and slippage budget" };
  }
  return { ok: true, message: "simulation passed" };
}

export function evaluateEntry(input: EntryFacts, limits: Limits = LIMITS): EntryDecision {
  if (!input.signalReady) {
    return { ok: false, code: "no_signal", message: "execution: analysis did not qualify a signal" };
  }
  for (const name of REQUIRED_SAFETY) {
    const row = input.safety.find((check) => check.name === name);
    if (!row || row.status === "unverified") {
      return noData(`safety check unverified: ${name}`);
    }
    if (row.status !== "pass") {
      return { ok: false, code: "safety", message: `execution: safety fail: ${name}` };
    }
  }
  if (input.liquidityUsd == null || !Number.isFinite(input.liquidityUsd)) {
    return noData("liquidity missing");
  }
  if (input.liquidityUsd < limits.minLiquidityUsd) {
    return {
      ok: false,
      code: "liquidity",
      message: "execution: liquidity below minimum",
    };
  }
  if (!input.quote) return noData("jupiter quote missing");
  const age = input.now - input.quote.fetchedAt;
  if (age < 0 || age > limits.maxQuoteAgeMs) return noData("quote is stale");
  if (!/^\d+$/.test(input.quote.outAmount) || BigInt(input.quote.outAmount) <= 0n) {
    return noData("quote output amount missing");
  }
  if (!Number.isInteger(input.quote.decimals) || input.quote.decimals < 0 || input.quote.decimals > 18) {
    return noData("token decimals missing");
  }
  if (!(input.quote.swapUsdValue > 0)) return noData("quote usd value missing");
  if (!input.simulationOk) {
    if (input.simulationDetail.includes("no data")) {
      return { ok: false, code: "no_data", message: input.simulationDetail };
    }
    return {
      ok: false,
      code: "simulation_failed",
      message: input.simulationDetail || "simulation failed",
    };
  }
  if (
    !Number.isFinite(input.quote.priceImpactFraction) ||
    input.quote.priceImpactFraction < 0
  ) {
    return noData("price impact missing");
  }
  if (input.quote.priceImpactFraction > limits.maxPriceImpactFraction) {
    return { ok: false, code: "price_impact", message: "execution: price impact above cap" };
  }
  if (input.quote.slippageBps > limits.maxSlippageBps) {
    return { ok: false, code: "slippage", message: "execution: slippage above cap" };
  }
  const implied = impliedSlippage(input.quote.outAmount, input.quote.otherAmountThreshold);
  if (implied == null) return noData("slippage threshold missing");
  if (implied > limits.maxSlippageBps / 10_000 + 0.0001) {
    return { ok: false, code: "slippage", message: "execution: quote slippage threshold above cap" };
  }
  if (input.heldMints.includes(input.mint)) {
    return { ok: false, code: "already_held", message: "execution: mint already open" };
  }
  if (input.openPositions >= limits.maxOpenPositions) {
    return { ok: false, code: "position_limit", message: "execution: open position limit reached" };
  }
  if (!(input.feeUsd >= 0) || input.feeUsd >= input.cashUsd) {
    return { ok: false, code: "insufficient_cash", message: "execution: cash cannot cover the fee" };
  }
  const cap = Math.min(
    input.requestedNotionalUsd,
    input.equityUsd * limits.maxPositionFraction,
    input.cashUsd - input.feeUsd,
  );
  if (!(cap >= limits.minPositionUsd)) {
    return {
      ok: false,
      code: "below_minimum",
      message: "execution: size below minimum position after the risk cap",
    };
  }
  if (input.quote.swapUsdValue > cap * 1.001) {
    return {
      ok: false,
      code: "position_limit",
      message: "execution: quote notional exceeds the position cap",
    };
  }
  if (input.quote.swapUsdValue + input.feeUsd > input.cashUsd) {
    return { ok: false, code: "insufficient_cash", message: "execution: quote plus fee exceeds cash" };
  }
  if (input.quote.swapUsdValue < limits.minPositionUsd) {
    return { ok: false, code: "below_minimum", message: "execution: quote below the minimum position" };
  }
  return {
    ok: true,
    notionalUsd: input.quote.swapUsdValue,
    stopLossFraction: limits.stopLossFraction,
    takeProfitFraction: limits.takeProfitFraction,
  };
}

export function evaluateExit(input: {
  mode: "manage" | "blocked";
  stopPriceUsd: number;
  takeProfitPriceUsd: number;
  markUsd: number | null;
  markAt: number | null;
  now: number;
  maxQuoteAgeMs: number;
}): ExitDecision {
  if (input.mode === "blocked") {
    return {
      exit: false,
      code: "outside_session",
      message: "outside an approved session the bot must not sell",
    };
  }
  if (input.markUsd == null || input.markAt == null || !(input.markUsd > 0)) {
    return { exit: false, code: "no_data", message: "no data: mark missing" };
  }
  const age = input.now - input.markAt;
  if (age < 0 || age > input.maxQuoteAgeMs) {
    return { exit: false, code: "no_data", message: "no data: mark is stale" };
  }
  if (input.markUsd <= input.stopPriceUsd) {
    return { exit: true, reason: "stop_loss" };
  }
  if (input.markUsd >= input.takeProfitPriceUsd) {
    return { exit: true, reason: "take_profit" };
  }
  return { exit: false, code: "hold", message: "hold" };
}

/**
 * Partial take-profit trigger. True only when the position has not taken it yet and a FRESH mark
 * (at most maxQuoteAgeMs old) is at or above entry * (1 + trigger). A missing or stale mark never
 * triggers it. Call this only after evaluateExit returned "hold": a stop-loss or take-profit in the
 * same tick takes precedence for the whole position.
 */
export function evaluatePartialTakeProfit(input: {
  entryPriceUsd: number;
  partialTaken: boolean;
  trigger: number;
  markUsd: number | null;
  markAt: number | null;
  now: number;
  maxQuoteAgeMs: number;
}): boolean {
  if (input.partialTaken) return false;
  if (input.markUsd == null || input.markAt == null || !(input.markUsd > 0)) return false;
  const age = input.now - input.markAt;
  if (age < 0 || age > input.maxQuoteAgeMs) return false;
  if (!(input.entryPriceUsd > 0) || !(input.trigger > 0)) return false;
  return input.markUsd >= input.entryPriceUsd * (1 + input.trigger);
}

export function sessionStopTrigger(input: {
  now: number;
  startedAt: number;
  sessionMs: number;
  equityUsd: number | null;
  goalUsd: number;
  cashUsd: number;
  openPositions: number;
  minPositionUsd: number;
  kill: boolean;
  takeProfitNow: boolean;
}): StopReason | null {
  if (input.kill) return "kill_switch";
  if (input.takeProfitNow) return "take_profit_now";
  if (input.now >= input.startedAt + input.sessionMs) return "session_time";
  if (input.cashUsd >= input.goalUsd) return "session_goal";
  if (input.equityUsd != null && input.equityUsd >= input.goalUsd) return "session_goal";
  if (input.openPositions === 0 && input.cashUsd < input.minPositionUsd) return "insufficient_capital";
  return null;
}

export function startingCash(previousEndingCash: number | null, floor = LIMITS.startingCashUsd): number {
  if (previousEndingCash == null || !Number.isFinite(previousEndingCash)) return floor;
  if (previousEndingCash > floor) return previousEndingCash;
  return floor;
}

export function stageGoal(
  nextGoal: number,
  currentGoal: number,
): { ok: true; pending: number } | { ok: false; message: string } {
  if (!Number.isFinite(nextGoal) || nextGoal <= 0) {
    return { ok: false, message: "Goal must be a positive number." };
  }
  if (nextGoal === currentGoal) {
    return { ok: false, message: "That is already the active goal." };
  }
  return { ok: true, pending: nextGoal };
}

export function confirmGoal(
  pending: number | null,
): { ok: true; goal: number } | { ok: false; message: string } {
  if (pending == null || !Number.isFinite(pending) || pending <= 0) {
    return { ok: false, message: "No staged goal to confirm." };
  }
  return { ok: true, goal: pending };
}

/** The pending goal is never the goal the session uses. */
export function activeGoal(goal: number, pending: number | null): number {
  void pending;
  return goal;
}
