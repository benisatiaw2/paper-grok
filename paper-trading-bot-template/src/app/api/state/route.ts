import { getEngine } from "@/lib/engine/singleton";
import { json, requireAuth } from "@/lib/route-json";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const denied = await requireAuth();
  if (denied) return denied;
  return json({ ok: true, view: getEngine().view() });
}
