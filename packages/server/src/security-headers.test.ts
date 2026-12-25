import { afterEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { EventBus } from "./bus.js";
import { registerSecurityHeaders } from "./security-headers.js";
import { removeTemp } from "./temp.testkit.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((d) => removeTemp(d))); });

function expectBaseline(headers: Record<string, unknown>) {
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["referrer-policy"]).toBe("same-origin");
  expect(headers["x-frame-options"]).toBe("SAMEORIGIN");
}

describe("security headers", () => {
  it("covers the SPA, the API and a 404 — and sets no CSP beyond frame-ancestors", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "cm-sechdr-"));
    const clientDist = await mkdtemp(join(tmpdir(), "cm-sechdr-spa-"));
    dirs.push(dataDir, clientDist);
    await writeFile(join(clientDist, "index.html"), "<!doctype html><title>spa</title>");
    const app = await buildApp({ config: { ...loadConfig(), dataDir }, bus: new EventBus(), clientDist });
    try {
      for (const url of ["/", "/index.html", "/api/health", "/api/no-such-route"]) {
        const res = await app.inject({ url });
        expectBaseline(res.headers);
        // A full policy would break Vite HMR, plugin bundles and artifacts;
        // this asserts nobody slips one in here by accident.
        expect(res.headers["content-security-policy"], url).toBe("frame-ancestors 'self'");
      }
    } finally {
      await app.close();
    }
  });

  it("appends frame-ancestors to a route's own CSP instead of replacing its sandbox", async () => {
    const app = Fastify();
    registerSecurityHeaders(app);
    app.get("/sandboxed", (_req, reply) => reply.header("content-security-policy", "sandbox; default-src 'none';").send("x"));
    app.get("/own-ancestors", (_req, reply) => reply.header("content-security-policy", "frame-ancestors 'none'").send("x"));
    try {
      const sandboxed = await app.inject({ url: "/sandboxed" });
      expectBaseline(sandboxed.headers);
      expect(sandboxed.headers["content-security-policy"]).toBe("sandbox; default-src 'none'; frame-ancestors 'self'");
      // A route that is stricter about framing keeps its own word.
      const own = await app.inject({ url: "/own-ancestors" });
      expect(own.headers["content-security-policy"]).toBe("frame-ancestors 'none'");
    } finally {
      await app.close();
    }
  });
});
