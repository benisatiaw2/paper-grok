import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { initialState, migratePersisted, type Persisted } from "@/lib/engine/state";

export function statePath(): string {
  return process.env.PAPER_STATE_PATH ?? path.join(process.cwd(), "data", "state.json");
}

export function loadState(): Persisted {
  const file = statePath();
  if (!existsSync(/*turbopackIgnore: true*/ file)) return initialState();
  try {
    const parsed = JSON.parse(readFileSync(/*turbopackIgnore: true*/ file, "utf8")) as Persisted;
    if (!parsed || parsed.version !== 1 || !parsed.current) throw new Error("bad state");
    return migratePersisted(parsed);
  } catch {
    try {
      renameSync(/*turbopackIgnore: true*/ file, `${file}.bak`);
    } catch {
      /* keep going with a fresh book */
    }
    return initialState();
  }
}

export function saveState(state: Persisted): void {
  const file = statePath();
  mkdirSync(/*turbopackIgnore: true*/ path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(/*turbopackIgnore: true*/ tmp, JSON.stringify(state));
  renameSync(/*turbopackIgnore: true*/ tmp, file);
}
