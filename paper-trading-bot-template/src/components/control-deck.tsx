"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { copy, type Lang } from "@/lib/i18n";
import type { ViewState } from "@/lib/engine/present";

type BacktestBody = {
  executionAccurate?: {
    tradeCount: number;
    evUsd: number | null;
    winRate: number | null;
    maxDrawdown: number | null;
    reason: string;
  };
  candleReplay?: {
    tradeCount: number;
    evUsd: number | null;
    winRate: number | null;
    maxDrawdown: number | null;
    candlesUsed: number;
    note: string;
    label: string;
    skipsNoData: number;
    fillModel: string;
  } | null;
  fetchNote?: string | null;
};

function money(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "no data";
  return value.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

function price(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "no data";
  if (value !== 0 && Math.abs(value) < 0.01) return `$${value.toExponential(3)}`;
  return `$${value.toLocaleString("en-US", { maximumFractionDigits: 6 })}`;
}

function score(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${value.toFixed(1)}%`;
}

function ratio(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(1)}%`;
}

function clock(ms: number | null): string {
  if (ms == null) return "—";
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return [hours, minutes, seconds].map((part) => String(part).padStart(2, "0")).join(":");
}

function when(stamp: number): string {
  return new Date(stamp).toLocaleString();
}

function asBacktest(value: unknown): BacktestBody | null {
  if (!value || typeof value !== "object") return null;
  return value as BacktestBody;
}

export function ControlDeck() {
  const [lang, setLang] = useState<Lang>("en");
  const [view, setView] = useState<ViewState | null>(null);
  const [authed, setAuthed] = useState(false);
  const [booting, setBooting] = useState(true);
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [goalInput, setGoalInput] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [now, setNow] = useState(0);
  const text = copy[lang];

  useEffect(() => {
    document.documentElement.lang = lang === "id" ? "id" : "en";
  }, [lang]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (!authed) return;
    let stop = false;
    const pull = async () => {
      try {
        const response = await fetch("/api/state", { cache: "no-store" });
        if (response.status === 401) {
          setAuthed(false);
          setBooting(false);
          return;
        }
        const body = (await response.json()) as { view?: ViewState };
        if (!stop && body.view) {
          setView(body.view);
          setMessage(null);
        }
      } catch {
        if (!stop) setMessage(text.retry);
      } finally {
        if (!stop) setBooting(false);
      }
    };
    void pull();
    const id = window.setInterval(() => void pull(), 2000);
    return () => {
      stop = true;
      window.clearInterval(id);
    };
  }, [authed, text.retry]);

  async function login(event: FormEvent) {
    event.preventDefault();
    setBusy("login");
    setMessage(null);
    const response = await fetch("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password }),
    });
    setBusy(null);
    if (!response.ok) {
      setMessage(text.wrongPassword);
      return;
    }
    setPassword("");
    setAuthed(true);
    setBooting(true);
  }

  async function act(name: string, path: string, body?: unknown) {
    setBusy(name);
    setMessage(null);
    try {
      const response = await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      const payload = (await response.json()) as { ok?: boolean; error?: string; view?: ViewState };
      if (response.status === 401) {
        setAuthed(false);
        return;
      }
      if (payload.view) setView(payload.view);
      if (payload.error) setMessage(payload.error);
    } catch {
      setMessage(text.retry);
    } finally {
      setBusy(null);
    }
  }

  const languageToggle = (
    <div className="flex gap-2" aria-label={text.language}>
      {(["en", "id"] as const).map((code) => (
        <Button key={code} type="button" size="sm" variant={lang === code ? "default" : "outline"} onClick={() => setLang(code)}>
          {code.toUpperCase()}
        </Button>
      ))}
    </div>
  );

  if (!authed) {
    return (
      <main className="mx-auto flex min-h-dvh w-full max-w-lg flex-col justify-center gap-6 px-4 py-8">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-sm text-primary">{text.banner}</p>
            <h1 className="mt-2 text-4xl font-semibold tracking-tight">{text.title}</h1>
            <p className="mt-2 text-muted-foreground">{text.subtitle}</p>
          </div>
          {languageToggle}
        </div>
        <Card>
          <CardContent className="pt-4">
            <form className="flex flex-col gap-3" onSubmit={login}>
              <label className="text-sm text-muted-foreground" htmlFor="password">
                {text.password}
              </label>
              <Input
                id="password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
              <Button type="submit" size="lg" disabled={busy === "login" || password.length === 0}>
                {text.unlock}
              </Button>
              {message ? <p className="text-sm text-red-300">{message}</p> : null}
            </form>
          </CardContent>
        </Card>
      </main>
    );
  }

  if (booting || !view) {
    return <main className="mx-auto flex min-h-dvh max-w-lg items-center px-4 text-muted-foreground">{text.loading}</main>;
  }

  const session = view.session;
  const running = session.status === "active" || session.status === "stopping";
  const headlineMissing = running && session.equityUsd == null;
  const headline = running ? session.equityUsd : session.status === "stopped" ? session.cashUsd : view.nextStartingCashUsd;
  const clockNow = now || view.serverNow;
  const remaining = running && session.endsAt ? Math.max(0, session.endsAt - clockNow) : null;
  const progress =
    headline == null || session.goalUsd <= 0 ? 0 : Math.min(100, (headline / session.goalUsd) * 100);
  const backtest = asBacktest(view.backtest);
  const longTermBase = running && session.equityUsd != null ? session.equityUsd : view.nextStartingCashUsd;
  const longTermPct = Math.min(100, (longTermBase / view.longTermTargetUsd) * 100);

  return (
    <div className="min-h-dvh pb-36">
      <main className="mx-auto flex w-full max-w-lg flex-col gap-4 px-4 py-4">
        <header className="flex items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge>PAPER</Badge>
              <Badge variant="muted">{session.status}</Badge>
            </div>
            <h1 className="mt-2 text-3xl font-semibold tracking-tight">{text.title}</h1>
            <p className="text-sm text-muted-foreground">{text.banner}</p>
          </div>
          <div className="flex flex-col items-end gap-2">
            {languageToggle}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                void fetch("/api/logout", { method: "POST" }).then(() => {
                  setAuthed(false);
                  setView(null);
                });
              }}
            >
              {text.logout}
            </Button>
          </div>
        </header>

        <p className="text-sm text-muted-foreground">{text.outside}</p>
        {message ? <p className="rounded-xl border border-border bg-card px-3 py-2 text-sm">{message}</p> : null}

        <Card>
          <CardHeader>
            <CardTitle>{text.balance}</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="font-mono text-5xl font-semibold tracking-tight tabular-nums" aria-live="polite">
              {headlineMissing ? text.equityMissing : money(headline)}
            </p>
            <div className="mt-3 grid grid-cols-2 gap-3 text-sm">
              <div>
                <p className="text-muted-foreground">{text.cash}</p>
                <p className="font-mono text-lg tabular-nums">{money(running || session.status === "stopped" ? session.cashUsd : view.nextStartingCashUsd)}</p>
              </div>
              <div>
                <p className="text-muted-foreground">{text.sessionPnl}</p>
                <p className="font-mono text-lg tabular-nums">{money(session.pnlUsd)}</p>
              </div>
            </div>
            <p className="mt-3 text-xs text-muted-foreground">
              {text.longTerm}:{" "}
              {view.bankrollUsd != null && view.bankrollUsd !== view.nextStartingCashUsd
                ? `${money(view.bankrollUsd)} → ${money(view.nextStartingCashUsd)}`
                : money(view.bankrollUsd ?? view.nextStartingCashUsd)}
            </p>
            <div className="mt-2 h-2 overflow-hidden rounded-full bg-white/10" role="meter" aria-valuenow={longTermPct} aria-valuemin={0} aria-valuemax={100} aria-label={text.longTerm}>
              <div className="h-full bg-primary" style={{ width: `${longTermPct}%` }} />
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {money(longTermBase)} / {money(view.longTermTargetUsd)}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{text.goal}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <div className="flex items-end justify-between gap-3">
              <p className="font-mono text-3xl tabular-nums">{money(running ? headline : view.nextStartingCashUsd)}</p>
              <p className="text-right text-sm text-muted-foreground">
                {text.goal} {money(session.goalUsd)}
                <br />
                {text.remaining} {running ? clock(remaining) : text.notRunning}
              </p>
            </div>
            <div className="h-3 overflow-hidden rounded-full bg-white/10" role="meter" aria-valuenow={Math.round(progress)} aria-valuemin={0} aria-valuemax={100} aria-label={text.goal}>
              <div className="h-full bg-[#f0c14a]" style={{ width: `${progress}%` }} />
            </div>
            {running ? (
              <div className="flex flex-col gap-2">
                <Input
                  inputMode="decimal"
                  placeholder={text.goalPlaceholder}
                  value={goalInput}
                  onChange={(event) => setGoalInput(event.target.value)}
                  aria-label={text.goalPlaceholder}
                />
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy != null}
                  onClick={() => void act("goal", "/api/session/goal", { action: "stage", goalUsd: Number(goalInput) })}
                >
                  {text.stage}
                </Button>
              </div>
            ) : null}
            {session.pendingGoalUsd != null ? (
              <div className="rounded-xl border border-[#f0c14a]/40 bg-[#f0c14a]/10 p-3">
                <p className="text-sm">{text.pending}</p>
                <p className="mt-1 font-mono text-2xl text-[#f0c14a]">{money(session.pendingGoalUsd)}</p>
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <Button type="button" disabled={busy != null} onClick={() => void act("confirm-goal", "/api/session/goal", { action: "confirm" })}>
                    {text.confirm}
                  </Button>
                  <Button type="button" variant="outline" disabled={busy != null} onClick={() => void act("cancel-goal", "/api/session/goal", { action: "cancel" })}>
                    {text.cancel}
                  </Button>
                </div>
              </div>
            ) : null}
          </CardContent>
        </Card>

        <div className="flex flex-col gap-3">
          <Button type="button" size="lg" className="h-auto min-h-14 w-full whitespace-normal px-4 py-3 text-center" disabled={running || busy != null} onClick={() => void act("start", "/api/session/start")}>
            {running ? text.running : text.start}
          </Button>
          <Button type="button" size="lg" variant="outline" className="h-auto min-h-14 w-full whitespace-normal px-4 py-3 text-center" disabled={!running || busy != null} onClick={() => void act("tp", "/api/session/take-profit")}>
            {text.takeProfit}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">{text.takeProfitHint}</p>

        <Card>
          <CardHeader>
            <CardTitle>{text.metrics}</CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="grid grid-cols-2 gap-3">
              <Metric label={text.open} value={String(view.metrics.openPositions)} />
              <Metric label={text.closed} value={String(view.metrics.closedPositions)} />
              <Metric label={text.winRate} value={ratio(view.metrics.winRate)} />
              <Metric label={text.ev} value={view.metrics.evUsd == null ? "—" : money(view.metrics.evUsd)} />
              <Metric
                label={text.readiness}
                value={view.metrics.readiness == null ? text.readinessNoData : score(view.metrics.readiness)}
              />
              <Metric
                label={text.safetyCounts}
                value={`${view.metrics.safetyCompleted}/${view.metrics.safetyAttempted}`}
              />
              <Metric label={text.confidence} value={score(view.metrics.confidence)} />
            </dl>
            <p className="mt-3 text-xs text-muted-foreground">{text.confidenceNote}</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{text.positions}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {view.positions.length === 0 ? <p className="text-sm text-muted-foreground">{text.noPositions}</p> : null}
            {view.positions.map((position) => (
              <div key={position.id} className="rounded-xl border border-border p-3 text-sm">
                <div className="flex items-center justify-between">
                  <p className="font-semibold">{position.symbol}</p>
                  <p className="font-mono">{position.unrealizedPnlUsd == null ? "no data" : money(position.unrealizedPnlUsd)}</p>
                </div>
                <p className="mt-1 text-muted-foreground">
                  {text.entry} {price(position.entryPriceUsd)} · mark {price(position.markUsd)}
                </p>
                <p className="text-muted-foreground">
                  stop {price(position.stopPriceUsd)} · tp {price(position.takeProfitPriceUsd)}
                </p>
                <p className="text-muted-foreground">
                  {position.partialTaken && position.partialLeg
                    ? `${text.partialSold}: ${position.partialLeg.qty.toFixed(2)} @ ${price(position.partialLeg.priceUsd)} (${money(position.partialLeg.realizedPnlUsd)})`
                    : `${text.partialWaiting} ${price(position.partialTriggerPriceUsd)}`}
                </p>
              </div>
            ))}
          </CardContent>
        </Card>

        {view.parked.length > 0 ? (
          <Card>
            <CardHeader>
              <CardTitle>{text.manual}</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <p className="text-sm text-muted-foreground">{text.manualHint}</p>
              {view.parked.map((position) => (
                <div key={position.id} className="rounded-xl border border-border p-3">
                  <p className="font-semibold">{position.symbol}</p>
                  <Button type="button" className="mt-2 w-full" variant="outline" disabled={busy != null} onClick={() => void act("preview", "/api/session/manual-sell", { action: "preview", positionId: position.id })}>
                    {text.preview}
                  </Button>
                </div>
              ))}
              {view.manualPreview ? (
                <div className="rounded-xl border border-primary/40 p-3">
                  <p className="text-sm text-muted-foreground">{view.manualPreview.symbol}</p>
                  <p>
                    {text.shownPrice} <span className="font-mono">{price(view.manualPreview.priceUsd)}</span>
                  </p>
                  <p>
                    {text.shownProfit} <span className="font-mono">{money(view.manualPreview.profitUsd)}</span>
                  </p>
                  <Button type="button" className="mt-3 w-full" disabled={busy != null} onClick={() => void act("confirm-sell", "/api/session/manual-sell", { action: "confirm", previewId: view.manualPreview?.id })}>
                    {text.confirmSell}
                  </Button>
                </div>
              ) : null}
            </CardContent>
          </Card>
        ) : null}

        <Card>
          <CardHeader>
            <CardTitle>{text.watched}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            {view.scanNote ? <p className="text-xs text-muted-foreground">{view.scanNote}</p> : null}
            {view.candidates.length === 0 ? <p className="text-sm text-muted-foreground">{text.noScan}</p> : null}
            {view.candidates.map((candidate) => {
              const age = Math.max(0, Math.round((clockNow - candidate.fetchedAt) / 1000));
              return (
                <div key={candidate.mint} className="flex items-center justify-between gap-3 text-sm">
                  <div>
                    <p className="font-semibold">
                      {candidate.symbol}{" "}
                      <span className="font-normal text-muted-foreground">{candidate.source}</span>
                    </p>
                    <p className="text-xs text-muted-foreground">
                      liq {money(candidate.liquidityUsd)} · h1 {candidate.priceChangeH1 == null ? "no data" : `${candidate.priceChangeH1.toFixed(1)}%`}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="font-mono">{price(candidate.priceUsd)}</p>
                    <p className="text-xs text-muted-foreground">{age > 20 ? `${text.stale} ${age}s` : `${age}s`}</p>
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{text.activity}</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="flex max-h-72 flex-col gap-1 overflow-auto font-mono text-xs">
              {view.activity.map((event, index) => (
                <li key={`${event.at}-${index}`} className={event.level === "warn" ? "text-red-300" : "text-muted-foreground"}>
                  {event.message}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{text.history}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {view.history.length === 0 ? <p className="text-sm text-muted-foreground">{text.emptyHistory}</p> : null}
            {view.history.map((report) => (
              <details key={report.id} className="rounded-xl border border-border p-3" open={view.history[0]?.id === report.id}>
                <summary className="cursor-pointer text-sm">
                  {report.stopReason} · {money(report.finalCashUsd)} · {text.trades} {report.tradeCount}
                </summary>
                <div className="mt-2 space-y-1 text-xs text-muted-foreground">
                  <p>
                    {when(report.startedAt)} → {when(report.stoppedAt)}
                  </p>
                  <p>
                    {text.finalBalance} {money(report.finalCashUsd)} · P&L {money(report.pnlUsd)}
                  </p>
                  <p>
                    {text.winRate} {ratio(report.winRate)} · {text.ev} {report.evUsd == null ? "—" : money(report.evUsd)} · dd{" "}
                    {ratio(report.maxDrawdown)}
                  </p>
                </div>
                <ul className="mt-2 flex flex-col gap-2">
                  {report.trades.map((trade) => (
                    <li key={trade.id} className="rounded-lg bg-black/20 p-2 text-xs">
                      <p className="font-semibold text-foreground">
                        {trade.symbol} · {trade.reason} · {money(trade.realizedPnlUsd)}
                      </p>
                      <p>
                        {text.entry} {price(trade.entryPriceUsd)} · {text.exit} {price(trade.exitPriceUsd)}
                      </p>
                    </li>
                  ))}
                </ul>
              </details>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{text.backtest}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <Button type="button" variant="outline" disabled={busy != null} onClick={() => void act("backtest", "/api/backtest")}>
              {busy === "backtest" ? text.working : text.runBacktest}
            </Button>
            {backtest?.executionAccurate ? (
              <div className="text-sm">
                <p className="font-semibold">{text.accurate}</p>
                <p className="text-muted-foreground">{backtest.executionAccurate.reason}</p>
                <p className="mt-1 font-mono text-xs">
                  trades {backtest.executionAccurate.tradeCount} · EV {backtest.executionAccurate.evUsd == null ? "n/a" : money(backtest.executionAccurate.evUsd)} · win {ratio(backtest.executionAccurate.winRate)} · dd {ratio(backtest.executionAccurate.maxDrawdown)}
                </p>
              </div>
            ) : null}
            {backtest?.fetchNote ? <p className="text-sm text-red-300">{backtest.fetchNote}</p> : null}
            {backtest?.candleReplay ? (
              <div className="text-sm">
                <p className="font-semibold">{text.approx}</p>
                <p className="text-muted-foreground">{backtest.candleReplay.label}</p>
                <p className="mt-1 text-muted-foreground">{backtest.candleReplay.note}</p>
                <p className="mt-1 font-mono text-xs">
                  trades {backtest.candleReplay.tradeCount} · EV {backtest.candleReplay.evUsd == null ? "n/a" : money(backtest.candleReplay.evUsd)} · win {ratio(backtest.candleReplay.winRate)} · dd {ratio(backtest.candleReplay.maxDrawdown)} · candles {backtest.candleReplay.candlesUsed} · skips {backtest.candleReplay.skipsNoData}
                </p>
              </div>
            ) : null}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{text.formulas}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2 text-xs leading-5 text-muted-foreground">
            <p>{text.formulaNote}</p>
            <p>{view.formulas.winRate}</p>
            <p>{view.formulas.ev}</p>
            <p>{view.formulas.readiness}</p>
            <p>{view.formulas.confidence}</p>
            <p>{text.liveOff}</p>
          </CardContent>
        </Card>
      </main>

      <div className="fixed inset-x-0 bottom-0 z-50 border-t border-red-950 bg-[#2a0606]/95 backdrop-blur">
        <div className="mx-auto w-full max-w-lg px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <p className="mb-2 text-center text-xs text-red-100/80">{text.stopHint}</p>
          <Button
            type="button"
            variant="destructive"
            className="h-16 w-full text-xl tracking-wide"
            onClick={() => void act("kill", "/api/session/kill")}
          >
            STOP
          </Button>
        </div>
      </div>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-black/20 p-3">
      <dt className="text-xs leading-snug text-muted-foreground">{label}</dt>
      <dd className="mt-1 font-mono text-xl tabular-nums">{value}</dd>
    </div>
  );
}
