/**
 * Paper percobaan grok — sesi simulasi live (paper-only) memakai template apa adanya.
 * Data live dari API publik (DexScreener/GeckoTerminal/RugCheck/Jupiter quote/RPC publik).
 * Tidak ada wallet, tidak ada order riil: gateway live di template memang tidak diimplementasikan.
 *
 * Pakai: npx tsx scripts/sim-percobaan-grok.ts [menit]
 */
import { mkdirSync } from "node:fs";
import path from "node:path";

const RUN_NAME = "paper percobaan grok";
const minutes = Math.max(1, Number(process.argv[2] ?? 20));
const dataDir = path.join(process.cwd(), "data-percobaan-grok");
mkdirSync(dataDir, { recursive: true });
process.env.PAPER_STATE_PATH = path.join(dataDir, "state.json");
process.env.DECISION_LOG_DIR = path.join(dataDir, "decisions");

const { LiveMarket } = await import("../src/lib/analysis/liveMarket");
const { PaperEngine } = await import("../src/lib/engine/paperEngine");
const { FileDecisionLog } = await import("../src/lib/engine/decisionLog");
const { loadState, saveState } = await import("../src/lib/engine/store");
const { LIMITS } = await import("../src/lib/config");
const { assertPaperOnly } = await import("../src/lib/execution/live");

assertPaperOnly();

const engine = new PaperEngine({
  market: new LiveMarket(),
  persist: saveState,
  initial: loadState(),
  decisions: new FileDecisionLog(),
});
engine.recordBoot();

const wib = (t: number) =>
  new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Jakarta", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(t);
const usd = (n: number | null | undefined) => (n == null ? "-" : `$${n.toFixed(4)}`);

console.log(`=== ${RUN_NAME} ===`);
console.log(`mulai ${wib(Date.now())} WIB, durasi ${minutes} menit, tick ${LIMITS.tickMs / 1000}s, modal paper $${LIMITS.startingCashUsd}`);
console.log(`state: ${process.env.PAPER_STATE_PATH}`);

const started = await engine.start();
console.log("start:", JSON.stringify(started));

const deadline = Date.now() + minutes * 60_000;
let tickNo = 0;
let seenPositions = new Set<string>();
let seenTrades = new Set<string>();
let stopping = false;

async function finish(reason: string) {
  if (stopping) return;
  stopping = true;
  console.log(`\n--- mengakhiri sesi (${reason}) ${wib(Date.now())} WIB ---`);
  const killed = await engine.kill();
  console.log("kill:", JSON.stringify(killed));
  // beri kesempatan tick penutup menyelesaikan penjualan
  for (let i = 0; i < 8; i++) {
    await engine.tick();
    const v = engine.view() as any;
    if (v.session?.status === "stopped" || v.session?.status === "inactive") break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  const v = engine.view() as any;
  const snap = engine.snapshot() as any;
  const trades = [...(snap.current?.trades ?? []), ...snap.history.flatMap((h: any) => h.trades ?? []), ...(snap.manualCloses ?? [])];
  console.log("\n=== HASIL AKHIR ===");
  console.log(`ekuitas: ${usd(v.equityUsd)} (modal awal $${LIMITS.startingCashUsd}) | bankroll: ${usd(v.bankrollUsd)}`);
  console.log(`trade tertutup: ${trades.length} | posisi terbuka tersisa: ${v.openPositions ?? snap.current?.positions?.length ?? 0}`);
  for (const t of trades) {
    console.log(
      `TRADE ${t.symbol} entry ${usd(t.entryPriceUsd)} -> exit ${usd(t.exitPriceUsd)} | notional ${usd(t.entryNotionalUsd)} | PnL ${usd(t.realizedPnlUsd)} | alasan ${t.exitReason ?? t.reason ?? "-"} | ${wib(t.openedAt)}-${wib(t.closedAt)} WIB`,
    );
  }
  const wins = trades.filter((t: any) => t.realizedPnlUsd > 0).length;
  const pnl = trades.reduce((s: number, t: any) => s + t.realizedPnlUsd, 0);
  console.log(`menang ${wins}/${trades.length} | total PnL terealisasi ${usd(pnl)}`);
  console.log("feed:", JSON.stringify(v.diagnostics?.priceFeed ?? {}));
  console.log(`decision log: ${process.env.DECISION_LOG_DIR}`);
  process.exit(0);
}

process.on("SIGTERM", () => void finish("SIGTERM"));
process.on("SIGINT", () => void finish("SIGINT"));

while (Date.now() < deadline) {
  tickNo++;
  await engine.tick();
  const v = engine.view() as any;
  const positions: any[] = v.positions ?? [];
  for (const p of positions) {
    if (!seenPositions.has(p.id)) {
      seenPositions.add(p.id);
      console.log(`ENTRY ${wib(Date.now())} WIB | ${p.symbol} | harga entry ${usd(p.entryPriceUsd)} | ukuran ${usd(p.entryNotionalUsd)} | status: posisi paper terbuka`);
    }
  }
  const snap = engine.snapshot() as any;
  for (const t of snap.current?.trades ?? []) {
    if (!seenTrades.has(t.id)) {
      seenTrades.add(t.id);
      console.log(`EXIT ${wib(Date.now())} WIB | ${t.symbol} | exit ${usd(t.exitPriceUsd)} | PnL ${usd(t.realizedPnlUsd)} | alasan ${t.exitReason}`);
    }
  }
  if (tickNo % 4 === 0) {
    const posTxt = positions.map((p) => `${p.symbol} mark ${usd(p.markUsd)} uPnL ${usd(p.unrealizedPnlUsd)}`).join("; ") || "tidak ada posisi";
    console.log(`[${wib(Date.now())} WIB tick ${tickNo}] ekuitas ${usd(v.equityUsd)} | kas ${usd(v.session?.cashUsd)} | ${posTxt}`);
  }
  const wait = Math.min(LIMITS.tickMs, Math.max(0, deadline - Date.now()));
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

await finish(`durasi ${minutes} menit selesai`);
