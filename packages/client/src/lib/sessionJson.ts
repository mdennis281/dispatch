import { sessionFetch } from "../stores/auth.js";
import { failureOf } from "./apiError.js";

/**
 * A signed-in request that answers JSON, for the auth and OAuth routes that are
 * not part of `lib/api`. A reply without a JSON body is `{}`.
 */
export async function sessionJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await sessionFetch(path, init);
  if (!response.ok) throw await failureOf(response, { method: init?.method, fallback: "Request failed" });
  return (await response.json().catch(() => ({}))) as T;
}
