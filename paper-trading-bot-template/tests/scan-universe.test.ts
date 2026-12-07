import { describe, expect, it } from "vitest";
import { MAX_SCAN_MINTS } from "@/lib/config";
import { mergeScanCandidates, scanMints, scanNote } from "@/lib/analysis/parse";
import { candidate } from "./helpers";

const mints = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
const row = (mint: string, source: "dexscreener" | "geckoterminal") => ({
  ...candidate(1),
  mint,
  symbol: mint,
  source,
});

describe("scan universe", () => {
  it("puts GeckoTerminal trending first, then boosted, deduplicated", () => {
    const out = scanMints(["g0", "g1", "shared", "g1"], ["b0", "shared", "b1"], 30);
    expect(out).toEqual(["g0", "g1", "shared", "b0", "b1"]);
  });

  it("is not limited to 8 and caps at 30 mints (the DexScreener batch size)", () => {
    expect(MAX_SCAN_MINTS).toBe(30);
    const out = scanMints(mints("g", 20), mints("b", 15), MAX_SCAN_MINTS);
    expect(out).toHaveLength(30);
    expect(out.slice(0, 20)).toEqual(mints("g", 20));
    expect(out.slice(20)).toEqual(mints("b", 10));
  });

  it("boosted tokens can no longer crowd out trending ones", () => {
    const out = scanMints(["trend0"], mints("b", 15), MAX_SCAN_MINTS);
    expect(out[0]).toBe("trend0");
    expect(out).toHaveLength(16);
  });

  it("prefers the DexScreener row and keeps GeckoTerminal-only rows that were scanned", () => {
    const scanned = ["a", "b", "c"];
    const merged = mergeScanCandidates(
      [row("a", "dexscreener")],
      [row("a", "geckoterminal"), row("b", "geckoterminal"), row("b", "geckoterminal"), row("z", "geckoterminal")],
      scanned,
    );
    expect(merged.map((c) => `${c.mint}:${c.source}`)).toEqual(["a:dexscreener", "b:geckoterminal"]);
  });

  it("states how many candidates were evaluated", () => {
    const note = scanNote({ evaluated: 27, dexscreener: 25, geckoOnly: 2, boosted: 15, trending: 20, cap: 30 });
    expect(note).toContain("evaluated 27");
    expect(note).toContain("cap 30");
  });
});
