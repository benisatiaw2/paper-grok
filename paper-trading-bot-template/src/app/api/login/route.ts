import { cookies } from "next/headers";
import { COOKIE_NAME, expectedToken, passwordMatches, resolvePassword } from "@/lib/auth";
import { json } from "@/lib/route-json";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const resolved = resolvePassword();
  if (!resolved) return json({ ok: false, error: "CONTROL_PASSWORD is not configured." }, 503);
  const body = (await request.json().catch(() => null)) as { password?: unknown } | null;
  const password = typeof body?.password === "string" ? body.password : "";
  if (!passwordMatches(password)) return json({ ok: false, error: "Wrong password." }, 401);
  const token = expectedToken();
  if (!token) return json({ ok: false, error: "CONTROL_PASSWORD is not configured." }, 503);
  const jar = await cookies();
  jar.set(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 60 * 24 * 30,
  });
  if (resolved.fallback) console.warn("CONTROL_PASSWORD is unset. Development fallback is active.");
  return json({ ok: true });
}
