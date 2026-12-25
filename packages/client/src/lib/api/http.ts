/**
 * How every call reaches the server: `request`, its verbs, and the NDJSON reader.
 *
 * The domain modules beside this one import from here and never from
 * `../api.ts`. That file reads their groups while it loads, so an import back
 * into it is a cycle, and a group that has not been evaluated yet is missing.
 */
import { sessionFetch } from "../../stores/auth.js";
import { failureOf } from "../apiError.js";

/** Base for all requests. Same-origin in prod; Vite proxies /api in dev. */
export const BASE = "";

export async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  /** `keepalive` lets a request outlive the page — see `artifactStoragePatch`.
   *  `signal` cancels it — see `lib/latestLoad.ts`. */
  init?: Pick<RequestInit, "keepalive" | "signal">,
): Promise<T> {
  const res = await sessionFetch(`${BASE}${path}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    ...init,
  });
  if (!res.ok) throw await failureOf(res, { method });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export const get = <T>(path: string) => request<T>("GET", path);

/**
 * A GET whose body is newline-delimited JSON, read frame by frame as it
 * arrives. The one consumer is the growth walk, which reports progress for
 * the seconds-to-minutes a long history takes and would otherwise be a
 * spinner the whole way. A non-2xx status is still the ordinary `ApiError`,
 * because the server only starts streaming once it has agreed to the walk.
 */
export async function stream<T>(
  path: string,
  onFrame: (frame: T) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await sessionFetch(`${BASE}${path}`, { method: "GET", signal });
  if (!res.ok) throw await failureOf(res);
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let carry = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    carry += decoder.decode(value, { stream: true });
    // A chunk boundary can land mid-frame, so only whole lines are parsed and
    // the tail waits for the next read.
    let nl: number;
    while ((nl = carry.indexOf("\n")) >= 0) {
      const line = carry.slice(0, nl);
      carry = carry.slice(nl + 1);
      if (line.trim()) onFrame(JSON.parse(line) as T);
    }
  }
  if (carry.trim()) onFrame(JSON.parse(carry) as T);
}

export const post = <T>(path: string, body?: unknown, signal?: AbortSignal) =>
  request<T>("POST", path, body, signal ? { signal } : undefined);

export const put = <T>(path: string, body?: unknown) => request<T>("PUT", path, body);

export const patch = <T>(path: string, body?: unknown) => request<T>("PATCH", path, body);

export const del = <T>(path: string, body?: unknown) => request<T>("DELETE", path, body);

// `boolean` is in the union for the registry's facet flags: `false` is a real
// filter ("only the ones that aren't"), so it must serialize rather than be
// mistaken for "unset" — which is why the guard below tests `undefined`, not
// falsiness.
export function qs(params: Record<string, string | number | boolean | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : "";
}
