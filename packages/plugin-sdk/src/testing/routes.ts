/**
 * The plugin's HTTP routes, called without a server.
 */
import type { PluginReply, PluginRequest } from "../index.js";

export interface Route {
  method: string;
  segments: string[];
  handler: (req: PluginRequest, reply: PluginReply) => unknown;
}

/** Match `/chats/:chatId` against `/chats/abc` → `{ chatId: "abc" }`, or null. */
export function matchRoute(route: Route, path: string): Record<string, string> | null {
  const parts = path.split("/").filter(Boolean);
  if (parts.length !== route.segments.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < parts.length; i++) {
    const seg = route.segments[i]!;
    const part = parts[i]!;
    if (seg.startsWith(":")) params[seg.slice(1)] = decodeURIComponent(part);
    else if (seg !== part) return null;
  }
  return params;
}

/** The reply object a handler sees — the structural subset in {@link PluginReply}, recorded. */
export function makeReply(): { reply: PluginReply; sent: () => { status: number; headers: Record<string, string>; body: unknown; explicit: boolean } } {
  let status = 200;
  const headers: Record<string, string> = {};
  let body: unknown;
  let explicit = false;
  const reply: PluginReply = {
    get statusCode() {
      return status;
    },
    code(s) {
      status = s;
      return reply;
    },
    header(name, value) {
      headers[name.toLowerCase()] = value;
      return reply;
    },
    type(mime) {
      headers["content-type"] = mime;
      return reply;
    },
    send(payload) {
      body = payload;
      explicit = true;
      return reply;
    },
  };
  return { reply, sent: () => ({ status, headers, body, explicit }) };
}
