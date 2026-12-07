# AGENT-SETUP.md — deploy your own paper-trading memecoin bot

This guide is written for an AI agent that has **no prior context**. Follow it top to bottom.
Everything below was checked against the source code in this folder. Where something could not be
verified it says so.

> **Paper trading only.** This bot never connects a wallet, never signs a transaction, and never holds a
> key or seed phrase. Fills are simulated from live public quotes. Nothing here is financial advice and
> nothing here is a profit guarantee (see section 9).

---

## 0. Rules for you, the agent (read first)

1. **Paper only.** Do not add wallet, signing, keypair, seed phrase, private key, RPC-with-signer, or
   exchange-API-key code. Do not ask the human for any of these. If the human offers one, refuse and
   tell them not to share it. `LIVE_EXECUTION_IMPLEMENTED` in `src/lib/execution/live.ts` is the constant
   `false`; do not change it.
2. **A human approves every session.** Never call `POST /api/session/start` (or press Start) on your own
   initiative. Sessions never start by themselves (section 8). Ask the human, wait for an explicit yes
   for that session, then start it.
3. **Never print, log, commit, or paste `CONTROL_PASSWORD`.** Generate it, store it where only the human
   and you can read it (e.g. a `chmod 600` file outside the repo), and hand it over through a private
   channel the human controls.
4. **Do not retune the risk limits** in `src/lib/config.ts` to make results look better. The file's own
   header says they are "operational risk limits, not knobs for making a backtest look better".
5. **Do not invent numbers.** If a price, quote or field is missing the bot says `no data` and skips the
   trade. Do the same when you report: say "unknown" rather than guess.
6. This is a **single-instance** service. State lives in one JSON file and the trading loop is a timer
   inside the Node process. Run exactly one copy per state file.

---

## 1. What the bot does

A Next.js (App Router, TypeScript) app that, **only while a human-approved paper session is running**:

1. Every 15 seconds scans public Solana memecoin markets.
2. Picks at most one candidate that passes a simple momentum/volume signal.
3. Runs fail-closed safety checks (mint authority, freeze authority, holder concentration, LP lock, rugcheck danger, transfer fee, ...).
4. Asks Jupiter for live buy/sell quotes and simulates the round trip (price impact, slippage, quote divergence).
5. If everything passes, opens a **simulated** long position with a fixed stop-loss and take-profit, and
   manages the exits automatically.

It also serves a phone-friendly **control page** (`/`) and a JSON API. There is no real order, ever.

---

## 2. Architecture

### 2.1 Stack and files

| Path | What it is |
| --- | --- |
| `src/instrumentation.ts` | On server start (Node runtime) calls `boot()` which creates the engine and starts the 15 s timer. |
| `src/lib/engine/singleton.ts` | One `PaperEngine` per process (kept on `globalThis`); `setInterval` calls `engine.tick()` every `LIMITS.tickMs` (15 000 ms). Loop is skipped during `next build`. |
| `src/lib/engine/paperEngine.ts` | The engine: ticks, session start/stop, entries, exits, partial take-profit, re-entry gate, shadow stop. |
| `src/lib/config.ts` | **All limits and external URLs.** |
| `src/lib/analysis/*` | Data fetching (`liveMarket.ts`), parsing, signal (`strategy.ts`), safety checks (`safety.ts`). Analysis may only *choose* a candidate. |
| `src/lib/execution/rules.ts` | Execution rules: entry checks, exit decision, session stop triggers. Analysis cannot waive these. |
| `src/lib/execution/paper.ts` | Simulated fills and fees. |
| `src/lib/execution/live.ts` | Real-money gateway: **intentionally unimplemented** (always throws). |
| `src/lib/metrics.ts` | Win rate, EV, readiness, confidence formulas (`FORMULAS` holds their text). |
| `src/lib/engine/store.ts` | Reads/writes the state file (`PAPER_STATE_PATH`), atomic write via `.tmp` + rename. |
| `src/lib/engine/decisionLog.ts` | Permanent JSONL decision log. |
| `src/app/api/*` | HTTP API routes. `src/components/control-deck.tsx` is the control page (EN/ID toggle, default EN). |
| `tests/` | Vitest suite (145 tests at packaging time). |

### 2.2 Data sources (all public, **no API keys needed**)

URLs are in `src/lib/config.ts`:

| Source | Used for |
| --- | --- |
| GeckoTerminal `.../networks/solana/trending_pools` | Candidate universe (trending pools), plus pool m15 buy/sell counts for the re-entry gate. |
| DexScreener `token-boosts/top/v1` and `tokens/v1/solana/<mints>` | Candidate universe (boosted tokens) and pair data (price, liquidity, h1 change, h1 volume, h1 buys/sells). |
| Jupiter lite API `price/v3` | One **batched** price call per tick (SOL + every open position) for marks. |
| Jupiter lite API `swap/v1/quote` | Buy/sell quotes used to simulate fills, price impact and slippage. Never submitted anywhere. |
| Rugcheck `api.rugcheck.xyz/v1/tokens/...` | Holder concentration, LP lock, danger flags, transfer fee, rugged flag. |
| Solana public RPCs (`api.mainnet-beta.solana.com`, `solana-rpc.publicnode.com`) | Read-only `getAccountInfo` of the mint (mint/freeze authority, token program). |

These free endpoints rate-limit (HTTP 429). A failed or stale lookup is treated as **missing data and the
trade is skipped** (fail closed). Price lookups retry a 429/5xx up to 2 times (about 1.5 s then 3 s, ±25%
jitter) inside a 10 s budget. Do not "fix" rate limits by loosening checks.

### 2.3 Scan and tick loop

Every 15 s (`PaperEngine.step`):

1. **Refresh market:** scan (GeckoTerminal trending first + DexScreener boosted, de-duplicated, capped at
   `MAX_SCAN_MINTS` = 30), then one batched Jupiter price call.
2. If the session is `stopping` → sell everything (flatten) and finalize.
3. If `active` → **manage exits** for open positions, check session stop triggers, then **try to enter**.
4. Persist state to `PAPER_STATE_PATH`; write one `tick` line to the decision log.

When no session is active the loop still scans and logs, but never trades.

### 2.4 Entry signal and safety (all must pass)

Signal (`strategy.ts`, limits in `config.ts`): liquidity ≥ $15 000; h1 price change between **+3% and +25%**;
h1 volume ≥ $20 000; h1 buys > h1 sells. If several pass, the one with the largest h1 change is chosen.
A mint with an open position, or one whose safety check failed in the last 5 minutes, is excluded.

Safety (`REQUIRED_SAFETY`, 9 checks, any `fail` or `unverified` blocks the entry): mint authority revoked,
freeze authority revoked, SPL token program, liquidity minimum, holder concentration (top holder ≤ 15%),
LP locked ≥ 70%, no rugcheck danger-level risk, no transfer fee, not flagged rugged.

**Re-entry gate:** if the most recent closed trade of a mint ended by stop-loss, the bot re-enters it only
if GeckoTerminal m15 buys > sells (fresh data; missing/stale data blocks). Normal checks still apply.

### 2.5 Risk rules (fixed constants in `src/lib/config.ts`, `LIMITS`)

| Rule | Value |
| --- | --- |
| Stop-loss | **−15%** from entry price |
| Take-profit | **+30%** from entry price |
| Partial take-profit | Once per position, when a fresh mark is **≥ +10%** over entry, sell **50%** of the tokens. The rest keeps the same SL/TP. Skipped (logged) if the 50% leg's quoted proceeds are below $0.50 or not above the network fee. SL/TP take precedence in the same tick. |
| Max open positions | **2** |
| Position size | **20%** of marked equity, never more than cash minus fee, minimum **$0.50** |
| Slippage cap | **150 bps** (quote slippage and implied threshold) |
| Price-impact cap | **3%** (`priceImpactPct` is a fraction; 0.03 = 3%) |
| Simulation before "broadcast" | Two buy quotes + one sell quote: all impacts ≤ cap, the two buy outputs within the slippage cap of each other, and round-trip retention ≥ 1 − 2×impact cap − slippage cap − 1% buffer (= 91.5%). Any failure or missing quote → no trade. |
| Quote / mark freshness | Quotes and marks older than 20 s are rejected. |
| Fees | Simulated network fee 55 000 lamports (5 000 base + 50 000 priority assumption) valued at the SOL price; not a measured landed fee. |
| Shadow stop | After a partial take-profit, a hypothetical stop at entry −5% on the remainder is **recorded only**; it never sells or changes cash. |

Session rules: starting cash **$5** (if the previous session ended above $5, that cash carries over; below,
it resets to $5); goal default **$10 005** (stage/confirm to change it); a session lasts at most **12 hours**.
A session ends on the first of: `kill_switch`, `take_profit_now`, `session_time` (12 h), `session_goal`,
or `insufficient_capital` (nothing open and cash < $0.50). Ending closes all open paper positions at
current quotes.

### 2.6 State on the volume

- **State file:** `PAPER_STATE_PATH` (use `/data/state.json`). Holds the current session, open positions,
  closed trades, session history (last 40), bankroll. If the file is unreadable it is renamed to
  `state.json.bak` and a fresh book starts.
- **Restart behaviour:** a restart or redeploy reloads the file. An `active` session **resumes**; an
  inactive one stays inactive. A restart never starts a new session.
- **Without a volume** the file is wiped on every deploy and the next session starts at $5 with no history.

### 2.7 Decision log

Append-only JSON lines, one file per day: `<dir>/decisions-YYYYMMDD.jsonl`. The day boundary is the
**Asia/Jakarta calendar day** (UTC+7) and each line has `t` (epoch ms), `wib` (local timestamp), `kind`
and `session`. Directory: `DECISION_LOG_DIR`, default `logs/` next to the state file (`/data/logs`).
Caps: total size `DECISION_LOG_MAX_MB` (default 100 MB, oldest day deleted first), files older than 30 days
are deleted, writing pauses if the volume has under 60 MB free. A log failure can never affect trading and
nothing reads the log to make decisions. About 1 KB per 15 s tick while idle.

Kinds: `boot`, `tick`, `activity`, `entry_eval`, `entry_select`, `entry_blocked`, `entry_opened`,
`reentry`, `exit_trigger`, `partial`, `exit`, `price_retry`, `shadow_armed`, `shadow_trigger`,
`shadow_result`.

### 2.8 API endpoints and auth

**Auth model:** one shared password (`CONTROL_PASSWORD`, ≥ 8 chars). `POST /api/login` with the correct
password sets an HttpOnly cookie `paper_control` (valid 30 days, `Secure` when `NODE_ENV=production`,
`SameSite=Lax`). Every route except `/api/health`, `/api/login`, `/api/logout` requires that cookie and
returns `401 {"ok":false,"error":"Unauthorized"}` without it. The cookie is derived from the password, so
changing the password invalidates old cookies. There are no per-agent keys and no rate limiting on login:
treat the password as a secret and use a long random one.

| Method & path | Auth | Purpose |
| --- | --- | --- |
| `GET /api/health` | no | `{"ok":true}`. Used as the Railway healthcheck. |
| `POST /api/login` | no | Body `{"password":"..."}`. 200 + cookie; 401 wrong password; 503 if `CONTROL_PASSWORD` is unset/too short in production. |
| `POST /api/logout` | no | Clears the cookie. |
| `GET /api/state` | yes | `{"ok":true,"view":{...}}`: mode, `liveTradingImplemented` (false), session, metrics, positions, activity, candidates, history, shadow summary, diagnostics. |
| `POST /api/session/start` | yes | Starts a session (400 `A session is already running.` if one is). **Human-approved only.** |
| `POST /api/session/kill` | yes | STOP / kill switch: stop entries, close open paper positions, end session. Safe when nothing is running. |
| `POST /api/session/take-profit` | yes | "Take profit now": end the session and close positions (400 if no active session). |
| `POST /api/session/goal` | yes | Body `{"action":"stage","goalUsd":N}`, then `{"action":"confirm"}` or `{"action":"cancel"}`. A staged goal is not active until confirmed; only during an active session. |
| `POST /api/session/manual-sell` | yes | Legacy preview/confirm for "parked" positions. Current code never creates parked positions (verified by search), so this is effectively unused. |
| `POST /api/backtest` | yes | Runs a small hourly-candle replay on one hard-coded memecoin pool pair (a smoke test, **not** a validation of the strategy); the "execution-accurate" backtest reports `available:false` because historical Jupiter quotes are not freely available. |
| `GET /api/decisions` | yes | Decision log. Query: `date=YYYYMMDD`, `tail=1..5000` (default 200), `kind=<kind>`, `download=1` (whole day as ndjson). |

---

## 3. Prerequisites

- Node.js **≥ 20.9** (Next 16 requirement) and npm. Developed/tested on Node 24, npm 11.
- Internet access during `npm run build`: `src/app/layout.tsx` uses `next/font/google` (Geist fonts), which Next downloads at build time.
- A Railway account and the Railway CLI: `npm i -g @railway/cli`, then `railway login`
  (`railway login --browserless` on a headless machine; a human must complete the browser/device-code
  step. You cannot do that yourself).
- This repo's `AGENTS.md` notes that this Next.js version has breaking changes; if you edit framework-level
  code, read `node_modules/next/dist/docs/` first. For deployment you do not need to edit any code.

---

## 4. Verify locally first (recommended)

```bash
npm ci
npm test            # expect: 12 files, 145 tests passed
npm run build       # expect: "Compiled successfully" and the route list
export CONTROL_PASSWORD="$(openssl rand -hex 16)"   # do NOT echo it
PAPER_STATE_PATH=/tmp/paper-state.json NODE_ENV=production PORT=41999 npm start &
curl -s localhost:41999/api/health     # {"ok":true}
curl -s localhost:41999/api/state      # {"ok":false,"error":"Unauthorized"}
```

`npm run dev` also works (port 41731) but is not needed. Locally the scan runs against the real public APIs
(it only reads); no session starts unless you start one. Stop the server when done.

---

## 5. Deploy on Railway with the CLI

The commands below were checked against `railway --help` (CLI v5.77.2) but **not executed end-to-end by
the author of this guide**; if a flag differs in your CLI version, run `railway <command> --help`.
Use `--service paper-bot` explicitly everywhere so no command depends on what is "linked".

```bash
cd memecoin-bot-template            # this folder (must contain package.json)

# 1. Project (creates it and links this directory to its default environment)
railway init --name my-paper-bot

# 2. An empty service
railway add --service paper-bot

# 3. Persistent volume mounted at /data  (REQUIRED, otherwise state is lost on every deploy)
railway volume add --service paper-bot --mount-path /data

# 4. Variables (see .env.example). Set them BEFORE the first deploy.
railway variable set --service paper-bot --skip-deploys \
  NODE_ENV=production PAPER_STATE_PATH=/data/state.json
#    The password: generate it, keep it out of your shell history and out of any log.
openssl rand -base64 24 | tr -d '\n' | tee /path/outside/repo/control-password.txt \
  | railway variable set CONTROL_PASSWORD --stdin --service paper-bot --skip-deploys
chmod 600 /path/outside/repo/control-password.txt   # then give it to the human privately

# 5. Deploy the code in this folder (build: npm run build, start: npm start)
railway up --ci --service paper-bot

# 6. A public URL
railway domain --service paper-bot
```

Notes:

- **Healthcheck:** `railway.json` in this folder sets `healthcheckPath` to `/api/health` and the restart
  policy to `ALWAYS`. Railway's docs mark config-as-code as deprecated ("existing files keep working for
  legacy services until 2027-01-01"). If it is not honoured, set **Healthcheck Path = `/api/health`** in
  the service Settings → Deploy in the Railway dashboard.
- **Do not set `PORT`.** Railway injects it and `npm start` reads it.
- `.railwayignore` keeps `node_modules`, `.next`, `data` and `.env*` out of the upload.
- The Railway **volume must be mounted at `/data`** and `PAPER_STATE_PATH` must point inside it; the
  decision log then defaults to `/data/logs`.
- Logs: `railway logs --service paper-bot --lines 100`. Status: `railway service status`.
  Restart: `railway service restart` / `railway service redeploy` (state survives while `/data/state.json` is intact).
- Redeploy new code: `railway up --ci --service paper-bot`. A redeploy during an active session resumes that session.
- **Single replica only.** Do not scale the service to more than one instance.
- Prefer deploying when no session is running, so a redeploy does not interrupt one.

---

## 6. Log in to the control page and start/stop a session

**Human, on a phone or browser:** open `https://<your-railway-domain>/`, enter `CONTROL_PASSWORD`, tap
**Unlock**. The page shows the marked balance, cash, session P&L, goal, time left, metrics, open positions,
candidates, activity, and the buttons:

- **Start session** (starts a paper session with $5 or the carried balance; only enabled when none runs),
- **STOP** (kill switch: stops new positions and closes open ones),
- **Take profit now** (ends the session and closes positions),
- Goal panel (Stage goal → Confirm new goal / Cancel).

**Agent via API** (only after the human explicitly approves *this* session):

```bash
BASE=https://<your-railway-domain>
# login; the password comes from your private file, never typed into a log
curl -s -c jar.txt -X POST "$BASE/api/login" -H 'content-type: application/json' \
  -d "{\"password\":\"$(cat /path/outside/repo/control-password.txt)\"}"
curl -s -b jar.txt -X POST "$BASE/api/session/start"      # needs human approval first
curl -s -b jar.txt -X POST "$BASE/api/session/kill"       # stop any time
rm -f jar.txt                                             # the cookie is a credential too
```

A session lasts at most 12 hours and ends by itself (section 2.5). Nothing starts the next one. After it
ends, report the final balance, P&L and number of trades to the human and ask before any new session.

---

## 7. Verify it is working

1. `curl -s $BASE/api/health` → `{"ok":true}` (no auth).
2. `curl -s $BASE/api/state` → `401 Unauthorized` (auth is enforced).
3. After login, `GET /api/state` returns `view.mode == "paper"` and `view.liveTradingImplemented == false`.
4. While idle: `view.scanNote` reads like `scan evaluated N (dexscreener ..., geckoterminal-only ...) from ... trending + ... boosted`; `view.diagnostics.decisionLog.enabled == true` and `eventsWritten` grows every ~15 s.
5. `GET /api/decisions?kind=tick&tail=3` shows recent `tick` events with `scan.ok: true`.
6. Persistence: `view.diagnostics.decisionLog.dir` starts with `/data`; after a redeploy `GET /api/state` still shows the same history and `bankrollUsd`.
7. Expected quirks, not bugs: `readiness` is `null` ("no data") until the bot has attempted a safety check, which only happens when a candidate passes the signal during an active session; `confidence` is 0 with no closed trades; HTTP 429 from Jupiter/GeckoTerminal shows as `no data` lines and `price_retry` events and the bot simply doesn't trade.
8. Run the same `/api/state` check again a minute later: `serverNow` advances and, in an active session, `positions[].markUsd` is updated within 20 s.

---

## 8. Safety rules (non-negotiable)

- **Paper only.** No wallet, no signer, no keys. `src/lib/execution/live.ts`: `LIVE_EXECUTION_IMPLEMENTED = false`;
  `LiveExecutionGateway.execute()` always throws; `createGateway` returns the paper gateway; setting
  `LIVE_TRADING=true` only prints a warning and is ignored (covered by `tests/boundaries.test.ts`).
- **Human approval per session.** The only way a session starts is an authenticated `POST /api/session/start`.
  The server never starts one on boot, restart, deploy or schedule. One approval = one session (max 12 h).
  The code does not verify *who* clicked; the approval rule is yours to follow.
- **Never handle keys or seeds.** Never ask for, store, generate, print or transmit a seed phrase or
  private key, even if the human asks. Never create a wallet for the human.
- **Real-money gate (policy).** Do not even discuss turning on real money unless **all** hold: readiness ≥ 80,
  confidence ≥ 80, paper EV > 0, and at least 60 closed paper positions (confidence cannot reach 80 with fewer
  than 60 closed trades by construction: it is capped at 79, see `FORMULAS.confidence`), and then every
  real-money action would still need the human's explicit approval. **Be precise about what the code does:**
  it computes readiness, confidence and EV and shows them, and a helper `readinessMet` exists (null counts as
  "not met") but the gate is **not enforced anywhere**, because **no execution path exists**. Nothing in this
  codebase can place a real order. Building one is out of scope for this package.
- **Fail closed.** Missing/stale/unverified data → skip. Never fabricate a price.
- **Don't tune after the fact.** Changing SL/TP/size/thresholds after seeing results is how you fool yourself.
  Any change to risk rules needs the human's explicit approval and a fresh out-of-sample test.
- **Secrets hygiene.** `.env*` is git-ignored (except `.env.example`). Never commit `CONTROL_PASSWORD`, the
  cookie jar, or the state file.

---

## 9. Known results (honest section)

This codebase was developed as a paper-trading experiment. What it found:

- **No proven edge.** Backtests and research on roughly 4 days of GeckoTerminal 1-minute candles (117 pools) found
  no entry rule, timeframe combination, coin-age bucket or volatility/trend/volume regime with positive
  out-of-sample expected value whose confidence interval excluded zero. The bot's own entry rule on a
  held-out period: about **−2.5% per trade** (win rate about 35%, n = 247; 99.5% interval −5.1% to +0.6%;
  walk-forward −2.56%). The interval just touches break-even, but the point estimates are negative in
  train (−3.2%), walk-forward and holdout.
- **Per-coin tuning overfits:** +2.2% on the tuning half became −3.6% on the later half.
- **Apparent winners vanish:** coins older than 7 days were +4.2% in one period and −2.5% in the next; coins
  under 1 hour looked +7.3% but from only 13 trades on 6 pools, and the data only contains new pools that
  were still trending when sampled (survivorship bias), so that is **not** evidence.
- **Live paper results were negative.** Two early completed sessions (12 h each) ended at $4.109 (−$0.891, 11 trades,
  2 wins) and $4.307 (−$0.693, 12 trades, 3 wins), so 5 wins out of 23 closed trades (about 22%). A
  break-even rate with the −15% / +30% exits needs roughly 44% wins. A later session was slightly positive
  after only 3 closed trades, which is far too few to mean anything. **Live EV per trade is negative.**
- **Partial take-profit** (50% at +10%) was the only change that looked consistently better, and EV stayed
  negative with it.
- **Confidence will stay low.** The formula is essentially a smoothed win rate:
  `100 × min(n/60, 1) × (wins + 8) / (n + 16)`, capped at 79 below 60 trades. Reaching 80 needs about 53 wins
  in 60 trades (> 80% win rate). Strategies with these exits typically win 26–46%, so expect confidence of
  roughly 30–45. Do not change the formula or thresholds to hit 80.
- **Backtest limits.** `/api/backtest` is a small hourly replay on one pool pair, not a strategy validation. Buy/sell
  counts and liquidity at entry were not recorded historically, so those could not be tested.
- **Paper ≠ real.** Paper fills use quotes and a flat fee assumption: no queueing, MEV, failed transactions,
  rug pulls after entry, or real slippage on exit. Real results would be worse than paper.

Paper results are not predictions and not guarantees of profit. Treat this as a framework for safely
collecting evidence, not as a money machine. If you improve the strategy, test it on data you did not use to
design it, and report negative results as plainly as positive ones.

---

## 10. Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| Login returns 503 `CONTROL_PASSWORD is not configured.` | Variable missing or shorter than 8 chars in production. Set it, redeploy. |
| Login works but next request is 401 | Cookie not sent (use `-b jar.txt`), or the password was changed (cookie derived from it). Log in again. |
| State resets after each deploy | Volume not mounted at `/data`, or `PAPER_STATE_PATH` points outside it. |
| `decisionLog.enabled:false` or `lastError` set | Directory not writable; check `DECISION_LOG_DIR` and the volume mount. |
| Healthcheck failing at deploy | Check build logs; the service must start and answer `GET /api/health` with 200. |
| `scanNote` says `no data: market scan failed` | Both GeckoTerminal and DexScreener failed or rate-limited; transient. |
| Many `no data: SOL price missing` lines | Jupiter lite price API rate-limiting (429) from your host's IP. The bot does not trade without a SOL price. Wait, or deploy from a region/IP with more headroom; do not remove the check. |
| Build fails fetching fonts | Build needs internet access to Google Fonts. |
