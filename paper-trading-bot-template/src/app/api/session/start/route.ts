import { getEngine } from "@/lib/engine/singleton";
import { json, requireAuth } from "@/lib/route-json";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST() {
  const denied = await requireAuth();
  if (denied) return denied;
  const engine = getEngine();
  const result = await engine.start();
  if (result.ok) void engine.tick();
  return json(result, result.ok ? 200 : 400);
}
