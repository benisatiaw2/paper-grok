import { json } from "@/lib/route-json";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET() {
  return json({ ok: true });
}
