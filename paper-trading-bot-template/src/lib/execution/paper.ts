/**
 * Paper accounting. Prices passed in here must already be real quote fields.
 * This module does not invent a price when a number is missing.
 */

import type { EntryContext, ExitLeg, ShadowResult, ShadowStop } from "@/lib/domain";

export function roundUsd(value: number): number {
  return Math.round(value * 1e8) / 1e8;
}

export function rawToUi(raw: string, decimals: number): number | null {
  if (!/^\d+$/.test(raw)) return null;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) return null;
  const value = BigInt(raw);
  const base = 10n ** BigInt(decimals);
  const whole = value / base;
  const fraction = value % base;
  const digits = fraction.toString().padStart(decimals, "0");
  const parsed = Number(`${whole.toString()}.${digits}`);
  return Number.isFinite(parsed) ? parsed : null;
}

export function usdToLamports(usd: number, solUsd: number): bigint | null {
  if (!(usd > 0) || !(solUsd > 0) || !Number.isFinite(usd) || !Number.isFinite(solUsd)) return null;
  const lamports = BigInt(Math.floor((usd / solUsd) * 1e9));
  if (lamports <= 0n) return null;
  return lamports;
}

export function networkFeeUsd(solUsd: number | null, lamports: number): number | null {
  if (solUsd == null || !(solUsd > 0) || !Number.isFinite(solUsd)) return null;
  return roundUsd((lamports / 1e9) * solUsd);
}

export function buyFill(input: {
  cashUsd: number;
  swapUsdValue: number;
  feeUsd: number;
  outAmountRaw: string;
  decimals: number;
}):
  | {
      ok: true;
      cashUsd: number;
      tokenRaw: string;
      entryPriceUsd: number;
      entryNotionalUsd: number;
      entryFeeUsd: number;
    }
  | { ok: false; message: string } {
  if (!(input.swapUsdValue > 0) || !Number.isFinite(input.swapUsdValue)) {
    return { ok: false, message: "no data: buy quote has no USD value" };
  }
  if (!(input.feeUsd >= 0) || !Number.isFinite(input.feeUsd)) {
    return { ok: false, message: "no data: fee valuation missing" };
  }
  if (input.cashUsd < input.swapUsdValue + input.feeUsd) {
    return { ok: false, message: "execution: cash cannot cover the quote plus fee" };
  }
  const ui = rawToUi(input.outAmountRaw, input.decimals);
  if (ui == null || ui <= 0) return { ok: false, message: "no data: token amount is zero" };
  return {
    ok: true,
    cashUsd: roundUsd(input.cashUsd - input.swapUsdValue - input.feeUsd),
    tokenRaw: input.outAmountRaw,
    entryPriceUsd: input.swapUsdValue / ui,
    entryNotionalUsd: input.swapUsdValue,
    entryFeeUsd: input.feeUsd,
  };
}

export function sellFill(input: {
  cashUsd: number;
  swapUsdValue: number;
  feeUsd: number;
  uiAmount: number;
  entryNotionalUsd: number;
  entryFeeUsd: number;
}):
  | { ok: true; cashUsd: number; exitPriceUsd: number; realizedPnlUsd: number }
  | { ok: false; message: string } {
  if (!(input.swapUsdValue > 0) || !Number.isFinite(input.swapUsdValue)) {
    return { ok: false, message: "no data: sell quote has no USD value" };
  }
  if (!(input.feeUsd >= 0) || !Number.isFinite(input.feeUsd)) {
    return { ok: false, message: "no data: fee valuation missing" };
  }
  if (!(input.uiAmount > 0)) return { ok: false, message: "no data: token amount is zero" };
  const proceeds = input.swapUsdValue;
  return {
    ok: true,
    cashUsd: roundUsd(input.cashUsd + proceeds - input.feeUsd),
    exitPriceUsd: proceeds / input.uiAmount,
    realizedPnlUsd: roundUsd(proceeds - input.feeUsd - input.entryNotionalUsd - input.entryFeeUsd),
  };
}

export type BuiltPosition = {
  id: string;
  mint: string;
  symbol: string;
  tokenRaw: string;
  decimals: number;
  entryPriceUsd: number;
  entryNotionalUsd: number;
  entryFeeUsd: number;
  stopPriceUsd: number;
  takeProfitPriceUsd: number;
  openedAt: number;
  priceImpactFraction: number;
  routeLabel: string;
  source: string;
  /** Logging only. Absent on records written before this field existed. */
  entryContext?: EntryContext;
  /**
   * Partial take-profit bookkeeping. Absent on records written before this existed; the engine
   * fills defaults on load (partialTaken=false, original* = the current values).
   */
  originalTokenRaw?: string;
  originalEntryNotionalUsd?: number;
  originalEntryFeeUsd?: number;
  partialTaken?: boolean;
  /** Highest fresh mark seen since entry (Ronde 1 trailing stop). Absent on older records. */
  peakMarkUsd?: number;
  /** The partial leg, once taken. entryNotionalUsd, entryFeeUsd and tokenRaw then describe what is left. */
  partialLeg?: ExitLeg;
  /**
   * Shadow stop for the remainder after the partial take-profit (logging only, never acted on).
   * On an open position it is a ShadowStop; on a closed trade it is the ShadowResult.
   */
  shadow?: ShadowStop | ShadowResult;
};

/** Fill the partial take-profit fields on a position record that predates them. Idempotent. */
export function withPartialDefaults<T extends BuiltPosition>(position: T): T {
  return {
    ...position,
    partialTaken: position.partialTaken ?? false,
    originalTokenRaw: position.originalTokenRaw ?? position.tokenRaw,
    originalEntryNotionalUsd: position.originalEntryNotionalUsd ?? position.entryNotionalUsd,
    originalEntryFeeUsd: position.originalEntryFeeUsd ?? position.entryFeeUsd,
  };
}

/**
 * Split raw token units for a partial sale. Returns the part to sell and the part kept, or null
 * when either would be empty. Integer math only, so the two parts always add up to the original.
 */
export function splitRaw(tokenRaw: string, fraction: number): { soldRaw: string; keptRaw: string } | null {
  if (!/^\d+$/.test(tokenRaw) || !(fraction > 0) || !(fraction < 1)) return null;
  const total = BigInt(tokenRaw);
  const sold = (total * BigInt(Math.round(fraction * 10_000))) / 10_000n;
  if (sold <= 0n || sold >= total) return null;
  return { soldRaw: sold.toString(), keptRaw: (total - sold).toString() };
}

export function buildPosition(input: {
  id: string;
  mint: string;
  symbol: string;
  tokenRaw: string;
  decimals: number;
  entryNotionalUsd: number;
  entryFeeUsd: number;
  stopLossFraction: number;
  takeProfitFraction: number;
  openedAt: number;
  priceImpactFraction: number;
  routeLabel: string;
  source: string;
  entryContext?: EntryContext;
}): BuiltPosition {
  if (!(input.stopLossFraction > 0) || !(input.stopLossFraction < 1)) {
    throw new Error("stop_loss_required");
  }
  if (!(input.takeProfitFraction > 0)) throw new Error("take_profit_required");
  const ui = rawToUi(input.tokenRaw, input.decimals);
  if (ui == null || ui <= 0 || !(input.entryNotionalUsd > 0)) throw new Error("invalid amount");
  const entryPriceUsd = input.entryNotionalUsd / ui;
  const stopPriceUsd = entryPriceUsd * (1 - input.stopLossFraction);
  const takeProfitPriceUsd = entryPriceUsd * (1 + input.takeProfitFraction);
  if (!(stopPriceUsd > 0) || !(stopPriceUsd < entryPriceUsd) || !(takeProfitPriceUsd > entryPriceUsd)) {
    throw new Error("stop_loss_required");
  }
  return {
    id: input.id,
    mint: input.mint,
    symbol: input.symbol,
    tokenRaw: input.tokenRaw,
    decimals: input.decimals,
    entryPriceUsd,
    entryNotionalUsd: input.entryNotionalUsd,
    entryFeeUsd: input.entryFeeUsd,
    stopPriceUsd,
    takeProfitPriceUsd,
    openedAt: input.openedAt,
    priceImpactFraction: input.priceImpactFraction,
    routeLabel: input.routeLabel,
    source: input.source,
    ...(input.entryContext ? { entryContext: input.entryContext } : {}),
    originalTokenRaw: input.tokenRaw,
    originalEntryNotionalUsd: input.entryNotionalUsd,
    originalEntryFeeUsd: input.entryFeeUsd,
    partialTaken: false,
  };
}

export function markToMarket(
  cashUsd: number,
  positions: { mint: string; tokenRaw: string; decimals: number }[],
  marks: Record<string, { usd: number; at: number } | undefined>,
  now: number,
  maxAgeMs: number,
): number | null {
  let total = cashUsd;
  for (const position of positions) {
    const mark = marks[position.mint];
    if (!mark || !(mark.usd > 0) || now - mark.at > maxAgeMs || now < mark.at) return null;
    const ui = rawToUi(position.tokenRaw, position.decimals);
    if (ui == null) return null;
    total += mark.usd * ui;
  }
  return roundUsd(total);
}
