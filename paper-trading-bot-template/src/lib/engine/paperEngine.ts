import { randomBytes } from "node:crypto";
import { LIMITS, SHADOW5S, SHADOW_REMAINDER_STOP_FRACTION, SOL_MINT, type Limits } from "@/lib/config";
import { evaluateShadowTrigger, proximityGate, shadowLevels, type ShadowLevelName } from "@/lib/engine/shadowCheck";
import type {
  Candidate,
  EntryContext,
  ExitLeg,
  ExitReason,
  JupiterQuote,
  PriceBatch,
  PriceQuote,
  SafetyCheck,
  ShadowResult,
  ShadowStop,
  StopReason,
} from "@/lib/domain";
import type { MarketData } from "@/lib/analysis/market";
import { safetyComplete, safetyPassed } from "@/lib/analysis/safety";
import { candidateVerdicts, selectCandidate } from "@/lib/analysis/strategy";
import { executionAccurateBacktest, replayCandleSession } from "@/lib/backtest/replay";
import { fetchCandleReplayInputs } from "@/lib/backtest/fetchHistory";
import {
  buildPosition,
  buyFill,
  markToMarket,
  networkFeeUsd,
  rawToUi,
  roundUsd,
  sellFill,
  splitRaw,
  usdToLamports,
} from "@/lib/execution/paper";
import {
  activeGoal,
  confirmGoal,
  evaluateEntry,
  evaluateExit,
  evaluatePartialTakeProfit,
  fractionGap,
  sessionStopTrigger,
  simulationFromQuotes,
  stageGoal,
  startingCash,
} from "@/lib/execution/rules";
import { confidenceScore, expectedValue, maxDrawdownFraction, readinessScore, winRate } from "@/lib/metrics";
import {
  lastStopOuts,
  reentryAllowedMessage,
  reentryFlowCheck,
  type LastStop,
} from "@/lib/engine/reentry";
import { NullDecisionLog, type DecisionEvent, type DecisionSink } from "@/lib/engine/decisionLog";
import { present, toTradeReport, type Diagnostics, type ViewState } from "@/lib/engine/present";
import {
  blankSession,
  initialState,
  migratePersisted,
  type ClosedTrade,
  type Persisted,
  type Position,
  type SessionReport,
} from "@/lib/engine/state";

type ReentryInfo = { lastStopEntryUsd: number; priceUsd: number | null; buys: number; sells: number };

type TickPrice = { ok: boolean; status: number | null; attempts: { attempt: number; status: number | null; ok: boolean; delayMs: number; ms: number }[] };

export type ActionResult = { ok: boolean; error?: string; view: ViewState };

function rid(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

function exitReasonFor(stop: string | null): ExitReason {
  if (
    stop === "kill_switch" ||
    stop === "take_profit_now" ||
    stop === "session_goal" ||
    stop === "session_time"
  ) {
    return stop;
  }
  return "session_time";
}

export class PaperEngine {
  private state: Persisted;
  private readonly market: MarketData;
  private readonly now: () => number;
  private readonly limits: Limits;
  private readonly write?: (state: Persisted) => void;
  private queue: Promise<unknown> = Promise.resolve();
  private haltEntries = false;
  private flags = { kill: false, takeProfit: false };
  private abortEntries: AbortController | null = null;
  private solUsd: { usd: number; at: number } | null = null;
  private lastCandidates: Candidate[] = [];
  /** When each re-entry log line was last written (key mint|outcome). Memory only. */
  private reentryLogged = new Map<string, number>();
  /** Prices fetched this tick (one batched call). `at` is the engine clock when they arrived. */
  private priceCache = new Map<string, { quote: PriceQuote; at: number }>();
  /** Rate limit for repeating "no data" lines: key -> last written, and how many were held back. */
  private limitedLogs = new Map<string, { at: number; suppressed: number }>();
  /** Permanent decision log (JSON lines on the data volume). Never read by trading code. */
  readonly decisions: DecisionSink;
  /** Price lookups made in the current tick, for the tick event. */
  private tickPrices: TickPrice[] = [];
  private lastScan = { ok: true, candidates: 0, note: "" };
  /** Price feed counters since the last restart (diagnostics only). */
  private feed = {
    lookups: 0,
    firstAttemptFailures: 0,
    retriesAttempted: 0,
    retriesSucceeded: 0,
    retriesFailed: 0,
    lookupsFailed: 0,
    lastLookupAt: null as number | null,
    lastStatus: null as number | null,
  };
  /** Shadow 5 s checks (measurement only): per-position tracking, memory only. */
  private lastTickFinishedAt: number | null = null;
  private readonly shadowEnabled: boolean;
  private shadowPrevMarks = new Map<string, number>();
  private shadowTracked = new Map<
    string,
    {
      symbol: string;
      mint: string;
      checks: number;
      skipped: number;
      triggers: Map<ShadowLevelName, { at: number; markUsd: number; levelUsd: number }>;
    }
  >();

  constructor(options: {
    market: MarketData;
    now?: () => number;
    limits?: Partial<Limits>;
    persist?: (state: Persisted) => void;
    initial?: Persisted;
    decisions?: DecisionSink;
    /** Shadow 5 s polling switch; defaults to SHADOW5S.enabled (off since Ronde 2). */
    shadowEnabled?: boolean;
  }) {
    this.market = options.market;
    this.decisions = options.decisions ?? new NullDecisionLog();
    this.now = options.now ?? (() => Date.now());
    this.limits = { ...LIMITS, ...options.limits };
    this.shadowEnabled = options.shadowEnabled ?? SHADOW5S.enabled;
    this.write = options.persist;
    // An older state.json has no partial take-profit fields; give open positions the defaults.
    this.state = migratePersisted(options.initial ?? initialState());
  }

  snapshot(): Persisted {
    return this.state;
  }

  view(): ViewState {
    return present(this.state, this.now(), this.diagnostics());
  }

  private diagnostics(): Diagnostics {
    return { decisionLog: this.decisions.status(), priceFeed: { ...this.feed } };
  }

  /** First line of a process run in the decision log: what state it booted into and which limits are in force. */
  recordBoot(): void {
    const session = this.state.current;
    this.emit("boot", {
      buildId: process.env.PAPER_BUILD_ID ?? "unknown",
      sessionMs: this.limits.sessionMs,
      chainGateTrades: this.limits.chainGateTrades,
      chainCompleteTrades: this.limits.chainCompleteTrades,
      node: process.version,
      sessionStatus: session.status,
      openPositions: session.positions.length,
      closedTradesThisSession: session.trades.length,
      historySessions: this.state.history.length,
      limits: {
        stopLossFraction: this.limits.stopLossFraction,
        takeProfitFraction: this.limits.takeProfitFraction,
        partialTpTrigger: this.limits.partialTpTrigger,
        partialTpFraction: this.limits.partialTpFraction,
        maxOpenPositions: this.limits.maxOpenPositions,
        maxPositionFraction: this.limits.maxPositionFraction,
        maxQuoteAgeMs: this.limits.maxQuoteAgeMs,
        tickMs: this.limits.tickMs,
      },
      shadowRemainderStopFraction: SHADOW_REMAINDER_STOP_FRACTION,
      shadow5s: { ...SHADOW5S },
    });
  }

  /** Append one line to the permanent decision log. A failure here must never reach trading code. */
  private emit(kind: string, data: Record<string, unknown> = {}): void {
    try {
      const event: DecisionEvent = { kind, session: this.state.current.id, ...data };
      this.decisions.record(event, this.now());
    } catch {
      /* the log is diagnostics only */
    }
  }

  async tick(): Promise<ActionResult> {
    return this.enqueue(async () => {
      try {
        await this.step();
      } catch (error) {
        this.log(`execution: tick failed ${error instanceof Error ? error.message : "unknown"}`, "warn");
      } finally {
        this.lastTickFinishedAt = this.now();
      }
      return this.result(true);
    });
  }

  /**
   * Shadow 5 s check (measurement only; never trades). Runs outside the tick
   * queue on its own interval: snapshots open positions, applies the
   * proximity gate against the last real marks, and spends one batched
   * shadow price call only when a position is near a trigger level.
   * Counterfactual first crossings land in the decision log as
   * shadow5s_trigger; a shadow5s_summary is emitted when a tracked
   * position closes.
   */
  async shadowTick(): Promise<void> {
    if (!this.shadowEnabled) return;
    try {
      const session = this.state.current;
      const open = new Map(session.positions.map((p) => [p.id, p]));
      for (const [id, tracked] of [...this.shadowTracked]) {
        if (!open.has(id)) {
          this.emit("shadow5s_summary", {
            positionId: id,
            symbol: tracked.symbol,
            mint: tracked.mint,
            checks: tracked.checks,
            skipped: tracked.skipped,
            triggers: [...tracked.triggers].map(([level, t]) => ({ level, at: t.at, markUsd: t.markUsd, levelUsd: t.levelUsd })),
          });
          this.shadowTracked.delete(id);
          this.shadowPrevMarks.delete(id);
        }
      }
      if (session.status !== "active" || !session.approved || session.positions.length === 0) return;
      const now = this.now();
      const gated: { position: Position; realMarkUsd: number }[] = [];
      for (const position of session.positions) {
        const realMark = session.marks[position.mint]?.usd ?? null;
        const prev = this.shadowPrevMarks.get(position.id) ?? null;
        if (realMark != null) this.shadowPrevMarks.set(position.id, realMark);
        if (realMark == null) continue;
        if (proximityGate(realMark, prev, shadowLevels(position))) gated.push({ position, realMarkUsd: realMark });
      }
      if (gated.length === 0) return;
      const result = await this.market.shadowPrices(gated.map((g) => g.position.mint));
      for (const { position, realMarkUsd } of gated) {
        let tracked = this.shadowTracked.get(position.id);
        if (!tracked) {
          tracked = { symbol: position.symbol, mint: position.mint, checks: 0, skipped: 0, triggers: new Map() };
          this.shadowTracked.set(position.id, tracked);
        }
        if (result.skipped) {
          tracked.skipped += 1;
          continue;
        }
        tracked.checks += 1;
        const mark = result.prices.get(position.mint)?.usdPrice ?? null;
        const levels = shadowLevels(position);
        this.emit("shadow5s_check", {
          positionId: position.id,
          symbol: position.symbol,
          mint: position.mint,
          markUsd: mark,
          realMarkUsd,
          status: result.status,
          msSinceLastTick: this.lastTickFinishedAt == null ? null : now - this.lastTickFinishedAt,
          levels: levels.map((l) => ({ level: l.level, priceUsd: l.priceUsd })),
        });
        if (mark == null) continue;
        const trigger = evaluateShadowTrigger(mark, levels);
        if (trigger && !tracked.triggers.has(trigger.level)) {
          tracked.triggers.set(trigger.level, { at: now, markUsd: mark, levelUsd: trigger.priceUsd });
          this.emit("shadow5s_trigger", {
            positionId: position.id,
            symbol: position.symbol,
            mint: position.mint,
            level: trigger.level,
            markUsd: mark,
            levelUsd: trigger.priceUsd,
            realMarkUsd,
          });
        }
      }
    } catch {
      /* shadow is diagnostics only; it must never reach trading code */
    }
  }

  async start(): Promise<ActionResult> {
    return this.enqueue(async () => {
      const session = this.state.current;
      if (session.status === "active" || session.status === "stopping") {
        return this.result(false, "A session is already running.");
      }
      if (this.state.parked.length > 0) {
        return this.result(false, "A parked paper position is still open. Confirm a manual sell before starting.");
      }
      const cash = startingCash(this.state.bankrollUsd, this.limits.startingCashUsd);
      const now = this.now();
      this.haltEntries = false;
      this.flags = { kill: false, takeProfit: false };
      this.state.current = {
        ...blankSession(),
        status: "active",
        id: rid("ses"),
        approved: true,
        startedAt: now,
        endsAt: now + this.limits.sessionMs,
        sessionMs: this.limits.sessionMs,
        gateTarget:
          this.lifetimeClosedTrades() < this.limits.chainGateTrades
            ? this.limits.chainGateTrades
            : this.limits.chainCompleteTrades,
        startingCashUsd: cash,
        cashUsd: cash,
        goalUsd: this.limits.defaultGoalUsd,
        equityCurve: [cash],
      };
      this.log(`session started cash ${cash.toFixed(2)} goal ${this.limits.defaultGoalUsd}`);
      return this.result(true);
    });
  }

  async kill(): Promise<ActionResult> {
    this.haltEntries = true;
    this.flags.kill = true;
    this.abortEntries?.abort();
    return this.enqueue(async () => {
      const status = this.state.current.status;
      if (status !== "active" && status !== "stopping") {
        this.haltEntries = false;
        this.flags.kill = false;
        this.log("kill switch: no active session, no sell");
        return this.result(true, "No active session. Nothing was sold.");
      }
      await this.beginStop("kill_switch");
      return this.result(true);
    });
  }

  async takeProfitNow(): Promise<ActionResult> {
    this.haltEntries = true;
    this.flags.takeProfit = true;
    this.abortEntries?.abort();
    return this.enqueue(async () => {
      const status = this.state.current.status;
      if (status !== "active" && status !== "stopping") {
        this.haltEntries = false;
        this.flags.takeProfit = false;
        return this.result(false, "No active session.");
      }
      await this.beginStop(this.flags.kill ? "kill_switch" : "take_profit_now");
      return this.result(true);
    });
  }

  async stageGoal(nextGoal: number): Promise<ActionResult> {
    return this.enqueue(async () => {
      if (this.state.current.status !== "active") {
        return this.result(false, "Goal can be changed during an active session.");
      }
      const staged = stageGoal(nextGoal, this.state.current.goalUsd);
      if (!staged.ok) return this.result(false, staged.message);
      this.state.current.pendingGoalUsd = staged.pending;
      this.log(`goal staged at ${staged.pending}; active goal remains ${this.state.current.goalUsd}`);
      return this.result(true);
    });
  }

  async confirmGoal(): Promise<ActionResult> {
    return this.enqueue(async () => {
      const session = this.state.current;
      if (session.status !== "active" && session.status !== "stopping") {
        return this.result(false, "No active session.");
      }
      const confirmed = confirmGoal(session.pendingGoalUsd);
      if (!confirmed.ok) return this.result(false, confirmed.message);
      session.goalUsd = confirmed.goal;
      session.pendingGoalUsd = null;
      this.log(`goal confirmed at ${confirmed.goal}`);
      const trigger = this.stopTrigger();
      if (trigger && session.status === "active") await this.beginStop(trigger);
      return this.result(true);
    });
  }

  async cancelGoal(): Promise<ActionResult> {
    return this.enqueue(async () => {
      this.state.current.pendingGoalUsd = null;
      this.log("staged goal cancelled");
      return this.result(true);
    });
  }

  async previewManualSell(positionId: string): Promise<ActionResult> {
    return this.enqueue(async () => {
      if (this.state.current.status === "active" || this.state.current.status === "stopping") {
        return this.result(false, "Inside an approved session, stop-loss and take-profit sell automatically.");
      }
      const position = this.state.parked.find((item) => item.id === positionId);
      if (!position) return this.result(false, "Position not found.");
      await this.rememberSol();
      const quote = await this.market.quoteSell(position.mint, position.tokenRaw);
      const shown = this.shownSell(position, quote);
      if (!shown) {
        this.log(`no data: manual sell quote missing for ${position.symbol}`);
        return this.result(false, "no data: sell quote unavailable");
      }
      this.state.manualPreview = {
        id: rid("prev"),
        positionId,
        symbol: position.symbol,
        priceUsd: shown.priceUsd,
        profitUsd: shown.profitUsd,
        proceedsUsd: shown.proceedsUsd,
        feeUsd: shown.feeUsd,
        quotedAt: this.now(),
        expiresAt: this.now() + this.limits.manualPreviewMs,
      };
      this.log(
        `manual sell preview ${position.symbol} price ${shown.priceUsd} profit ${shown.profitUsd}; waiting for confirmation`,
      );
      return this.result(true);
    });
  }

  async confirmManualSell(previewId: string): Promise<ActionResult> {
    return this.enqueue(async () => {
      if (this.state.current.status === "active" || this.state.current.status === "stopping") {
        return this.result(false, "Inside an approved session the bot does not take a manual sell.");
      }
      const preview = this.state.manualPreview;
      if (!preview || preview.id !== previewId) {
        return this.result(false, "Confirmation does not match the shown quote.");
      }
      if (this.now() > preview.expiresAt) {
        this.state.manualPreview = null;
        return this.result(false, "Quote expired. Request a new price.");
      }
      const position = this.state.parked.find((item) => item.id === preview.positionId);
      if (!position) return this.result(false, "Position not found.");
      await this.rememberSol();
      const quote = await this.market.quoteSell(position.mint, position.tokenRaw);
      const shown = this.shownSell(position, quote);
      if (!shown || !quote) {
        this.state.manualPreview = null;
        this.log(`no data: manual sell requote missing for ${position.symbol}`);
        return this.result(false, "no data: sell quote unavailable");
      }
      const moved = Math.abs(shown.proceedsUsd - preview.proceedsUsd) / preview.proceedsUsd;
      if (moved > this.limits.maxSlippageBps / 10_000) {
        this.state.manualPreview = {
          ...preview,
          id: rid("prev"),
          priceUsd: shown.priceUsd,
          profitUsd: shown.profitUsd,
          proceedsUsd: shown.proceedsUsd,
          feeUsd: shown.feeUsd,
          quotedAt: this.now(),
          expiresAt: this.now() + this.limits.manualPreviewMs,
        };
        return this.result(false, "Price moved. Confirm the new sell price and profit.");
      }
      const fill = sellFill({
        cashUsd: this.state.bankrollUsd ?? 0,
        swapUsdValue: quote.swapUsdValue,
        feeUsd: shown.feeUsd,
        uiAmount: shown.ui,
        entryNotionalUsd: position.entryNotionalUsd,
        entryFeeUsd: position.entryFeeUsd,
      });
      if (!fill.ok) {
        this.log(fill.message);
        return this.result(false, fill.message);
      }
      this.state.bankrollUsd = fill.cashUsd;
      this.state.parked = this.state.parked.filter((item) => item.id !== position.id);
      this.state.manualCloses.push(this.closedTrade(position, quote, fill, shown.feeUsd, "manual_confirmed"));
      this.state.manualPreview = null;
      this.log(`execution: manual sell confirmed ${position.symbol} price ${fill.exitPriceUsd} profit ${fill.realizedPnlUsd}`);
      return this.result(true);
    });
  }

  async runBacktest(): Promise<ActionResult> {
    const executionAccurate = executionAccurateBacktest();
    const fetched = await fetchCandleReplayInputs();
    const candleReplay = fetched.ok
      ? replayCandleSession({ candles: fetched.token, solCandles: fetched.sol, limits: this.limits })
      : null;
    return this.enqueue(async () => {
      this.state.lastBacktest = {
        ranAt: this.now(),
        executionAccurate,
        candleReplay,
        fetchNote: fetched.ok ? null : fetched.message,
        pools: fetched.ok ? { token: fetched.tokenPool, sol: fetched.solPool } : null,
      };
      if (!fetched.ok) this.log(fetched.message);
      return this.result(true);
    });
  }

  private async step(): Promise<void> {
    this.abortEntries = new AbortController();
    const signal = this.abortEntries.signal;
    try {
      await this.refreshMarket(signal);
      const session = this.state.current;
      if (session.status === "stopping") {
        await this.flatten();
        return;
      }
      if (this.haltEntries || this.flags.kill || this.flags.takeProfit) {
        if (session.status === "active") {
          await this.beginStop(this.flags.kill ? "kill_switch" : "take_profit_now");
        }
        return;
      }
      if (session.status === "active" && session.approved) {
        await this.manageExits(signal);
        if (this.haltEntries) return;
        // Chain gate finalize takes precedence over other stop triggers when flat:
        // insufficient_capital/session_time must not mask human_gate/chain_complete.
        const gateFirst = this.gateStopReason();
        if (gateFirst && this.state.current.positions.length === 0) {
          await this.beginStop(gateFirst);
          return;
        }
        const trigger = this.stopTrigger();
        if (trigger) await this.beginStop(trigger);
        else if (gateFirst) {
          // Gate reached with positions open: entries halt; exits stay signal-driven.
        } else {
          await this.maybeEnter(signal);
          if (this.haltEntries) return;
          const again = this.stopTrigger();
          if (again) await this.beginStop(again);
        }
      }
      this.markEquityPoint();
    } finally {
      this.abortEntries = null;
      this.emitTick();
      this.persist();
    }
  }

  /** One compact line per tick: SOL price, price feed status and retries, open-position marks. */
  private emitTick(): void {
    const session = this.state.current;
    const now = this.now();
    const sol = this.priceCache.get(SOL_MINT)?.quote ?? null;
    const main = this.tickPrices[0] ?? null;
    this.emit("tick", {
      status: session.status,
      sol: sol ? { usd: sol.usdPrice, ageMs: now - sol.fetchedAt } : null,
      price: main ? { ok: main.ok, status: main.status, attempts: main.attempts } : null,
      extraPriceLookups: Math.max(0, this.tickPrices.length - 1),
      scan: this.lastScan,
      cashUsd: session.cashUsd,
      positions: session.positions.map((position) => {
        const mark = session.marks[position.mint];
        return {
          symbol: position.symbol,
          mint: position.mint,
          markUsd: mark?.usd ?? null,
          markAgeMs: mark ? now - mark.at : null,
          fresh: this.freshMark(position.mint) != null,
          vsEntryPct: mark ? Math.round((mark.usd / position.entryPriceUsd - 1) * 10_000) / 100 : null,
          stopUsd: position.stopPriceUsd,
          takeProfitUsd: position.takeProfitPriceUsd,
          partialTaken: position.partialTaken === true,
          shadowStopUsd: (position.shadow as ShadowStop | undefined)?.stopPriceUsd ?? null,
        };
      }),
    });
  }

  private async refreshMarket(signal?: AbortSignal): Promise<void> {
    const obs = this.state.observability;
    obs.safetyAttempted = 0;
    obs.safetyCompleted = 0;
    obs.jupiterReachable = false;
    obs.liquidityVerified = false;
    this.tickPrices = [];
    const scan = await this.market.scan(signal);
    // Prices never carry over between ticks: a failed lookup must read as missing, not as the last value.
    this.priceCache.clear();
    // One batched price call per tick, made after the scan so marks are as fresh as possible
    // when exits are evaluated: SOL plus every open position.
    const batch = await this.market.prices(this.tickPriceIds(), signal);
    this.ingestPrices(batch);
    const sol = this.priceCache.get(SOL_MINT)?.quote ?? null;
    if (sol && sol.usdPrice > 0) {
      this.solUsd = { usd: sol.usdPrice, at: sol.fetchedAt };
      obs.jupiterReachable = true;
      obs.lastFetchAt = this.now();
      this.clearLimited("sol", "recovered: SOL price available again");
    } else {
      this.logLimited("sol", "no data: SOL price missing");
    }
    this.lastScan = { ok: scan.ok, candidates: scan.ok ? scan.candidates.length : 0, note: scan.note };
    if (scan.ok) {
      this.lastCandidates = scan.candidates;
      obs.note = scan.note;
      obs.candidates = scan.candidates.map((candidate) => ({
        symbol: candidate.symbol,
        mint: candidate.mint,
        priceUsd: candidate.priceUsd,
        liquidityUsd: candidate.liquidityUsd,
        priceChangeH1: candidate.priceChangeH1,
        source: candidate.source,
        fetchedAt: candidate.fetchedAt,
      }));
      obs.liquidityVerified = scan.candidates.some(
        (candidate) => (candidate.liquidityUsd ?? 0) >= this.limits.minLiquidityUsd,
      );
      obs.lastFetchAt = this.now();
    } else {
      this.lastCandidates = [];
      obs.candidates = [];
      obs.note = scan.note;
      this.log(scan.note);
    }
    const cutoff = this.now() - 30 * 60_000;
    for (const [mint, row] of Object.entries(this.state.safetyCache)) {
      if (row.at < cutoff) delete this.state.safetyCache[mint];
    }
  }

  private async manageExits(signal: AbortSignal): Promise<void> {
    const session = this.state.current;
    if (session.status !== "active" || !session.approved) return;
    for (const position of [...session.positions]) {
      if (this.haltEntries || signal.aborted) return;
      // The price comes from this tick's single batched lookup. A mint the API did not return
      // leaves the old mark in place, and evaluateExit refuses any mark older than maxQuoteAgeMs.
      const price = this.priceCache.get(position.mint)?.quote ?? null;
      if (price && price.usdPrice > 0) {
        session.marks[position.mint] = { usd: price.usdPrice, at: price.fetchedAt };
        this.state.observability.jupiterReachable = true;
      }
      const mark = this.freshMark(position.mint);
      this.trackShadow(position, mark);
      if (mark && mark.usd > 0) {
        position.peakMarkUsd = Math.max(position.peakMarkUsd ?? position.entryPriceUsd, mark.usd);
      }
      const decision = evaluateExit({
        mode: "manage",
        stopPriceUsd: position.stopPriceUsd,
        takeProfitPriceUsd: position.takeProfitPriceUsd,
        markUsd: mark?.usd ?? null,
        markAt: mark?.at ?? null,
        now: this.now(),
        maxQuoteAgeMs: this.limits.maxQuoteAgeMs,
      });
      let exitReason: ExitReason | null = decision.exit ? decision.reason : null;
      if (!decision.exit) {
        if (decision.code === "no_data") {
          this.logLimited(`mark:${position.mint}`, `${decision.message} for ${position.symbol}`);
        } else {
          this.clearLimited(`mark:${position.mint}`, `recovered: mark available again for ${position.symbol}`);
          // No stop-loss or take-profit this tick, so the partial take-profit may fire.
          if (decision.code === "hold") await this.maybePartialTakeProfit(position, mark, signal);
          // Ronde 1: after the partial, the remainder exits on a trailing stop
          // 10% below its peak fresh mark.
          if (
            decision.code === "hold" &&
            position.partialTaken === true &&
            mark &&
            position.peakMarkUsd &&
            mark.usd <= position.peakMarkUsd * (1 - this.limits.trailingStopFraction)
          ) {
            exitReason = "trailing_stop";
          }
        }
        if (!exitReason) continue;
      }
      this.clearLimited(`mark:${position.mint}`, `recovered: mark available again for ${position.symbol}`);
      this.emit("exit_trigger", {
        symbol: position.symbol,
        mint: position.mint,
        reason: exitReason,
        markUsd: mark?.usd ?? null,
        stopUsd: position.stopPriceUsd,
        takeProfitUsd: position.takeProfitPriceUsd,
        partialTaken: position.partialTaken === true,
        peakMarkUsd: position.peakMarkUsd ?? null,
      });
      const quote = await this.market.quoteSell(position.mint, position.tokenRaw, signal);
      if (this.haltEntries || signal.aborted) return;
      if (!quote) {
        this.logLimited(`exitquote:${position.mint}`, `no data: exit quote missing for ${position.symbol}`);
        continue;
      }
      this.clearLimited(`exitquote:${position.mint}`);
      // The stop-loss or take-profit already triggered off a fresh token mark, so a missing SOL
      // price may fall back to the last-known one for the fee only.
      const applied = this.applySell(position, quote, exitReason as ExitReason, exitReason === "stop_loss", true);
      if (!applied.ok) this.logLimited(`exitfail:${position.mint}`, applied.message);
    }
  }

  /**
   * Shadow stop for the remaining half after the partial take-profit (entry -5%). Recorded only: it never
   * sells, never touches cash, and never changes what the real stop or take-profit does. The first fresh
   * mark at or below the shadow stop is taken as the hypothetical exit, valued like the real final leg
   * (same remaining cost basis, one entry-sized network fee, no price impact).
   */
  private trackShadow(position: Position, mark: { usd: number; at: number } | null): void {
    try {
      const shadow = position.shadow as ShadowStop | undefined;
      if (!shadow || position.partialTaken !== true || shadow.triggeredAt != null) return;
      if (!mark || !(mark.usd > 0) || mark.usd > shadow.stopPriceUsd) return;
      const ui = rawToUi(position.tokenRaw, position.decimals);
      if (ui == null || ui <= 0) return;
      const fee = position.originalEntryFeeUsd ?? position.entryFeeUsd;
      const proceeds = ui * mark.usd;
      const pnl = roundUsd(proceeds - fee - position.entryNotionalUsd - position.entryFeeUsd);
      position.shadow = {
        ...shadow,
        triggeredAt: this.now(),
        triggerMarkUsd: mark.usd,
        hypotheticalExitPriceUsd: mark.usd,
        hypotheticalProceedsUsd: proceeds,
        hypotheticalFeeUsd: fee,
        hypotheticalFinalLegPnlUsd: pnl,
      };
      this.emit("shadow_trigger", {
        symbol: position.symbol,
        mint: position.mint,
        shadowStopUsd: shadow.stopPriceUsd,
        markUsd: mark.usd,
        realStopUsd: position.stopPriceUsd,
        hypotheticalFinalLegPnlUsd: pnl,
        partialLegPnlUsd: position.partialLeg?.realizedPnlUsd ?? null,
      });
    } catch {
      /* shadow bookkeeping must never disturb trading */
    }
  }

  /**
   * Partial take-profit: once, when the fresh mark is at least +10% over entry, sell 50% of the
   * tokens. It runs only after evaluateExit said "hold", so a stop-loss or take-profit in the same
   * tick always takes precedence for the whole position. Any failed check logs and retries next tick.
   */
  private async maybePartialTakeProfit(
    position: Position,
    mark: { usd: number; at: number } | null,
    signal: AbortSignal,
  ): Promise<void> {
    const key = `partial:${position.id}`;
    const triggered = evaluatePartialTakeProfit({
      entryPriceUsd: position.entryPriceUsd,
      partialTaken: position.partialTaken === true,
      trigger: this.limits.partialTpTrigger,
      markUsd: mark?.usd ?? null,
      markAt: mark?.at ?? null,
      now: this.now(),
      maxQuoteAgeMs: this.limits.maxQuoteAgeMs,
    });
    if (!triggered || !mark) {
      this.clearLimited(`${key}:skip`);
      return;
    }
    const split = splitRaw(position.tokenRaw, this.limits.partialTpFraction);
    const soldUi = split ? rawToUi(split.soldRaw, position.decimals) : null;
    if (!split || soldUi == null || soldUi <= 0) {
      this.logLimited(`${key}:skip`, `partial take-profit skipped for ${position.symbol}: amount too small to split, keeping full position`);
      return;
    }
    // Size check before asking for a quote: the 50% leg must be worth at least the existing
    // minimum position size and more than the network fee, else it is not meaningful.
    const estimate = mark.usd * soldUi;
    const feeGuess = this.solUsd ? networkFeeUsd(this.solUsd.usd, this.limits.networkFeeLamports) : null;
    if (estimate < this.limits.minPositionUsd || (feeGuess != null && estimate <= feeGuess)) {
      this.logLimited(
        `${key}:skip`,
        `partial take-profit skipped for ${position.symbol}: 50% leg about ${estimate.toFixed(4)} is below the minimum size ${this.limits.minPositionUsd} or the fee, keeping full position`,
      );
      return;
    }
    const quote = await this.market.quoteSell(position.mint, split.soldRaw, signal);
    if (this.haltEntries || signal.aborted) return;
    if (!quote) {
      this.logLimited(`${key}:quote`, `no data: partial exit quote missing for ${position.symbol}, will retry next tick`);
      return;
    }
    this.clearLimited(`${key}:quote`);
    const applied = this.applyPartialSell(position, quote, split, mark.usd);
    if (!applied.ok) {
      this.logLimited(`${key}:fail`, `${applied.message}, will retry next tick`, "warn");
      return;
    }
    this.clearLimited(`${key}:fail`);
    if (applied.message === "filled") this.clearLimited(`${key}:skip`);
  }

  /** Sell leg 1 of 2. Cash is credited and the fee charged now; the position stays open with what is left. */
  private applyPartialSell(
    position: Position,
    quote: JupiterQuote,
    split: { soldRaw: string; keptRaw: string },
    markUsd: number,
  ): { ok: boolean; message: string } {
    const age = this.now() - quote.fetchedAt;
    if (age < 0 || age > this.limits.maxQuoteAgeMs) {
      return { ok: false, message: `no data: stale partial exit quote for ${position.symbol}` };
    }
    if (quote.priceImpactFraction > this.limits.maxPriceImpactFraction) {
      return { ok: false, message: `execution: partial take-profit skipped, price impact above cap for ${position.symbol}` };
    }
    const heldUi = rawToUi(position.tokenRaw, position.decimals);
    const soldUi = rawToUi(split.soldRaw, position.decimals);
    const fee = this.exitFeeUsd(position.symbol);
    if (heldUi == null || heldUi <= 0 || soldUi == null || soldUi <= 0 || fee == null) {
      return { ok: false, message: `no data: cannot value the partial exit for ${position.symbol}` };
    }
    const proceeds = quote.swapUsdValue;
    if (!(proceeds >= this.limits.minPositionUsd) || !(proceeds > fee)) {
      this.logLimited(
        `partial:${position.id}:skip`,
        `partial take-profit skipped for ${position.symbol}: quoted proceeds ${proceeds.toFixed(4)} are below the minimum size ${this.limits.minPositionUsd} or the fee ${fee.toFixed(4)}, keeping full position`,
      );
      return { ok: true, message: "skipped" };
    }
    const share = soldUi / heldUi;
    const costNotional = position.entryNotionalUsd * share;
    const costFee = position.entryFeeUsd * share;
    const fill = sellFill({
      cashUsd: this.state.current.cashUsd,
      swapUsdValue: proceeds,
      feeUsd: fee,
      uiAmount: soldUi,
      entryNotionalUsd: costNotional,
      entryFeeUsd: costFee,
    });
    if (!fill.ok) return fill;
    const leg: ExitLeg = {
      kind: "partial_take_profit",
      at: this.now(),
      priceUsd: fill.exitPriceUsd,
      qty: soldUi,
      tokenRaw: split.soldRaw,
      proceedsUsd: proceeds,
      feeUsd: fee,
      realizedPnlUsd: fill.realizedPnlUsd,
      markUsd,
    };
    this.state.current.cashUsd = fill.cashUsd;
    // The same record stays in its slot with what is left. Stop and take-profit prices are untouched.
    position.tokenRaw = split.keptRaw;
    position.entryNotionalUsd = position.entryNotionalUsd - costNotional;
    position.entryFeeUsd = position.entryFeeUsd - costFee;
    position.partialTaken = true;
    position.partialLeg = leg;
    position.shadow = {
      variant: "remainder_stop_entry_minus_5pct",
      stopFraction: SHADOW_REMAINDER_STOP_FRACTION,
      stopPriceUsd: position.entryPriceUsd * (1 - SHADOW_REMAINDER_STOP_FRACTION),
      armedAt: this.now(),
      triggeredAt: null,
      triggerMarkUsd: null,
      hypotheticalExitPriceUsd: null,
      hypotheticalProceedsUsd: null,
      hypotheticalFeeUsd: null,
      hypotheticalFinalLegPnlUsd: null,
    };
    this.emit("partial", {
      symbol: position.symbol,
      mint: position.mint,
      markUsd,
      fillPriceUsd: fill.exitPriceUsd,
      entryPriceUsd: position.entryPriceUsd,
      soldQty: soldUi,
      proceedsUsd: proceeds,
      feeUsd: fee,
      legPnlUsd: fill.realizedPnlUsd,
      priceImpactFraction: quote.priceImpactFraction,
      cashUsd: this.state.current.cashUsd,
    });
    this.emit("shadow_armed", {
      symbol: position.symbol,
      mint: position.mint,
      shadowStopUsd: position.shadow.stopPriceUsd,
      realStopUsd: position.stopPriceUsd,
    });
    this.markEquityPoint();
    this.log(
      `execution: partial take-profit ${position.symbol} sold ${soldUi.toFixed(4)} at ${fill.exitPriceUsd} (mark ${markUsd} >= entry +${Math.round(this.limits.partialTpTrigger * 100)}%), proceeds ${proceeds.toFixed(4)} fee ${fee.toFixed(4)} leg pnl ${fill.realizedPnlUsd.toFixed(4)}; keeping the rest with the same stop and take-profit`,
    );
    return { ok: true, message: "filled" };
  }

  private async maybeEnter(signal: AbortSignal): Promise<void> {
    if (this.haltEntries || signal.aborted) return;
    const session = this.state.current;
    if (session.status !== "active" || !session.approved) return;
    if (session.positions.length >= this.limits.maxOpenPositions) return;
    const fee = this.feeUsd();
    if (fee == null || !this.solUsd) {
      this.logLimited("entry-sol", "no data: cannot size an entry without a SOL price");
      return;
    }
    const equity = this.equityNow();
    if (equity == null) {
      this.logLimited("entry-equity", "no data: equity unmarked, entry skipped");
      return;
    }
    const room = Math.min(equity * this.limits.maxPositionFraction, session.cashUsd - fee);
    if (!(room >= this.limits.minPositionUsd)) return;
    const exclude = new Set(session.positions.map((position) => position.mint));
    for (const [mint, row] of Object.entries(this.state.safetyCache)) {
      if (!row.passed && this.now() - row.at < this.limits.safetyFailCacheMs) exclude.add(mint);
    }
    this.emitEntryEval(exclude);
    const lastStops = lastStopOuts(this.state);
    let reentry: ReentryInfo | null = null;
    let selection = selectCandidate(this.lastCandidates, this.limits, exclude);
    while (selection.ok) {
      const last = lastStops.get(selection.candidate.mint);
      if (!last) break;
      const gate = await this.checkReentry(selection.candidate, last, signal);
      if (this.haltEntries || signal.aborted) return;
      if (gate) {
        reentry = gate;
        break;
      }
      exclude.add(selection.candidate.mint);
      selection = selectCandidate(this.lastCandidates, this.limits, exclude);
    }
    if (!selection.ok) {
      this.log(`analysis: ${selection.message}`);
      return;
    }
    const candidate = selection.candidate;
    if (this.haltEntries || signal.aborted) return;
    this.emit("entry_select", {
      symbol: candidate.symbol,
      mint: candidate.mint,
      priceChangeH1: candidate.priceChangeH1,
      volumeH1Usd: candidate.volumeH1Usd,
      liquidityUsd: candidate.liquidityUsd,
      reentry: reentry != null,
    });
    const checks = await this.safetyFor(candidate, signal);
    if (this.haltEntries || signal.aborted || !checks) return;
    if (!safetyPassed(checks)) {
      const bad = checks.filter((check) => check.status !== "pass").map((check) => `${check.name}:${check.status}`);
      const unverified = checks.some((check) => check.status === "unverified");
      this.emit("entry_blocked", { stage: "safety", symbol: candidate.symbol, mint: candidate.mint, unverified, bad });
      this.log(
        unverified
          ? `no data: safety unverified for ${candidate.symbol} (${bad.join(", ")})`
          : `execution: safety fail ${candidate.symbol} (${bad.join(", ")})`,
      );
      return;
    }
    const lamports = usdToLamports(room, this.solUsd.usd);
    if (lamports == null) {
      this.log("no data: could not convert USD to lamports");
      return;
    }
    const amount = lamports.toString();
    const first = await this.market.quoteBuy(candidate.mint, amount, signal);
    if (this.haltEntries || signal.aborted) return;
    const second = await this.market.quoteBuy(candidate.mint, amount, signal);
    if (this.haltEntries || signal.aborted) return;
    const sell = second
      ? await this.market.quoteSell(candidate.mint, second.outAmount, signal, { entrySpacing: true })
      : null;
    if (this.haltEntries || signal.aborted) return;
    if (first || second || sell) this.state.observability.jupiterReachable = true;
    const simulation = simulationFromQuotes(first, second, sell, this.limits);
    const meta = await this.priceOf(candidate.mint, signal);
    if (this.haltEntries || signal.aborted) return;
    if (meta?.decimals == null) {
      this.log(`no data: token decimals missing for ${candidate.symbol}`);
      return;
    }
    const decision = evaluateEntry(
      {
        now: this.now(),
        cashUsd: session.cashUsd,
        equityUsd: equity,
        openPositions: session.positions.length,
        heldMints: session.positions.map((position) => position.mint),
        mint: candidate.mint,
        requestedNotionalUsd: room,
        feeUsd: fee,
        liquidityUsd: candidate.liquidityUsd,
        safety: checks,
        signalReady: true,
        quote: second ? { ...second, decimals: meta.decimals } : null,
        simulationOk: simulation.ok,
        simulationDetail: simulation.message,
        analysisSuggestedStop: 0,
      },
      this.limits,
    );
    if (!decision.ok) {
      this.emit("entry_blocked", { stage: "execution", symbol: candidate.symbol, mint: candidate.mint, message: decision.message });
      this.log(`execution: ${decision.message}`);
      return;
    }
    if (!second) {
      this.log("no data: entry quote missing");
      return;
    }
    const fill = buyFill({
      cashUsd: session.cashUsd,
      swapUsdValue: second.swapUsdValue,
      feeUsd: fee,
      outAmountRaw: second.outAmount,
      decimals: meta.decimals,
    });
    if (!fill.ok) {
      this.log(`execution: ${fill.message}`);
      return;
    }
    const entryContext: EntryContext = {
      source: candidate.source,
      origin: candidate.origin ?? null,
      priceChangeH1: candidate.priceChangeH1,
      volumeH1Usd: candidate.volumeH1Usd,
      liquidityUsd: candidate.liquidityUsd,
      buysH1: candidate.buysH1,
      sellsH1: candidate.sellsH1,
      priceImpactFraction: second.priceImpactFraction,
      quoteSlippageBps: second.slippageBps,
      quoteDivergenceFraction: first ? fractionGap(first.outAmount, second.outAmount) : null,
      solUsd: this.solUsd.usd,
      isReentry: reentry != null,
      reentryLastStopEntryUsd: reentry?.lastStopEntryUsd ?? null,
      reentryPriceUsd: reentry?.priceUsd ?? null,
      reentryM15Buys: reentry?.buys ?? null,
      reentryM15Sells: reentry?.sells ?? null,
    };
    const position = buildPosition({
      id: rid("pos"),
      mint: candidate.mint,
      symbol: candidate.symbol,
      tokenRaw: fill.tokenRaw,
      decimals: meta.decimals,
      entryNotionalUsd: fill.entryNotionalUsd,
      entryFeeUsd: fill.entryFeeUsd,
      stopLossFraction: decision.stopLossFraction,
      takeProfitFraction: decision.takeProfitFraction,
      openedAt: this.now(),
      priceImpactFraction: second.priceImpactFraction,
      routeLabel: second.routeLabel,
      source: candidate.source,
      entryContext,
    });
    session.cashUsd = fill.cashUsd;
    session.positions.push(position);
    session.marks[position.mint] = { usd: position.entryPriceUsd, at: this.now() };
    this.markEquityPoint();
    this.emit("entry_opened", {
      symbol: position.symbol,
      mint: position.mint,
      entryPriceUsd: position.entryPriceUsd,
      notionalUsd: position.entryNotionalUsd,
      feeUsd: position.entryFeeUsd,
      stopUsd: position.stopPriceUsd,
      takeProfitUsd: position.takeProfitPriceUsd,
      cashUsd: session.cashUsd,
      entryContext,
    });
    this.log(
      `execution: opened ${position.symbol} notional ${position.entryNotionalUsd.toFixed(4)} stop ${position.stopPriceUsd}`,
    );
  }

  /**
   * Decision log only: how every scanned candidate fared against the signal filter this tick, with the
   * reason for each fail. Counts for all, full rows for the ones that pass, and up to 8 near misses.
   * It re-applies the filter's predicates and never influences the selection.
   */
  private emitEntryEval(exclude: ReadonlySet<string>): void {
    try {
      const rows = candidateVerdicts(this.lastCandidates, this.limits, exclude);
      const counts: Record<string, number> = {};
      for (const row of rows) counts[row.verdict] = (counts[row.verdict] ?? 0) + 1;
      const compact = (row: (typeof rows)[number]) => ({
        s: row.symbol,
        m: row.mint,
        h1: row.priceChangeH1,
        vol: row.volumeH1Usd,
        liq: row.liquidityUsd,
        b: row.buysH1,
        sl: row.sellsH1,
        v: row.verdict,
      });
      this.emit("entry_eval", {
        scanned: rows.length,
        counts,
        passing: rows.filter((row) => row.verdict === "pass").map(compact),
        nearMisses: rows
          .filter((row) => row.verdict !== "pass" && row.verdict !== "fields_missing")
          .sort((a, b) => (b.priceChangeH1 ?? 0) - (a.priceChangeH1 ?? 0))
          .slice(0, 8)
          .map(compact),
      });
    } catch {
      /* diagnostics only */
    }
  }

  /**
   * Conditional re-entry after a stop-loss on this mint. Returns the evidence when entry is allowed,
   * or null (and logs why) when not. The only condition is more buys than sells over the last 15
   * minutes (GeckoTerminal); missing or stale m15 data blocks. The earlier price condition ("price above
   * the last stopped entry") was removed on the owner's approval, Dec 6 2026. The normal safety and
   * execution checks still run afterwards, unchanged. Every decision is written to the decision log
   * with its inputs, including repeated blocks that the 60-line activity log rate-limits.
   */
  private async checkReentry(
    candidate: Candidate,
    last: LastStop,
    signal: AbortSignal,
  ): Promise<ReentryInfo | null> {
    const now = this.now();
    const flow = await this.market.flowM15(candidate.mint, candidate.pairAddress, signal);
    if (this.haltEntries || signal.aborted) return null;
    const checkedAt = this.now();
    const flowCheck = reentryFlowCheck({
      symbol: candidate.symbol,
      priceUsd: candidate.priceUsd,
      flow,
      now: checkedAt,
      maxAgeMs: this.limits.maxQuoteAgeMs,
    });
    const inputs = {
      symbol: candidate.symbol,
      mint: candidate.mint,
      lastStopEntryUsd: last.entryPriceUsd,
      lastStopClosedAt: last.closedAt,
      scanPriceUsd: candidate.priceUsd,
      m15Buys: flow?.buys ?? null,
      m15Sells: flow?.sells ?? null,
      m15AgeMs: flow ? checkedAt - flow.fetchedAt : null,
    };
    if (!flowCheck.ok || !flow) {
      const code = flowCheck.ok ? "data_missing" : flowCheck.code;
      const message = flowCheck.ok ? "re-entry blocked: data missing (m15 buys/sells)" : flowCheck.message;
      this.logReentry(candidate.mint, code, message, now);
      this.emit("reentry", { decision: "blocked", code, message, ...inputs });
      return null;
    }
    const message = reentryAllowedMessage(candidate.symbol, candidate.priceUsd, last.entryPriceUsd, flow);
    this.log(message);
    this.emit("reentry", { decision: "allowed", code: "ok", message, ...inputs });
    return { lastStopEntryUsd: last.entryPriceUsd, priceUsd: candidate.priceUsd, buys: flow.buys, sells: flow.sells };
  }

  /** Blocked lines: one per mint and reason every 5 minutes, so a blocked token does not flood the log. */
  private logReentry(mint: string, outcome: string, message: string, now: number): void {
    const key = `${mint}|${outcome}`;
    const prior = this.reentryLogged.get(key);
    if (prior != null && now - prior < 5 * 60_000) return;
    this.reentryLogged.set(key, now);
    this.log(message);
  }

  private async safetyFor(candidate: Candidate, signal: AbortSignal): Promise<SafetyCheck[] | null> {
    const cached = this.state.safetyCache[candidate.mint];
    if (cached?.passed && this.now() - cached.at <= this.limits.safetyPassCacheMs) {
      this.state.observability.safetyAttempted += 1;
      this.state.observability.safetyCompleted += 1;
      return cached.checks;
    }
    const checks = await this.market.safety(candidate, signal);
    if (this.haltEntries || signal.aborted) return null;
    this.state.observability.safetyAttempted += 1;
    if (safetyComplete(checks)) {
      this.state.observability.safetyCompleted += 1;
      this.state.safetyCache[candidate.mint] = {
        at: this.now(),
        checks,
        passed: safetyPassed(checks),
      };
    }
    return checks;
  }

  private async beginStop(reason: StopReason): Promise<void> {
    const session = this.state.current;
    if (session.status !== "active" && session.status !== "stopping") return;
    if (session.status === "active") {
      session.status = "stopping";
      session.stopReason = reason;
      this.log(`session stopping: ${reason}`);
    } else if (reason === "kill_switch" || reason === "take_profit_now") {
      session.stopReason = reason;
    }
    await this.flatten();
  }

  private async flatten(): Promise<void> {
    const session = this.state.current;
    const reason = exitReasonFor(session.stopReason);
    for (const position of [...session.positions]) {
      const quote = await this.market.quoteSell(position.mint, position.tokenRaw);
      if (!quote) {
        this.log(`no data: close quote missing for ${position.symbol}`);
        continue;
      }
      const applied = this.applySell(position, quote, reason, true);
      if (!applied.ok) this.log(applied.message);
    }
    if (session.positions.length === 0) this.finalize();
  }

  private applySell(
    position: Position,
    quote: JupiterQuote,
    reason: ExitReason,
    ignoreImpact: boolean,
    triggeredFromFreshMark = false,
  ): { ok: boolean; message: string } {
    const age = this.now() - quote.fetchedAt;
    if (age < 0 || age > this.limits.maxQuoteAgeMs) {
      return { ok: false, message: `no data: stale exit quote for ${position.symbol}` };
    }
    if (!ignoreImpact && quote.priceImpactFraction > this.limits.maxPriceImpactFraction) {
      return { ok: false, message: `execution: take-profit skipped, price impact above cap for ${position.symbol}` };
    }
    const ui = rawToUi(position.tokenRaw, position.decimals);
    const fee = triggeredFromFreshMark ? this.exitFeeUsd(position.symbol) : this.feeUsd();
    if (ui == null || ui <= 0 || fee == null) {
      return { ok: false, message: `no data: cannot value the exit for ${position.symbol}` };
    }
    const fill = sellFill({
      cashUsd: this.state.current.cashUsd,
      swapUsdValue: quote.swapUsdValue,
      feeUsd: fee,
      uiAmount: ui,
      entryNotionalUsd: position.entryNotionalUsd,
      entryFeeUsd: position.entryFeeUsd,
    });
    if (!fill.ok) return fill;
    this.state.current.cashUsd = fill.cashUsd;
    this.state.current.positions = this.state.current.positions.filter((item) => item.id !== position.id);
    const trade = this.closedTrade(position, quote, fill, fee, reason);
    this.state.current.trades.push(trade);
    this.markEquityPoint();
    this.emit("exit", {
      symbol: position.symbol,
      mint: position.mint,
      reason,
      entryPriceUsd: position.entryPriceUsd,
      finalLegPriceUsd: fill.exitPriceUsd,
      stopUsd: position.stopPriceUsd,
      takeProfitUsd: position.takeProfitPriceUsd,
      priceImpactFraction: quote.priceImpactFraction,
      feeUsd: fee,
      tradePnlUsd: trade.realizedPnlUsd,
      finalLegPnlUsd: fill.realizedPnlUsd,
      legs: trade.legs ? trade.legs.length : 1,
      heldMs: trade.closedAt - trade.openedAt,
      cashUsd: this.state.current.cashUsd,
    });
    if (trade.shadow) this.emit("shadow_result", { symbol: position.symbol, mint: position.mint, ...trade.shadow });
    this.log(
      `execution: closed ${position.symbol} ${reason} pnl ${trade.realizedPnlUsd.toFixed(4)}${trade.legs ? ` (2 legs: partial ${trade.legs[0]?.realizedPnlUsd.toFixed(4)} + final ${trade.legs[1]?.realizedPnlUsd.toFixed(4)})` : ""}`,
    );
    return { ok: true, message: "filled" };
  }

  private finalize(): void {
    const session = this.state.current;
    if ((session.status !== "stopping" && session.status !== "active") || session.positions.length > 0) return;
    const stoppedAt = this.now();
    session.status = "stopped";
    session.approved = false;
    session.stoppedAt = stoppedAt;
    session.pendingGoalUsd = null;
    session.cashUsd = roundUsd(session.cashUsd);
    this.state.bankrollUsd = session.cashUsd;
    const pnls = session.trades.map((trade) => trade.realizedPnlUsd);
    const wins = pnls.filter((pnl) => pnl > 0).length;
    const prior = this.state.history.flatMap((report) => report.trades.map((trade) => trade.realizedPnlUsd));
    const manual = this.state.manualCloses.map((trade) => trade.realizedPnlUsd);
    const lifetime = [...prior, ...pnls, ...manual];
    const report: SessionReport = {
      id: session.id ?? rid("ses"),
      startedAt: session.startedAt ?? stoppedAt,
      stoppedAt,
      stopReason: session.stopReason ?? "unknown",
      sessionMs: session.sessionMs,
      startingCashUsd: session.startingCashUsd,
      finalCashUsd: session.cashUsd,
      pnlUsd: roundUsd(session.cashUsd - session.startingCashUsd),
      tradeCount: session.trades.length,
      wins,
      winRate: winRate(pnls),
      evUsd: expectedValue(pnls),
      maxDrawdown: maxDrawdownFraction(session.equityCurve),
      sessionConfidence: confidenceScore(wins, session.trades.length),
      lifetimeConfidence: confidenceScore(lifetime.filter((pnl) => pnl > 0).length, lifetime.length),
      readiness: readinessScore({
        lastFetchAt: this.state.observability.lastFetchAt,
        now: stoppedAt,
        safetyAttempted: this.state.observability.safetyAttempted,
        safetyCompleted: this.state.observability.safetyCompleted,
        liquidityVerified: this.state.observability.liquidityVerified,
        jupiterReachable: this.state.observability.jupiterReachable,
      }),
      trades: session.trades.map((trade) => toTradeReport(trade)),
    };
    this.state.history.push(report);
    if (this.state.history.length > this.limits.maxHistory) {
      this.state.history.splice(0, this.state.history.length - this.limits.maxHistory);
    }
    this.haltEntries = false;
    this.flags = { kill: false, takeProfit: false };
    this.log(
      `session stopped: ${report.stopReason} final balance ${report.finalCashUsd.toFixed(2)} pnl ${report.pnlUsd.toFixed(2)} trades ${report.tradeCount}`,
    );
  }

  private lifetimeClosedTrades(): number {
    return (
      this.state.history.reduce((sum, report) => sum + report.trades.length, 0) +
      this.state.current.trades.length +
      this.state.manualCloses.length
    );
  }

  /** Chain gate: reached when lifetime closed trades hit this session's gate target. */
  private gateStopReason(): StopReason | null {
    const target = this.state.current.gateTarget;
    if (target == null || this.lifetimeClosedTrades() < target) return null;
    return target >= this.limits.chainCompleteTrades ? "chain_complete" : "human_gate";
  }

  private stopTrigger(): StopReason | null {
    const session = this.state.current;
    if (session.startedAt == null) return null;
    return sessionStopTrigger({
      now: this.now(),
      startedAt: session.startedAt,
      sessionMs: session.sessionMs ?? this.limits.sessionMs,
      equityUsd: this.equityNow(),
      goalUsd: activeGoal(session.goalUsd, session.pendingGoalUsd),
      cashUsd: session.cashUsd,
      openPositions: session.positions.length,
      minPositionUsd: this.limits.minPositionUsd,
      kill: this.flags.kill,
      takeProfitNow: this.flags.takeProfit,
    });
  }

  private equityNow(): number | null {
    return markToMarket(
      this.state.current.cashUsd,
      this.state.current.positions,
      this.state.current.marks,
      this.now(),
      this.limits.maxQuoteAgeMs,
    );
  }

  private freshMark(mint: string): { usd: number; at: number } | null {
    const mark = this.state.current.marks[mint];
    if (!mark || !(mark.usd > 0)) return null;
    const age = this.now() - mark.at;
    if (age < 0 || age > this.limits.maxQuoteAgeMs) return null;
    return mark;
  }

  private feeUsd(): number | null {
    if (!this.solUsd) return null;
    const age = this.now() - this.solUsd.at;
    if (age < 0 || age > this.limits.maxQuoteAgeMs) return null;
    return networkFeeUsd(this.solUsd.usd, this.limits.networkFeeLamports);
  }

  /**
   * Network fee for an exit that already triggered off a fresh token mark. Prefers the fresh SOL
   * price. If SOL is missing, the last-known SOL price is used for the fee only, and only while it
   * is at most exitFeeSolMaxAgeMs old. Older than that, the exit stays blocked (fail closed).
   */
  private exitFeeUsd(symbol: string): number | null {
    const fresh = this.feeUsd();
    if (fresh != null) return fresh;
    if (!this.solUsd) return null;
    const age = this.now() - this.solUsd.at;
    if (age < 0 || age > this.limits.exitFeeSolMaxAgeMs) {
      this.logLimited(
        `exitfee:${symbol}`,
        `no data: SOL price is ${Math.round(age / 1000)}s old, older than ${Math.round(this.limits.exitFeeSolMaxAgeMs / 1000)}s, exit for ${symbol} stays blocked`,
        "warn",
      );
      return null;
    }
    this.logLimited(
      `exitfee:${symbol}`,
      `exit fee for ${symbol} valued with last-known SOL price (${Math.round(age / 1000)}s old); token mark and quote are fresh`,
      "warn",
    );
    return networkFeeUsd(this.solUsd.usd, this.limits.networkFeeLamports);
  }

  /** Tokens to price in this tick's single batched call: SOL plus every open position. */
  private tickPriceIds(): string[] {
    const session = this.state.current;
    const open = session.status === "active" || session.status === "stopping" ? session.positions : [];
    return [...new Set([SOL_MINT, ...open.map((position) => position.mint)])];
  }

  private ingestPrices(batch: PriceBatch): void {
    const at = this.now();
    for (const [mint, quote] of batch.prices) this.priceCache.set(mint, { quote, at });
    this.recordPriceLookup(batch, at);
    if (!batch.ok) {
      const how = batch.status != null ? `http ${batch.status}` : (batch.error ?? "no response");
      this.logLimited(
        "pricehttp",
        `no data: jupiter price api ${how}${batch.retried ? " (retried once)" : ""}`,
        "warn",
      );
    } else {
      this.clearLimited("pricehttp", "recovered: jupiter price api answering again");
    }
  }

  /** Feed counters and decision-log lines for one price lookup, including whether each retry worked. */
  private recordPriceLookup(batch: PriceBatch, at: number): void {
    const attempts = batch.attempts ?? [{ attempt: 1, status: batch.status, ok: batch.ok, delayMs: 0, ms: 0 }];
    this.tickPrices.push({ ok: batch.ok, status: batch.status, attempts });
    this.feed.lookups += 1;
    this.feed.lastLookupAt = at;
    this.feed.lastStatus = batch.status;
    if (!batch.ok) this.feed.lookupsFailed += 1;
    if (attempts[0] && !attempts[0].ok) this.feed.firstAttemptFailures += 1;
    const retries = attempts.slice(1);
    this.feed.retriesAttempted += retries.length;
    this.feed.retriesSucceeded += retries.filter((row) => row.ok).length;
    this.feed.retriesFailed += retries.filter((row) => !row.ok).length;
    if (retries.length > 0 || !batch.ok) {
      this.emit("price_retry", {
        ok: batch.ok,
        status: batch.status,
        error: batch.error,
        attempts,
        retriesSucceeded: retries.filter((row) => row.ok).length,
        retriesFailed: retries.filter((row) => !row.ok).length,
      });
    }
  }

  /**
   * Price for one mint. Reuses a price fetched in this tick (at most 5 s old), otherwise one
   * batched call for that mint. Used for entry candidates only.
   */
  private async priceOf(mint: string, signal: AbortSignal): Promise<PriceQuote | null> {
    const hit = this.priceCache.get(mint);
    if (hit && this.now() - hit.at <= 5_000) return hit.quote;
    const batch = await this.market.prices([mint], signal);
    if (this.haltEntries || signal.aborted) return null;
    this.ingestPrices(batch);
    return batch.prices.get(mint) ?? null;
  }

  /**
   * "No data" lines repeat every tick while a feed is down. Write the first one at once, then at
   * most one per minute per key with a count of the ones held back, so errors stay visible.
   */
  private logLimited(key: string, message: string, level: "info" | "warn" = "info"): void {
    const now = this.now();
    const row = this.limitedLogs.get(key);
    if (row && now - row.at < 60_000) {
      row.suppressed += 1;
      return;
    }
    const extra = row && row.suppressed > 0 ? ` (+${row.suppressed} more in the last minute)` : "";
    this.limitedLogs.set(key, { at: now, suppressed: 0 });
    this.log(`${message}${extra}`, level);
  }

  /** The condition cleared: forget the key so the next failure logs at once, and say it recovered. */
  private clearLimited(key: string, recovered?: string): void {
    if (this.limitedLogs.delete(key) && recovered) this.log(recovered);
  }

  private async rememberSol(): Promise<void> {
    const sol = await this.market.solPrice();
    if (sol && sol.usdPrice > 0) this.solUsd = { usd: sol.usdPrice, at: this.now() };
  }

  private shownSell(position: Position, quote: JupiterQuote | null) {
    if (!quote || !(quote.swapUsdValue > 0)) return null;
    const age = this.now() - quote.fetchedAt;
    if (age < 0 || age > this.limits.maxQuoteAgeMs) return null;
    const ui = rawToUi(position.tokenRaw, position.decimals);
    const fee = this.feeUsd();
    if (ui == null || ui <= 0 || fee == null) return null;
    return {
      ui,
      feeUsd: fee,
      proceedsUsd: quote.swapUsdValue,
      priceUsd: quote.swapUsdValue / ui,
      profitUsd: roundUsd(quote.swapUsdValue - fee - position.entryNotionalUsd - position.entryFeeUsd),
    };
  }

  private closedTrade(
    position: Position,
    quote: JupiterQuote,
    fill: { exitPriceUsd: number; realizedPnlUsd: number },
    fee: number,
    reason: ExitReason,
  ): ClosedTrade {
    const partial = position.partialLeg;
    const closedAt = this.now();
    // The open-position shadow tracker is not part of a closed record; only the result is kept.
    const base = { ...position } as Omit<Position, "shadow">;
    delete (base as Position).shadow;
    if (!partial) {
      return {
        ...base,
        exitPriceUsd: fill.exitPriceUsd,
        exitNotionalUsd: quote.swapUsdValue,
        exitFeeUsd: fee,
        exitPriceImpactFraction: quote.priceImpactFraction,
        realizedPnlUsd: fill.realizedPnlUsd,
        exitReason: reason,
        closedAt,
      };
    }
    // One trade, two legs: the full original position, results summed over both legs.
    const finalUi = rawToUi(position.tokenRaw, position.decimals) ?? 0;
    const finalLeg: ExitLeg = {
      kind: "final",
      at: closedAt,
      priceUsd: fill.exitPriceUsd,
      qty: finalUi,
      tokenRaw: position.tokenRaw,
      proceedsUsd: quote.swapUsdValue,
      feeUsd: fee,
      realizedPnlUsd: fill.realizedPnlUsd,
    };
    const totalProceeds = partial.proceedsUsd + quote.swapUsdValue;
    const totalUi = partial.qty + finalUi;
    // Shadow stop (logging only): what the trade would have made had the remaining half been stopped
    // at entry -5%. If the shadow never triggered, the hypothetical outcome equals the real one.
    const tracker = position.shadow as ShadowStop | undefined;
    let shadow: ShadowResult | undefined;
    if (tracker) {
      const triggered = tracker.triggeredAt != null && tracker.hypotheticalFinalLegPnlUsd != null;
      const hypotheticalFinal = triggered ? (tracker.hypotheticalFinalLegPnlUsd as number) : fill.realizedPnlUsd;
      const hypotheticalTrade = roundUsd(partial.realizedPnlUsd + hypotheticalFinal);
      const actualTrade = roundUsd(partial.realizedPnlUsd + fill.realizedPnlUsd);
      shadow = {
        ...tracker,
        closedAt,
        actualReason: reason,
        actualFinalPriceUsd: fill.exitPriceUsd,
        actualFinalLegPnlUsd: fill.realizedPnlUsd,
        hypotheticalTradePnlUsd: hypotheticalTrade,
        actualTradePnlUsd: actualTrade,
        deltaUsd: roundUsd(hypotheticalTrade - actualTrade),
      };
    }
    return {
      ...base,
      ...(shadow ? { shadow } : {}),
      tokenRaw: position.originalTokenRaw ?? (BigInt(position.tokenRaw) + BigInt(partial.tokenRaw)).toString(),
      entryNotionalUsd: position.originalEntryNotionalUsd ?? position.entryNotionalUsd,
      entryFeeUsd: position.originalEntryFeeUsd ?? position.entryFeeUsd,
      exitPriceUsd: totalUi > 0 ? totalProceeds / totalUi : fill.exitPriceUsd,
      exitNotionalUsd: totalProceeds,
      exitFeeUsd: partial.feeUsd + fee,
      exitPriceImpactFraction: quote.priceImpactFraction,
      realizedPnlUsd: roundUsd(partial.realizedPnlUsd + fill.realizedPnlUsd),
      exitReason: reason,
      closedAt,
      legs: [partial, finalLeg],
    };
  }

  private markEquityPoint(): void {
    const equity = this.equityNow();
    if (equity == null) return;
    this.state.current.equityCurve.push(equity);
    if (this.state.current.equityCurve.length > 2_000) {
      this.state.current.equityCurve.splice(0, this.state.current.equityCurve.length - 2_000);
    }
  }

  private log(message: string, level: "info" | "warn" = "info"): void {
    this.emit("activity", { level, message });
    this.state.activity.push({ at: this.now(), level, message });
    if (this.state.activity.length > this.limits.maxActivity) {
      this.state.activity.splice(0, this.state.activity.length - this.limits.maxActivity);
    }
  }

  private persist(): void {
    try {
      this.write?.(this.state);
    } catch (error) {
      console.error("state persist failed", error instanceof Error ? error.message : "error");
    }
  }

  private result(ok: boolean, error?: string): ActionResult {
    this.persist();
    return { ok, error, view: present(this.state, this.now(), this.diagnostics()) };
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
