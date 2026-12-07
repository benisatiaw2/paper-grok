import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileDecisionLog } from "@/lib/engine/decisionLog";

let dir: string;
let log: FileDecisionLog;
let denied: Response | null = null;

vi.mock("@/lib/route-json", () => ({
  requireAuth: async () => denied,
  json: (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
}));
vi.mock("@/lib/engine/singleton", () => ({ getEngine: () => ({ decisions: log }) }));

import { GET } from "@/app/api/decisions/route";

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "decisions-route-"));
  log = new FileDecisionLog({ dir });
  denied = null;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const T = Date.UTC(2026, 11, 6, 13, 0, 0);
const get = (query = "") => GET(new Request(`http://localhost/api/decisions${query}`));

describe("GET /api/decisions", () => {
  it("is auth-protected", async () => {
    denied = new Response("{}", { status: 401 });
    log.record({ kind: "tick" }, T);
    expect((await get()).status).toBe(401);
  });

  it("works when the log object comes from another bundle (not instanceof the imported class)", async () => {
    log.record({ kind: "tick" }, T);
    const foreign = { ...Object.fromEntries(["readTail", "listFiles", "stream", "status", "record"].map((name) => [name, (log as never)[name].bind(log)])) };
    const real = log;
    log = foreign as unknown as FileDecisionLog;
    const body = (await (await get("?date=20261206")).json()) as { enabled: boolean; count: number };
    log = real;
    expect(body).toMatchObject({ enabled: true, count: 1 });
  });

  it("lists files and returns the tail, filtered by kind", async () => {
    for (let i = 0; i < 6; i += 1) log.record({ kind: i % 2 ? "tick" : "reentry", i }, T + i);
    const res = await get("?date=20261206&tail=3&kind=reentry");
    const body = (await res.json()) as { ok: boolean; files: { name: string }[]; events: { i: number }[]; count: number; status: { enabled: boolean } };
    expect(res.status).toBe(200);
    expect(body.status.enabled).toBe(true);
    expect(body.files.map((file) => file.name)).toEqual(["decisions-20261206.jsonl"]);
    expect(body.events.map((row) => row.i)).toEqual([0, 2, 4]);
  });

  it("rejects a bad date or kind and 404s a missing download", async () => {
    expect((await get("?date=../../etc")).status).toBe(400);
    expect((await get("?kind=a/b")).status).toBe(400);
    expect((await get("?download=1&date=20250101")).status).toBe(404);
  });

  it("returns an empty list for a day without a file", async () => {
    const body = (await (await get("?date=20250101")).json()) as { count: number; events: unknown[] };
    expect(body.count).toBe(0);
    expect(body.events).toEqual([]);
  });

  it("downloads a whole day as ndjson", async () => {
    log.record({ kind: "tick", n: 1 }, T);
    log.record({ kind: "tick", n: 2 }, T + 1);
    const res = await get("?download=1&date=20261206");
    expect(res.headers.get("content-type")).toBe("application/x-ndjson");
    expect(res.headers.get("content-disposition")).toContain("decisions-20261206.jsonl");
    const lines = (await res.text()).split("\n").filter(Boolean);
    expect(lines).toHaveLength(2);
  });
});
