import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LIVE_EXECUTION_IMPLEMENTED, LiveExecutionGateway, createGateway } from "@/lib/execution/live";

function filesUnder(dir: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) found.push(...filesUnder(full));
    else if (/\.(ts|tsx)$/.test(name)) found.push(full);
  }
  return found;
}

describe("hard boundaries", () => {
  it("keeps live execution unimplemented even if the env flag is set", () => {
    process.env.LIVE_TRADING = "true";
    const paper = { mode: "paper" as const };
    expect(createGateway(paper)).toBe(paper);
    expect(LIVE_EXECUTION_IMPLEMENTED).toBe(false);
    expect(() => new LiveExecutionGateway().execute()).toThrow(/LIVE_EXECUTION_DISABLED/);
    delete process.env.LIVE_TRADING;
  });

  it("keeps analysis from importing execution, and execution rules from importing analysis", () => {
    const root = path.resolve("src/lib");
    const analysis = filesUnder(path.join(root, "analysis"));
    const rules = readFileSync(path.join(root, "execution/rules.ts"), "utf8");
    const paper = readFileSync(path.join(root, "execution/paper.ts"), "utf8");
    for (const file of analysis) {
      const text = readFileSync(file, "utf8");
      expect(text).not.toContain("@/lib/execution");
      expect(text).not.toContain("../execution");
    }
    expect(rules).not.toContain("@/lib/analysis");
    expect(paper).not.toContain("@/lib/analysis");
  });

  it("does not contain signing or key material APIs", () => {
    const banned = [/Keypair/, /fromSecretKey/, /signTransaction/, /sendRawTransaction/, /bs58/, /mnemonic\s*[:=]/i, /seedPhrase\s*[:=]/];
    const root = path.resolve("src");
    for (const file of filesUnder(root)) {
      const text = readFileSync(file, "utf8");
      for (const pattern of banned) {
        expect(text, file).not.toMatch(pattern);
      }
    }
  });
});
