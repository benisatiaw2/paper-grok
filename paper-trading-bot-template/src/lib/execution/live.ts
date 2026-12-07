/**
 * Real-money execution is intentionally unimplemented.
 *
 * LIVE_EXECUTION_IMPLEMENTED is a hard gate. It is the constant false.
 * Setting LIVE_TRADING in the environment does not turn it on.
 * This process has no signer, no keypair, and no seed phrase.
 *
 * A future Phantom flow would still require the owner to approve every
 * transaction inside the Phantom app. That flow is not built here.
 */

export const LIVE_EXECUTION_IMPLEMENTED = false as const;

export class LiveTradingDisabledError extends Error {
  constructor() {
    super(
      "LIVE_EXECUTION_DISABLED: real-money execution is not implemented. A Phantom flow would require manual approval in the Phantom app for every transaction. No private keys are stored or accepted.",
    );
    this.name = "LiveTradingDisabledError";
  }
}

export class LiveExecutionGateway {
  readonly mode = "live" as const;

  execute(): never {
    throw new LiveTradingDisabledError();
  }
}

export function createGateway<T extends { mode: "paper" }>(paper: T): T {
  if (process.env.LIVE_TRADING === "true" || process.env.LIVE_TRADING === "1") {
    console.warn("LIVE_TRADING is set and ignored. Execution stays on the paper gateway.");
  }
  if (LIVE_EXECUTION_IMPLEMENTED) {
    throw new Error("unreachable live gate");
  }
  return paper;
}

export function assertPaperOnly(): void {
  if (LIVE_EXECUTION_IMPLEMENTED) {
    throw new LiveTradingDisabledError();
  }
}
