import { LIMITS } from "@/lib/config";
import { LiveMarket } from "@/lib/analysis/liveMarket";
import { FileDecisionLog } from "@/lib/engine/decisionLog";
import { PaperEngine } from "@/lib/engine/paperEngine";
import { loadState, saveState } from "@/lib/engine/store";

const globalState = globalThis as typeof globalThis & {
  __paperEngine?: PaperEngine;
  __paperLoop?: boolean;
};

function bootLoop(): void {
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  if (globalState.__paperLoop || !globalState.__paperEngine) return;
  globalState.__paperLoop = true;
  const engine = globalState.__paperEngine;
  console.log("paper loop started");
  void engine.tick();
  setInterval(() => {
    void engine.tick();
  }, LIMITS.tickMs);
}

export function getEngine(): PaperEngine {
  if (!globalState.__paperEngine) {
    globalState.__paperEngine = new PaperEngine({
      market: new LiveMarket(),
      persist: saveState,
      initial: loadState(),
      decisions: new FileDecisionLog(),
    });
    globalState.__paperEngine.recordBoot();
  }
  bootLoop();
  return globalState.__paperEngine;
}

export function boot(): void {
  getEngine();
}
