# Solana memecoin paper-trading bot (template)

A **paper-only** Solana memecoin trading bot: a Next.js app with a phone-friendly control page and a JSON
API, deployable on Railway. It simulates trades from live public quotes. It has no wallet, no signer and
no real-money execution path.

**AI agents: read [`AGENT-SETUP.md`](./AGENT-SETUP.md)** — the full, step-by-step guide (what it does,
architecture, risk rules, Railway deployment, control page, verification, safety rules, and an honest
section on results: no proven edge so far).

Quick start (details and caveats in the guide):

```bash
npm ci && npm test && npm run build
cp .env.example .env.local     # set CONTROL_PASSWORD
```

Env vars are documented in [`.env.example`](./.env.example). Sessions never start automatically; a human
must approve each one. Paper results are not profit guarantees.
