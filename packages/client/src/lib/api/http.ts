/**
 * How every call reaches the server: `request`, its verbs, and the NDJSON reader.
 *
 * The domain modules beside this one import from here and never from
 * `../api.ts`. That file reads their groups while it loads, so an import back
 * into it is a cycle, and a group that has not been evaluated yet is missing.
 */
import { sessionFetch } from "../../stores/auth.js";
import { failureOf } from "../apiError.js";
import { checkResponse, type ResponseSchema } from "./check.js";

/** Base for all requests. Same-origin in prod; Vite proxies /api in dev. */
export const BASE = "";

/** A path, and the route it was made from: `/api/chats/x1/messages?limit=5`, `/api/chats/:/messages`. */
export interface Route {
  path: string;
  name: string;
}

/**
 * Tag for a path with a parameter in it, on a call that passes a schema. A
 * mismatch is reported once per endpoint, and from the finished path nothing can
 * tell the id of a plugin or the name of a memory from a word of the route.
 */
export function route(words: TemplateStringsArray, ...values: Array<string | number>): Route {
  let path = words[0] ?? "";
  let name = path;
  values.forEach((value, i) => {
    const word = words[i + 1] ?? "";
    path += `${value}${word}`;
    // What `qs` made, not a parameter.
    name += value === "" || String(value).startsWith("?") ? word : `:${word}`;
  });
  return { path, name };
}

export async function request<T>(
  method: string,
  to: string | Route,
  body?: unknown,
  /** `keepalive` lets a request outlive the page — see `artifactStoragePatch`.
   *  `signal` cancels it — see `lib/latestLoad.ts`.
   *  `schema` only reports a response that does not match — see `check.ts`. */
  { schema, ...init }: Pick<RequestInit, "keepalive" | "signal"> & { schema?: ResponseSchema<T> } = {},
): Promise<T> {
  const { path, name } = typeof to === "string" ? { path: to, name: to } : to;
  const res = await sessionFetch(`${BASE}${path}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    ...init,
  });
  if (!res.ok) throw await failureOf(res, { method });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const value = (text ? JSON.parse(text) : undefined) as T;
  if (schema) checkResponse(`${method} ${name.replace(/\?.*$/, "")}`, schema, value);
  return value;
}

export const get = <T>(path: string | Route, schema?: ResponseSchema<T>) =>
  request<T>("GET", path, undefined, { schema });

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

export const post = <T>(path: string | Route, body?: unknown, schema?: ResponseSchema<T>, signal?: AbortSignal) =>
  request<T>("POST", path, body, signal ? { signal, schema } : { schema });

export const put = <T>(path: string | Route, body?: unknown, schema?: ResponseSchema<T>) =>
  request<T>("PUT", path, body, { schema });

export const patch = <T>(path: string | Route, body?: unknown, schema?: ResponseSchema<T>) =>
  request<T>("PATCH", path, body, { schema });

export const del = <T>(path: string | Route, body?: unknown, schema?: ResponseSchema<T>) =>
  request<T>("DELETE", path, body, { schema });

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
