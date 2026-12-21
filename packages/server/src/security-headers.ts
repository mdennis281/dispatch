/**
 * Baseline response headers for everything Fastify answers: the SPA bundle,
 * `/api`, `/plugins/<id>/*`, the OAuth pages.
 *
 * DELIBERATELY NOT A FULL CSP. A `default-src`/`script-src` policy would break
 * Vite dev + HMR (inline preamble, eval'd modules), plugin client bundles
 * loaded by bare `import()` from `/plugins/<id>/`, and artifacts' blob: URLs
 * and the inline loader in their `srcdoc`. That is a project of its own; until
 * then the only CSP directive set here is `frame-ancestors`, which governs who
 * may EMBED a response and nothing about what the response may load.
 *
 * FRAMING — WHAT LEGITIMATELY EMBEDS DISPATCH CONTENT, checked when this was
 * added, so `'self'` with no exemptions is enough:
 *  - Artifacts render in `<iframe sandbox srcdoc>`. A srcdoc document has no
 *    response of its own, so `frame-ancestors` never applies to it; and the
 *    frame cannot fetch from this origin (assets arrive as Blobs over
 *    postMessage — see client/src/lib/artifactDoc.ts).
 *  - Artifact and runner-log pop-outs are `window.open` windows, not frames.
 *  - Plugin panels are ES modules the SPA `import()`s — scripts, not frames.
 *  - Sub-app previews are served by the sub-app's own dev server on its own
 *    port, never by this one; the browser preview is a screencast.
 *  - OAuth `/oauth/authorize` is a top-level redirect to the consent page.
 * If something ever does need to be framed by ANOTHER origin, exempt that one
 * route here, with the reason — do not loosen the default.
 *
 * `onSend`, so it sees every reply including errors and 404s. A hijacked reply
 * (the MCP streams, metrics SSE) and the WebSocket upgrade bypass it, which is
 * fine: none of those is a document a browser could frame or sniff. In dev the
 * Vite middleware writes its responses raw and is not covered either — dev is
 * not what this protects.
 */
import type { FastifyInstance } from "fastify";

const FRAME_ANCESTORS = "frame-ancestors 'self'";

export function registerSecurityHeaders(app: FastifyInstance): void {
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "same-origin");
    reply.header("x-frame-options", "SAMEORIGIN");
    // Routes serving untrusted bytes (artifact downloads, chat assets) already
    // set their own `sandbox; default-src 'none'` policy. Overwriting it would
    // DROP that sandbox, so frame-ancestors is appended rather than imposed.
    const existing = reply.getHeader("content-security-policy");
    if (existing === undefined) {
      reply.header("content-security-policy", FRAME_ANCESTORS);
    } else {
      const csp = String(existing);
      if (!/(^|;)\s*frame-ancestors\b/i.test(csp)) {
        reply.header("content-security-policy", `${csp.replace(/[;\s]+$/, "")}; ${FRAME_ANCESTORS}`);
      }
    }
    return payload;
  });
}
