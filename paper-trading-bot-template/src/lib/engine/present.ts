import { LIMITS, SHADOW_REMAINDER_STOP_FRACTION } from "@/lib/config";
import type { ShadowResult, ShadowStop } from "@/lib/domain";
import type { DecisionLogStatus } from "@/lib/engine/decisionLog";
import { LIVE_EXECUTION_IMPLEMENTED } from "@/lib/execution/live";
import { markToMarket, rawToUi, roundUsd } from "@/lib/execution/paper";
import { startingCash } from "@/lib/execution/rules";
import { FORMULAS, confidenceScore, expectedValue, readinessScore, winRate } from "@/lib/metrics";
import type { ClosedTrade, Persisted, Position, TradeReport } from "@/lib/engine/state";

export type ViewState = ReturnType<typeof present>;

function lifetimePnls(state: Persisted): number[] {
  const historical = state.history.flatMap((report) => report.trades.map((trade) => trade.realizedPnlUsd));
  const live =
    state.current.status === "active" || state.current.status === "stopping"
      ? state.current.trades.map((trade) => trade.realizedPnlUsd)
      : [];
  return [...historical, ...live, ...state.manualCloses.map((trade) => trade.realizedPnlUsd)];
}

export function toTradeReport(trade: ClosedTrade): TradeReport {
  return {
    id: trade.id,
    symbol: trade.symbol,
    mint: trade.mint,
    qty: rawToUi(trade.tokenRaw, trade.decimals) ?? 0,
    entryPriceUsd: trade.entryPriceUsd,
    exitPriceUsd: trade.exitPriceUsd,
    entryNotionalUsd: trade.entryNotionalUsd,
    exitNotionalUsd: trade.exitNotionalUsd,
    entryFeeUsd: trade.entryFeeUsd,
    exitFeeUsd: trade.exitFeeUsd,
    realizedPnlUsd: trade.realizedPnlUsd,
    reason: trade.exitReason,
    openedAt: trade.openedAt,
    closedAt: trade.closedAt,
    ...(trade.entryContext ? { entryContext: trade.entryContext } : {}),
    ...(trade.legs ? { legs: trade.legs } : {}),
    ...(trade.shadow ? { shadow: trade.shadow } : {}),
  };
}

export type Diagnostics = {
  decisionLog: DecisionLogStatus;
  /** Counters since the last restart. Price lookups by the engine (one per tick plus entry lookups). */
  priceFeed: {
    lookups: number;
    firstAttemptFailures: number;
    retriesAttempted: number;
    retriesSucceeded: number;
    retriesFailed: number;
    lookupsFailed: number;
    lastLookupAt: number | null;
    lastStatus: number | null;
  };
};

/**
 * Shadow remainder-stop (entry -5%) summary over closed trades that carry a shadow result, plus the
 * open positions being watched. Hypothetical only: it never moved cash or an order.
 */
export function shadowSummary(state: Persisted) {
  const closed: ShadowResult[] = [];
  const reports = state.history.flatMap((report) => report.trades);
  for (const trade of reports) if (trade.shadow) closed.push(trade.shadow);
  if (state.current.status === "active" || state.current.status === "stopping") {
    for (const trade of state.current.trades) if (trade.shadow) closed.push(trade.shadow);
  }
  const open: ShadowStop[] = [];
  for (const position of state.current.positions) {
    if (position.shadow && position.partialTaken === true) open.push(position.shadow);
  }
  const deltaSum = closed.reduce((sum, row) => sum + row.deltaUsd, 0);
  return {
    variant: "remainder_stop_entry_minus_5pct" as const,
    stopFraction: SHADOW_REMAINDER_STOP_FRACTION,
    note: "Hypothetical only. After the partial take-profit, a stop at entry -5% for the remaining half is tracked and compared with the real outcome. It never places an order or changes cash. Exit price = first fresh mark at or below the shadow stop, one entry-sized network fee, no price impact.",
    closedTrades: closed.length,
    triggered: closed.filter((row) => row.triggeredAt != null).length,
    shadowBetter: closed.filter((row) => row.deltaUsd > 1e-9).length,
    shadowWorse: closed.filter((row) => row.deltaUsd < -1e-9).length,
    deltaSumUsd: roundUsd(deltaSum),
    openWatching: open.filter((row) => row.triggeredAt == null).length,
    openTriggered: open.filter((row) => row.triggeredAt != null).length,
  };
}

function positionView(position: Position, marks: Persisted["current"]["marks"], now: number) {
  const ui = rawToUi(position.tokenRaw, position.decimals);
  const mark = marks[position.mint];
  const fresh = Boolean(mark && mark.usd > 0 && now - mark.at <= LIMITS.maxQuoteAgeMs && now >= mark.at);
  const marketValue = fresh && ui != null && mark ? mark.usd * ui : null;
  return {
    id: position.id,
    symbol: position.symbol,
    mint: position.mint,
    qty: ui,
    entryPriceUsd: position.entryPriceUsd,
    stopPriceUsd: position.stopPriceUsd,
    takeProfitPriceUsd: position.takeProfitPriceUsd,
    entryNotionalUsd: position.entryNotionalUsd,
    openedAt: position.openedAt,
    entryContext: position.entryContext ?? null,
    partialTaken: position.partialTaken === true,
    /** Share of the original position already sold at the partial take-profit (0 until it fires). */
    soldFraction: position.partialTaken === true ? LIMITS.partialTpFraction : 0,
    originalQty: rawToUi(position.originalTokenRaw ?? position.tokenRaw, position.decimals),
    originalEntryNotionalUsd: position.originalEntryNotionalUsd ?? position.entryNotionalUsd,
    partialTriggerPriceUsd: position.entryPriceUsd * (1 + LIMITS.partialTpTrigger),
    partialLeg: position.partialLeg ?? null,
    shadowStop: position.shadow ?? null,
    realizedPartialPnlUsd: position.partialLeg ? position.partialLeg.realizedPnlUsd : null,
    markUsd: fresh && mark ? mark.usd : null,
    markAt: mark?.at ?? null,
    unrealizedPnlUsd:
      marketValue == null
        ? null
        : roundUsd(marketValue - position.entryNotionalUsd - position.entryFeeUsd),
  };
}

export function present(state: Persisted, now: number, diagnostics: Diagnostics | null = null) {
  const session = state.current;
  const equityUsd = markToMarket(
    session.cashUsd,
    session.positions,
    session.marks,
    now,
    LIMITS.maxQuoteAgeMs,
  );
  const pnls = lifetimePnls(state);
  const wins = pnls.filter((pnl) => pnl > 0).length;
  const sessionPnls = session.trades.map((trade) => trade.realizedPnlUsd);
  const sessionWins = sessionPnls.filter((pnl) => pnl > 0).length;
  const openPositions = session.positions.length + state.parked.length;
  return {
    mode: "paper" as const,
    liveTradingImplemented: LIVE_EXECUTION_IMPLEMENTED,
    serverNow: now,
    bankrollUsd: state.bankrollUsd,
    nextStartingCashUsd: startingCash(state.bankrollUsd),
    longTermTargetUsd: LIMITS.longTermTargetUsd,
    formulas: FORMULAS,
    session: {
      status: session.status,
      id: session.id,
      approved: session.approved,
      startedAt: session.startedAt,
      endsAt: session.endsAt,
      stoppedAt: session.stoppedAt,
      stopReason: session.stopReason,
      startingCashUsd: session.startingCashUsd,
      cashUsd: session.cashUsd,
      equityUsd,
      goalUsd: session.goalUsd,
      pendingGoalUsd: session.pendingGoalUsd,
      pnlUsd:
        session.status === "inactive"
          ? null
          : equityUsd == null
            ? null
            : roundUsd(equityUsd - session.startingCashUsd),
      openCount: session.positions.length,
    },
    metrics: {
      openPositions,
      closedPositions: pnls.length,
      wins,
      winRate: winRate(pnls),
      evUsd: expectedValue(pnls),
      /** Null (shown as "tidak ada data") when no safety check was attempted in the last tick. */
      safetyAttempted: state.observability.safetyAttempted,
      safetyCompleted: state.observability.safetyCompleted,
      readiness: readinessScore({
        lastFetchAt: state.observability.lastFetchAt,
        now,
        safetyAttempted: state.observability.safetyAttempted,
        safetyCompleted: state.observability.safetyCompleted,
        liquidityVerified: state.observability.liquidityVerified,
        jupiterReachable: state.observability.jupiterReachable,
      }),
      confidence: confidenceScore(wins, pnls.length),
      sessionClosed: session.trades.length,
      sessionWinRate: winRate(sessionPnls),
      sessionEvUsd: expectedValue(sessionPnls),
      sessionConfidence: confidenceScore(sessionWins, session.trades.length),
    },
    sessionTrades: session.trades.map(toTradeReport),
    positions: session.positions.map((position) => positionView(position, session.marks, now)),
    parked: state.parked.map((position) => positionView(position, {}, now)),
    manualPreview: state.manualPreview,
    activity: state.activity.slice(-60).reverse(),
    candidates: state.observability.candidates,
    scanNote: state.observability.note,
    history: [...state.history].reverse(),
    backtest: state.lastBacktest,
    shadow: shadowSummary(state),
    diagnostics,
  };
}
