/**
 * With sign-in OFF, Dispatch answers this computer and nobody else.
 *
 * The installed launcher binds every interface, so that turning sign-in ON
 * takes effect the moment it is saved — no restart, no rebind, nothing for the
 * user to remember. The price of that bind was that, with sign-in off (the
 * default), every device on the LAN got the whole API: `POST /api/terminals/run`
 * is a shell, `/ws` is every chat, and a fresh install's first-owner setup
 * could be claimed by whoever on the network reached it before its owner did.
 *
 * So the gate in `app.ts` asks this module one question when auth is off — is
 * the request from this machine? — and refuses everything that is not, on every
 * path, before any route runs.
 *
 * WHO ELSE MIGHT CALL IN WITH AUTH OFF, and what happens to them. Each was
 * checked against the code, not assumed; none is exempt:
 *
 * - The manager MCP bridge (`/api/mcp/manager/*`): agents dial the origin
 *   `start.ts` hands them, which is `127.0.0.1` under a wildcard bind and the
 *   bound address otherwise — same machine either way (see `isSameMachine`).
 * - Launcher health probes, the PWA URL, `upgrade.mjs`'s gate, install-smoke:
 *   all `http://127.0.0.1:<port>`.
 * - `/api/update/progress` across an upgrade restart: polled by the tab that
 *   started the update, which with auth off can only be a local one.
 * - Webhooks (`routes/webhooks.ts`): outbound only. Dispatch POSTs to
 *   subscribers; nothing is received.
 * - The remote-host plugin: dials OUT over SSH and asks for no reverse forward,
 *   so a remote machine never opens a connection to this port.
 * - OAuth and integration tokens (`/api/oauth/*`, `/api/integration/*`): the
 *   OAuth server refuses to run with auth off (`OAuthServer.availability`), and
 *   a token cannot be minted without a signed-in owner. Nothing to keep open.
 * - Sub-app previews: their dev servers listen on their own ports, which this
 *   gate never sees. The browser-preview stream rides this port and is refused
 *   like everything else.
 *
 * Exempting any of these would need that route to carry its own
 * authentication, and the reason written next to the exemption.
 */
import type { IncomingMessage } from "node:http";

/**
 * 127.0.0.0/8 and ::1, including the IPv4-mapped form a dual-stack socket
 * reports (`::ffff:127.0.0.1`). Nothing broader: `localhost` NAMES are a client
 * concern, and a peer address is never a name.
 */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const lower = address.toLowerCase();
  if (lower === "::1" || lower === "0:0:0:0:0:0:0:1") return true;
  const v4 = lower.startsWith("::ffff:") ? lower.slice(7) : lower;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

/**
 * Headers a reverse proxy adds to say "this came from someone else". Any one of
 * them on a loopback connection means the socket is the proxy's and the person
 * is not — a Caddy or cloudflared on this box would otherwise launder the whole
 * LAN (or the internet) into "local". Checked for PRESENCE, not trusted for
 * content: `trustProxy` decides whose `X-Forwarded-For` feeds `req.ip`, and
 * that is a different question from whether the request is local at all.
 * `X-Real-IP` because nginx's stock config sets only that one.
 */
const FORWARDING_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip"] as const;

function isForwarded(req: IncomingMessage): boolean {
  return FORWARDING_HEADERS.some((name) => req.headers[name] !== undefined);
}

/**
 * Is the peer on the other end of this socket this computer?
 *
 * Read off the RAW socket, never `req.ip`: with a proxy trusted, `req.ip` is
 * whatever `X-Forwarded-For` claimed, and a client claiming `127.0.0.1` must
 * not be believed about its own address.
 *
 * Loopback, or a peer address equal to the address the connection ARRIVED on.
 * The second covers `DISPATCH_HOST=<this box's LAN IP>`: nothing is listening on
 * 127.0.0.1 then, so the owner's own browser — and the agents, whose bridge
 * origin `start.ts` sets to the bound address — reach it as that IP, and would
 * otherwise be locked out of the very Settings page that turns sign-in on. A
 * remote host cannot complete a TCP handshake from our own address: the SYN-ACK
 * goes to us, not to it.
 */
export function isSameMachine(req: IncomingMessage): boolean {
  const socket = req.socket;
  const peer = socket?.remoteAddress;
  if (isLoopbackAddress(peer)) return true;
  return !!peer && peer === socket?.localAddress;
}

/** Local in the sense the auth-off gate needs: this machine, and not proxied. */
export function isLocalRequest(req: IncomingMessage): boolean {
  return isSameMachine(req) && !isForwarded(req);
}

export const LOCAL_ONLY_MESSAGE =
  "Sign-in is off, so Dispatch only accepts connections from this computer. " +
  "Turn on sign-in in Settings to use it from other devices.";

/**
 * What a browser that navigated here gets instead of the SPA: a page a person
 * can read, not `{"error":…}`. Static, no scripts, nothing interpolated.
 */
export const LOCAL_ONLY_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dispatch — this computer only</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #111; color: #eee; }
  main { max-width: 32rem; padding: 2rem; }
  h1 { font-size: 1.25rem; margin: 0 0 .75rem; }
  p { margin: 0 0 .75rem; color: #bbb; }
</style>
</head>
<body>
<main>
<h1>Dispatch only accepts connections from its own computer</h1>
<p>Sign-in is off, so this Dispatch can only be used on the computer it runs on.</p>
<p>To use it from this device, open Dispatch on that computer and turn on sign-in in Settings. No restart is needed.</p>
</main>
</body>
</html>
`;
