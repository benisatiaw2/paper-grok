import { getEngine } from "@/lib/engine/singleton";
import { json, requireAuth } from "@/lib/route-json";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const denied = await requireAuth();
  if (denied) return denied;
  const body = (await request.json().catch(() => null)) as { action?: string; goalUsd?: number } | null;
  const engine = getEngine();
  if (body?.action === "stage") return json(await engine.stageGoal(Number(body.goalUsd)));
  if (body?.action === "confirm") return json(await engine.confirmGoal());
  if (body?.action === "cancel") return json(await engine.cancelGoal());
  return json({ ok: false, error: "Unknown goal action.", view: engine.view() }, 400);
}
