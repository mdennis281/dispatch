/**
 * Two checks that stop a web page in the owner's OWN browser from driving
 * Dispatch. `local-only.ts` keeps other machines out; it cannot help here,
 * because the attacker's request really does come from this computer — the
 * browser makes it.
 *
 * 1. ORIGIN (every request that can change something). Browsers attach
 *    `Origin` to every WebSocket handshake and to every non-GET/HEAD fetch or
 *    form POST, and a page cannot forge or remove it. Nothing else here can
 *    tell a Dispatch tab apart from evil.example's tab:
 *    - Cross-site WebSocket hijacking. A WebSocket is not subject to CORS, so
 *      `new WebSocket("ws://127.0.0.1:4318/ws")` from any site used to open the
 *      full event stream. With sign-in off a socket with no identity is the
 *      owner, so that page could create chats, send messages, switch modes and
 *      answer permission prompts (`routes/dispatch.ts`).
 *    - CORS "simple requests". A `<form method=post>` or `fetch(…, {mode:
 *      "no-cors"})` with a form-encoded or text/plain body skips the preflight.
 *      `app.ts` parses `application/x-www-form-urlencoded` for the OAuth token
 *      endpoint, so `command=…&chatId=…` reached `POST /api/terminals/run` as a
 *      perfectly good body. The attacker cannot read the reply; it does not need
 *      to.
 *    A request with NO Origin is not a browser page acting cross-site (CLI,
 *    agents, the manager MCP bridge, curl, server-to-server OAuth, the
 *    launcher's probes), so it is not this check's business.
 *
 * 2. HOST, sign-in OFF only (DNS rebinding). attacker.example first resolves to
 *    the attacker, serves a page, then re-resolves to 127.0.0.1. From then on
 *    the page is SAME-origin with "attacker.example:4318", so the Origin check
 *    passes and the browser even lets it read the replies. The one thing it
 *    cannot change is the Host it sends: still `attacker.example`. So with
 *    sign-in off the Host must be a name or address of this machine. With
 *    sign-in ON this check is left off: reverse proxies and canonical-URL hosts
 *    send all kinds of Host values, and a rebound page holds no credentials.
 *
 * WHO SENDS AN ORIGIN, and what happens to each one. Checked against the code:
 * - The SPA and the installed PWA: same scheme + host as the request. Allowed.
 * - The dev server: Vite runs in-process on the API port (`dev-vite.ts`), so
 *   same origin. HMR's socket is Vite's own server on another port and never
 *   reaches here.
 * - Artifact frames (`<iframe sandbox srcdoc>`, Origin `null`): their CSP is
 *   `connect-src data: blob:`, so they cannot call the API or open a socket at
 *   all. They talk to the pane by postMessage. Nothing to allow; `null` is
 *   refused.
 * - Artifact and runner-log pop-outs: `window.open` on `location.origin`. Same
 *   origin.
 * - Plugin panels and plugin client scripts: loaded by `import()` INTO the SPA
 *   (`routes/plugin-client.ts`), so they run on the SPA's origin.
 * - The service worker (`client/public/sw.js`): same origin by definition.
 * - The updating screen polling `/api/update/progress`: a GET, not checked.
 * - Push and notifications: a notification click NAVIGATES, a GET.
 * - Sub-app previews: their own ports, they never call Dispatch.
 * - The browser-preview stream WS: opened by the SPA on `location.host`.
 * - A browser-resident MCP client (the MCP Inspector) doing OAuth discovery,
 *   registration and the token exchange from ITS origin: the one real
 *   cross-origin caller. Discovery is GET. The three exchange POSTs
 *   (`isOAuthExchangePath`) are EXEMPT: they answer CORS `*` on purpose, read
 *   no cookie or session, and each carries its own proof (a PKCE verifier, a
 *   client secret, a refresh token). The OAuth server refuses to run with
 *   sign-in off, so there is nothing for an attacker page to exchange.
 * - The integration MCP mount (`/api/mcp/integration`): it sends no CORS
 *   headers, so a browser client cannot use it cross-origin today. It stays
 *   under the check. If it ever gets CORS, its `dsp_` bearer would justify an
 *   exemption, written down here.
 */
import type { IncomingMessage } from "node:http";
import { hostname as osHostname, networkInterfaces } from "node:os";
import { isLoopbackAddress } from "./local-only.js";

/**
 * Does this request need a same-origin `Origin` (when it carries one)?
 * WebSocket upgrades on either socket, and anything under `/api/` that is
 * not GET/HEAD/OPTIONS. A GET can still be sent cross-site (an `<img>`), but it
 * arrives with no Origin at all, so checking GETs would refuse nothing an
 * attacker sends. And the browser will not show a cross-origin GET's reply to
 * the page that asked, because none of these routes sends CORS headers.
 * OPTIONS is the OAuth endpoints' CORS preflight.
 */
export function originCheckApplies(method: string, path: string, isStream: boolean): boolean {
  if (path === "/ws" || isStream) return true;
  if (!path.startsWith("/api/")) return false;
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

/** `scheme://host[:port]` normalised the way a browser writes it (default ports dropped), or undefined. */
function originOf(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

export interface OriginContext {
  /** Fastify's `req.protocol` (`X-Forwarded-Proto` when a proxy is trusted). */
  protocol: string;
  /** Fastify's `req.host` (`X-Forwarded-Host` when a proxy is trusted). */
  host: string | undefined;
  /** The raw `Host` header. */
  rawHost: string | undefined;
  /**
   * Ports a loopback alias may carry: the one the connection arrived on, and
   * the Host's port when the Host is itself a loopback name (that request
   * reached a loopback listener on that port, i.e. us or a local proxy in
   * front of us).
   */
  loopbackPorts: number[];
  /** `auth.canonicalUrl`, when configured. */
  canonicalUrl: string | undefined;
}

/**
 * Is `origin` Dispatch itself? Accepted:
 * - the request's own scheme + Host. That is the SPA as reached by whatever
 *   name the person typed.
 * - `https://` + the request's Host. A TLS-terminating proxy that is not
 *   trusted (or sends no `X-Forwarded-Proto`) makes `req.protocol` say http
 *   while the page is https. A page served over https with our Host is either
 *   us behind that proxy or someone holding our hostname's certificate.
 * - the configured canonical URL, which is what passkeys and invites already
 *   treat as Dispatch's origin.
 * - localhost / 127.0.0.1 / [::1] on the listening port. The launcher opens
 *   127.0.0.1 and a person may have bookmarked localhost. Whatever answers on
 *   that loopback port IS this server.
 * `null` and anything that is not http(s) are never Dispatch.
 */
export function isOwnOrigin(origin: string, ctx: OriginContext): boolean {
  const want = originOf(origin);
  if (!want) return false;
  const allowed = new Set<string>();
  const add = (value: string | undefined) => {
    const normal = value ? originOf(value) : undefined;
    if (normal) allowed.add(normal);
  };
  for (const host of [ctx.host, ctx.rawHost]) {
    if (!host) continue;
    add(`${ctx.protocol}://${host}`);
    add(`https://${host}`);
  }
  add(ctx.canonicalUrl);
  for (const port of ctx.loopbackPorts) {
    for (const scheme of ["http", "https"]) {
      for (const name of ["localhost", "127.0.0.1", "[::1]"]) add(`${scheme}://${name}:${port}`);
    }
  }
  return allowed.has(want);
}

/** Every port a loopback alias of this server may be on; see {@link OriginContext.loopbackPorts}. */
export function loopbackPortsOf(req: IncomingMessage): number[] {
  const ports = new Set<number>();
  const local = req.socket?.localPort;
  if (local) ports.add(local);
  const host = req.headers.host;
  const name = host ? hostnameOf(host) : undefined;
  if (host && name && (name === "localhost" || isLoopbackAddress(name))) {
    try {
      const port = Number(new URL(`http://${host}`).port || 80);
      if (port) ports.add(port);
    } catch { /* an unparseable Host contributes nothing */ }
  }
  return [...ports];
}

/** The hostname part of a Host header, brackets and port stripped, lower-cased. */
export function hostnameOf(host: string): string | undefined {
  try {
    const name = new URL(`http://${host}`).hostname.toLowerCase();
    return name.startsWith("[") && name.endsWith("]") ? name.slice(1, -1) : name;
  } catch {
    return undefined;
  }
}

function unmapped(address: string): string {
  const lower = address.toLowerCase();
  return lower.startsWith("::ffff:") ? lower.slice(7) : lower;
}

// `os.networkInterfaces()` is a syscall. The gate runs it on every request
// while sign-in is off, so cache the result briefly. Ten seconds is short
// enough that a DHCP renewal or a VPN coming up is picked up before anyone
// notices.
let cachedAddresses: { at: number; set: Set<string> } | undefined;
function machineAddresses(): Set<string> {
  const now = Date.now();
  if (cachedAddresses && now - cachedAddresses.at < 10_000) return cachedAddresses.set;
  const set = new Set<string>();
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) {
      // A link-local v6 address carries a zone id (`fe80::1%12`). The
      // URL-parsed Host never does.
      set.add(unmapped(entry.address).split("%", 1)[0]!);
    }
  }
  cachedAddresses = { at: now, set };
  return set;
}

/**
 * Sign-in off: does the Host name this machine? Accepted: `localhost`, any
 * loopback IP, the address the connection arrived on, any address on one of
 * this machine's interfaces, and the machine's own hostname (a person on a
 * `DISPATCH_HOST=<LAN IP>` install may reach it by name). Not `*.localhost`
 * or any other alias: an `/etc/hosts` alias looks exactly like a rebound name
 * from here, so it gets the page in `app.ts` that says which URL to use.
 *
 * A request with no Host is allowed. Every browser sends one, so its absence
 * is a hand-rolled HTTP/1.0 client, not a rebound page.
 */
export function isOwnHost(req: IncomingMessage): boolean {
  const header = req.headers.host;
  if (!header) return true;
  const name = hostnameOf(header);
  if (!name) return false;
  if (name === "localhost" || isLoopbackAddress(name)) return true;
  const local = req.socket?.localAddress;
  if (local && unmapped(local) === name) return true;
  if (machineAddresses().has(name)) return true;
  return name === osHostname().toLowerCase();
}

export const FOREIGN_ORIGIN_MESSAGE =
  "Refused: this request came from a web page that is not Dispatch.";

export const FOREIGN_HOST_MESSAGE =
  "Sign-in is off, so Dispatch only answers to this computer's own names. " +
  "Open it at http://localhost or http://127.0.0.1 on its port, or turn on sign-in in Settings.";

/**
 * What a browser that navigated to an unrecognised Host gets instead of the
 * SPA: most likely a person using a hosts-file alias, who needs to be told
 * which URL to use. Static, nothing interpolated, same idea as LOCAL_ONLY_PAGE.
 */
export const FOREIGN_HOST_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dispatch — open it by this computer's address</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #111; color: #eee; }
  main { max-width: 32rem; padding: 2rem; }
  h1 { font-size: 1.25rem; margin: 0 0 .75rem; }
  p { margin: 0 0 .75rem; color: #bbb; }
</style>
</head>
<body>
<main>
<h1>Open Dispatch at localhost or 127.0.0.1</h1>
<p>Sign-in is off, so Dispatch only answers when it is addressed by this computer's own name or address. That keeps other websites from reaching it through your browser.</p>
<p>Use http://localhost or http://127.0.0.1 with the same port, or turn on sign-in in Settings to use another name.</p>
</main>
</body>
</html>
`;
