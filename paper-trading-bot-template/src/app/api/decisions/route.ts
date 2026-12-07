import { Readable } from "node:stream";
import { DATE_RE, dayKey, isFileDecisionLog } from "@/lib/engine/decisionLog";
import { getEngine } from "@/lib/engine/singleton";
import { json, requireAuth } from "@/lib/route-json";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const KIND_RE = /^[a-z_]{1,40}$/;

/**
 * Read the permanent decision log (JSON lines on the data volume). Same password cookie as /api/state.
 *   GET /api/decisions                      last 200 events of today (Asia/Jakarta day) + file list + status
 *   GET /api/decisions?date=YYYYMMDD&tail=N last N events (1..5000) of that day
 *   GET /api/decisions?kind=reentry         only events of one kind (tick, activity, reentry, entry_eval, ...)
 *   GET /api/decisions?download=1&date=...  the whole day's .jsonl file
 * Read-only: it never writes and nothing in trading reads the log.
 */
export async function GET(request: Request) {
  const denied = await requireAuth();
  if (denied) return denied;
  const log = getEngine().decisions;
  if (!isFileDecisionLog(log)) {
    return json({ ok: true, enabled: false, status: log.status(), files: [], events: [] });
  }
  const params = new URL(request.url).searchParams;
  const date = params.get("date") ?? dayKey(Date.now());
  if (!DATE_RE.test(date)) return json({ ok: false, error: "date must be YYYYMMDD" }, 400);
  const files = log.listFiles();
  if (params.get("download") === "1") {
    const file = log.stream(date);
    if (!file) return json({ ok: false, error: "no log file for that date", files }, 404);
    return new Response(Readable.toWeb(file.stream) as unknown as ReadableStream, {
      headers: {
        "content-type": "application/x-ndjson",
        "content-disposition": `attachment; filename="decisions-${date}.jsonl"`,
        "content-length": String(file.bytes),
        "cache-control": "no-store",
      },
    });
  }
  const kind = params.get("kind") ?? undefined;
  if (kind != null && !KIND_RE.test(kind)) return json({ ok: false, error: "bad kind" }, 400);
  const asked = Number(params.get("tail") ?? 200);
  const tail = Number.isFinite(asked) ? Math.min(5000, Math.max(1, Math.floor(asked))) : 200;
  const read = log.readTail(date, tail, kind);
  return json({
    ok: true,
    enabled: true,
    date,
    status: log.status(),
    files,
    count: read?.events.length ?? 0,
    truncated: read?.truncated ?? false,
    bytes: read?.bytes ?? 0,
    events: read?.events ?? [],
  });
}
