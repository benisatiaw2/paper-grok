const USER_AGENT = "solana-paper-bot/0.1 (paper-only; no wallet)";

export type HttpResult = {
  ok: boolean;
  /** HTTP status, or null when no response arrived (network error, timeout, abort). */
  status: number | null;
  body: unknown | null;
  error: string | null;
};

export async function getJson(url: string, signal?: AbortSignal, timeoutMs = 8_000): Promise<unknown | null> {
  const result = await requestJson(url, { method: "GET" }, signal, timeoutMs);
  return result.ok ? result.body : null;
}

/** Same request as getJson, but keeps the HTTP status so the caller can log it or retry. */
export async function fetchJson(url: string, signal?: AbortSignal, timeoutMs = 8_000): Promise<HttpResult> {
  return requestJson(url, { method: "GET" }, signal, timeoutMs);
}

export async function postJson(
  url: string,
  body: unknown,
  signal?: AbortSignal,
  timeoutMs = 8_000,
): Promise<unknown | null> {
  const result = await requestJson(
    url,
    { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } },
    signal,
    timeoutMs,
  );
  return result.ok ? result.body : null;
}

async function requestJson(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
  timeoutMs = 8_000,
): Promise<HttpResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort);
  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
      cache: "no-store",
      headers: {
        accept: "application/json",
        "user-agent": USER_AGENT,
        ...init.headers,
      },
    });
    if (!response.ok) return { ok: false, status: response.status, body: null, error: `http ${response.status}` };
    return { ok: true, status: response.status, body: await response.json(), error: null };
  } catch (error) {
    const aborted = controller.signal.aborted;
    return {
      ok: false,
      status: null,
      body: null,
      error: aborted ? "timeout or abort" : error instanceof Error ? error.message : "request failed",
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
