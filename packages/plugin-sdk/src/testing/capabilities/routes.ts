/** `ctx.routes`: a table of handlers the test calls. */
import type { PluginRequest } from "../../index.js";
import type { TestContext } from "../context.js";
import { type Route, makeReply, matchRoute } from "../routes.js";

export function fakeRoutes() {
  const routes: Route[] = [];
  const add = (method: string) => (path: string, handler: Route["handler"]) => {
    routes.push({ method, segments: path.split("/").filter(Boolean), handler });
  };

  const test: TestContext["routes"] = {
    call: async (method, path, init = {}) => {
      const [pathname, search] = path.split("?", 2);
      const upper = method.toUpperCase();
      for (const route of routes) {
        if (route.method !== upper) continue;
        const params = matchRoute(route, pathname ?? "/");
        if (!params) continue;
        const query: Record<string, string | string[]> = { ...(init.query ?? {}) };
        if (search) for (const [k, v] of new URLSearchParams(search)) query[k] = v;
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = v;
        const req: PluginRequest = {
          method: upper,
          url: path,
          params: { ...params, ...(init.params ?? {}) },
          query,
          headers,
          body: init.body,
        };
        const { reply, sent: result } = makeReply();
        const returned = await route.handler(req, reply);
        const r = result();
        return { status: r.status, headers: r.headers, body: r.explicit ? r.body : returned };
      }
      throw new Error(`no ${upper} ${pathname} registered — have: ${routes.map((r) => `${r.method} /${r.segments.join("/")}`).join(", ") || "(nothing)"}`);
    },
    list: () => routes.map((r) => `${r.method} /${r.segments.join("/")}`),
  };

  return {
    /** What `ctx.routes` hands the plugin's `define`, made anew for each call. */
    registrar: () => ({ get: add("GET"), post: add("POST"), put: add("PUT"), delete: add("DELETE") }),
    test,
  };
}
