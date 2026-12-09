import { LIMITS, type Limits } from "@/lib/config";
import type { Candidate } from "@/lib/domain";

/**
 * Analysis only chooses a candidate. It does not set size, stop, or a fill.
 */
export type Selection =
  | { ok: true; candidate: Candidate }
  | { ok: false; message: string };

function fieldsPresent(candidate: Candidate): boolean {
  return (
    candidate.mint.length > 0 &&
    candidate.symbol.length > 0 &&
    candidate.priceUsd != null &&
    candidate.liquidityUsd != null &&
    candidate.priceChangeH1 != null &&
    candidate.volumeH1Usd != null &&
    candidate.buysH1 != null &&
    candidate.sellsH1 != null
  );
}

/**
 * Ronde 2 entry filter: h1 buys/sells ratio at or above the configured minimum.
 * Fail-closed: missing data never reaches here (fieldsPresent excludes nulls, and
 * the ?? 0 defaults make 0/0 fail); zero sells with at least one buy passes (the
 * ratio is unbounded), zero buys never passes.
 */
function buySellRatioPasses(buys: number, sells: number, minRatio: number): boolean {
  if (sells === 0) return buys > 0;
  return buys / sells >= minRatio;
}

function signalPass(candidate: Candidate, limits: Limits): boolean {
  const change = candidate.priceChangeH1 ?? 0;
  const volume = candidate.volumeH1Usd ?? 0;
  const buys = candidate.buysH1 ?? 0;
  const sells = candidate.sellsH1 ?? 0;
  return (
    change >= limits.minSignalChangeH1Pct &&
    change <= limits.maxSignalChangeH1Pct &&
    volume >= limits.minSignalVolumeH1Usd &&
    buySellRatioPasses(buys, sells, limits.minBuySellRatioH1)
  );
}

export function selectCandidate(
  candidates: Candidate[],
  limits: Limits = LIMITS,
  exclude: ReadonlySet<string> = new Set(),
): Selection {
  if (candidates.length === 0) return { ok: false, message: "no data: no candidates" };
  const complete = candidates.filter(fieldsPresent);
  if (complete.length === 0) return { ok: false, message: "no data: signal fields missing" };
  const liquid = complete.filter(
    (candidate) => (candidate.liquidityUsd as number) >= limits.minLiquidityUsd,
  );
  if (liquid.length === 0) return { ok: false, message: "no signal: liquidity below minimum" };
  const signaled = liquid.filter((candidate) => signalPass(candidate, limits) && !exclude.has(candidate.mint));
  if (signaled.length === 0) {
    const anySignal = liquid.some((candidate) => signalPass(candidate, limits));
    return {
      ok: false,
      message: anySignal ? "no signal after safety exclusions" : "no signal",
    };
  }
  signaled.sort((a, b) => (b.priceChangeH1 as number) - (a.priceChangeH1 as number));
  const candidate = signaled[0];
  if (!candidate) return { ok: false, message: "no signal" };
  return { ok: true, candidate };
}

/**
 * Why each candidate passed or failed the signal filter, for the decision log only. It applies the same
 * predicates as selectCandidate (same limits, same order) and changes nothing about which candidate is
 * chosen. `pass` means: complete data, liquid enough, inside the h1 window, enough volume,
 * h1 buys/sells ratio at or above the Ronde 2 minimum, and not excluded (held, or a recent safety fail).
 */
export type CandidateVerdict = {
  symbol: string;
  mint: string;
  priceChangeH1: number | null;
  volumeH1Usd: number | null;
  liquidityUsd: number | null;
  buysH1: number | null;
  sellsH1: number | null;
  verdict: "pass" | string;
};

export function candidateVerdicts(
  candidates: Candidate[],
  limits: Limits = LIMITS,
  exclude: ReadonlySet<string> = new Set(),
): CandidateVerdict[] {
  return candidates.map((candidate) => {
    let verdict: string = "pass";
    if (!fieldsPresent(candidate)) verdict = "fields_missing";
    else if ((candidate.liquidityUsd as number) < limits.minLiquidityUsd) verdict = "liquidity_below_min";
    else if ((candidate.priceChangeH1 as number) < limits.minSignalChangeH1Pct) verdict = "h1_change_below_min";
    else if ((candidate.priceChangeH1 as number) > limits.maxSignalChangeH1Pct) verdict = "h1_change_above_max";
    else if ((candidate.volumeH1Usd as number) < limits.minSignalVolumeH1Usd) verdict = "volume_below_min";
    else if (!buySellRatioPasses(candidate.buysH1 as number, candidate.sellsH1 as number, limits.minBuySellRatioH1)) verdict = "buy_sell_ratio_below_min";
    else if (exclude.has(candidate.mint)) verdict = "excluded_held_or_safety_fail";
    return {
      symbol: candidate.symbol,
      mint: candidate.mint,
      priceChangeH1: candidate.priceChangeH1,
      volumeH1Usd: candidate.volumeH1Usd,
      liquidityUsd: candidate.liquidityUsd,
      buysH1: candidate.buysH1,
      sellsH1: candidate.sellsH1,
      verdict,
    };
  });
}
