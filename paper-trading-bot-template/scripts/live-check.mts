import { LiveMarket } from "../src/lib/analysis/liveMarket";
import { selectCandidate } from "../src/lib/analysis/strategy";

const market = new LiveMarket();
const scan = await market.scan();
console.log(scan.note);
for (const candidate of scan.candidates) {
  console.log(
    [
      candidate.symbol,
      candidate.source,
      candidate.priceUsd,
      candidate.liquidityUsd,
      candidate.priceChangeH1,
      candidate.volumeH1Usd,
      candidate.buysH1,
      candidate.sellsH1,
    ].join(" | "),
  );
}
console.log("selection", selectCandidate(scan.candidates));
const liquid = scan.candidates.find((candidate) => (candidate.liquidityUsd ?? 0) >= 15_000) ?? scan.candidates[0];
console.log("safety target", liquid?.symbol, liquid?.mint);
if (liquid) {
  const checks = await market.safety(liquid);
  for (const check of checks) console.log(check.status, check.name, check.detail.slice(0, 160));
}
const sol = await market.solPrice();
console.log("SOL", sol);
const quote = await market.quoteBuy("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "20000000");
console.log("USDC quote", quote);
