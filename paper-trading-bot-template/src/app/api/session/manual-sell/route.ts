import { getEngine } from "@/lib/engine/singleton";
import { json, requireAuth } from "@/lib/route-json";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const denied = await requireAuth();
  if (denied) return denied;
  const body = (await request.json().catch(() => null)) as { action?: string; positionId?: string; previewId?: string } | null;
  const engine = getEngine();
  if (body?.action === "preview" && body.positionId) return json(await engine.previewManualSell(body.positionId));
  if (body?.action === "confirm" && body.previewId) return json(await engine.confirmManualSell(body.previewId));
  return json({ ok: false, error: "Unknown manual sell action.", view: engine.view() }, 400);
}
