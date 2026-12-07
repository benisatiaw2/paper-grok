import { createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";

export const COOKIE_NAME = "paper_control";

export function resolvePassword(): { password: string; fallback: boolean } | null {
  const configured = process.env.CONTROL_PASSWORD?.trim();
  if (configured) {
    if (configured.length < 8) return null;
    return { password: configured, fallback: false };
  }
  if (process.env.NODE_ENV === "production") return null;
  return { password: "dev-paper-local", fallback: true };
}

export function expectedToken(): string | null {
  const resolved = resolvePassword();
  if (!resolved) return null;
  return createHmac("sha256", resolved.password).update("paper-control-v1").digest("hex");
}

export function tokenMatches(got: string | undefined): boolean {
  const expected = expectedToken();
  if (!expected || !got) return false;
  const left = Buffer.from(got);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function passwordMatches(password: string): boolean {
  const resolved = resolvePassword();
  if (!resolved) return false;
  const left = Buffer.from(password);
  const right = Buffer.from(resolved.password);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export async function isAuthed(): Promise<boolean> {
  const jar = await cookies();
  return tokenMatches(jar.get(COOKIE_NAME)?.value);
}
