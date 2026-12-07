import { NextResponse } from "next/server";
import { isAuthed } from "@/lib/auth";

export function json(data: unknown, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

export async function requireAuth() {
  if (await isAuthed()) return null;
  return json({ ok: false, error: "Unauthorized" }, 401);
}
