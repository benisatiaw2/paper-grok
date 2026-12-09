import { LIMITS } from "@/lib/config";
import type { EntryContext, ExitLeg, ExitReason, SafetyCheck, ShadowResult } from "@/lib/domain";
import { withPartialDefaults, type BuiltPosition } from "@/lib/execution/paper";

export type Position = BuiltPosition;

export type ClosedTrade = Position & {
  exitPriceUsd: number;
  exitNotionalUsd: number;
  exitFeeUsd: number;
  exitPriceImpactFraction: number;
  realizedPnlUsd: number;
  exitReason: ExitReason;
  closedAt: number;
  /**
   * Present when the position took its partial take-profit: both sell legs. In that case
   * exitNotionalUsd and exitFeeUsd are the sums over both legs, exitPriceUsd is the blended
   * price, tokenRaw and the entry amounts are the original full position, and realizedPnlUsd
   * is the sum of the legs.
   */
  legs?: ExitLeg[];
  /** Shadow remainder-stop comparison, only for a trade that took the partial take-profit. Logging only. */
  shadow?: ShadowResult;
};

export type SessionStatus = "inactive" | "active" | "stopping" | "stopped";

export type LogEvent = { at: number; level: "info" | "warn"; message: string };

export type CandidateView = {
  symbol: string;
  mint: string;
  priceUsd: number | null;
  liquidityUsd: number | null;
  priceChangeH1: number | null;
  source: string;
  fetchedAt: number;
};

export type TradeReport = {
  id: string;
  symbol: string;
  mint: string;
  qty: number;
  entryPriceUsd: number;
  exitPriceUsd: number;
  entryNotionalUsd: number;
  exitNotionalUsd: number;
  entryFeeUsd: number;
  exitFeeUsd: number;
  realizedPnlUsd: number;
  reason: ExitReason;
  openedAt: number;
  closedAt: number;
  /** Optional: reports written before entry-context logging have none. */
  entryContext?: EntryContext;
  /** Present only for a position that sold 50% at the partial take-profit before closing. */
  legs?: ExitLeg[];
  /** Shadow remainder-stop (entry -5%) comparison. Present only on trades that took the partial take-profit after this was added. */
  shadow?: ShadowResult;
};

export type SessionReport = {
  id: string;
  startedAt: number;
  stoppedAt: number;
  stopReason: string;
  /** Session length snapshot taken at start (ms). Absent on pre-snapshot reports (12 h cohort). */
  sessionMs?: number;
  startingCashUsd: number;
  finalCashUsd: number;
  pnlUsd: number;
  tradeCount: number;
  wins: number;
  winRate: number | null;
  evUsd: number | null;
  maxDrawdown: number | null;
  sessionConfidence: number;
  lifetimeConfidence: number;
  /** Null when no safety check was attempted in the last tick. Older reports hold a number. */
  readiness: number | null;
  trades: TradeReport[];
};

export type Session = {
  status: SessionStatus;
  id: string | null;
  approved: boolean;
  startedAt: number | null;
  endsAt: number | null;
  /** Session length snapshot taken at start; config changes never extend a running session. */
  sessionMs?: number;
  /** Lifetime closed-trade count at which entries halt and the session finalizes when flat. */
  gateTarget?: number;
  stoppedAt: number | null;
  stopReason: string | null;
  startingCashUsd: number;
  cashUsd: number;
  goalUsd: number;
  pendingGoalUsd: number | null;
  positions: Position[];
  trades: ClosedTrade[];
  marks: Record<string, { usd: number; at: number }>;
  equityCurve: number[];
};

export type ManualPreview = {
  id: string;
  positionId: string;
  symbol: string;
  priceUsd: number;
  profitUsd: number;
  proceedsUsd: number;
  feeUsd: number;
  quotedAt: number;
  expiresAt: number;
};

export type Persisted = {
  version: 1;
  bankrollUsd: number | null;
  history: SessionReport[];
  manualCloses: ClosedTrade[];
  parked: Position[];
  manualPreview: ManualPreview | null;
  current: Session;
  activity: LogEvent[];
  observability: {
    lastFetchAt: number | null;
    safetyAttempted: number;
    safetyCompleted: number;
    liquidityVerified: boolean;
    jupiterReachable: boolean;
    note: string | null;
    candidates: CandidateView[];
  };
  safetyCache: Record<string, { at: number; checks: SafetyCheck[]; passed: boolean }>;
  lastBacktest: unknown | null;
};

/**
 * Make an older state.json safe to use: every open or parked position gets the partial
 * take-profit fields (partialTaken=false, original qty and cost = what it holds now).
 * Idempotent, and it never changes cash, prices, stops or quantities.
 */
export function migratePersisted(state: Persisted): Persisted {
  const current = state.current;
  if (current && Array.isArray(current.positions)) {
    current.positions = current.positions.map((position) => withPartialDefaults(position));
  }
  // Sessions started before the sessionMs snapshot existed were 12 h sessions.
  if (current && current.startedAt != null && current.sessionMs == null) {
    current.sessionMs = 12 * 60 * 60 * 1000;
  }
  if (Array.isArray(state.parked)) {
    state.parked = state.parked.map((position) => withPartialDefaults(position));
  }
  return state;
}

export function blankSession(): Session {
  return {
    status: "inactive",
    id: null,
    approved: false,
    startedAt: null,
    endsAt: null,
    stoppedAt: null,
    stopReason: null,
    startingCashUsd: 0,
    cashUsd: 0,
    goalUsd: LIMITS.defaultGoalUsd,
    pendingGoalUsd: null,
    positions: [],
    trades: [],
    marks: {},
    equityCurve: [],
  };
}

export function initialState(): Persisted {
  return {
    version: 1,
    bankrollUsd: null,
    history: [],
    manualCloses: [],
    parked: [],
    manualPreview: null,
    current: blankSession(),
    activity: [],
    observability: {
      lastFetchAt: null,
      safetyAttempted: 0,
      safetyCompleted: 0,
      liquidityVerified: false,
      jupiterReachable: false,
      note: null,
      candidates: [],
    },
    safetyCache: {},
    lastBacktest: null,
  };
}
