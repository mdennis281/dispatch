/**
 * Fastify app factory. Wires the shared seam every service builds on:
 *   - @fastify/websocket   (the multiplexed event stream; routes added by the WS layer)
 *   - @fastify/static      (serves the built SPA at ../client/dist when present)
 *   - GET /api/health      (readiness probe — see health.ts)
 * The config, Store, and EventBus are decorated onto the instance as `app.cm`
 * so downstream route/service registrars share one wired context.
 */
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyServerOptions } from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { config as defaultConfig, type ServerConfig } from "./config.js";
import { bus as defaultBus, type EventBus } from "./bus.js";
import { Store } from "./store/index.js";
import {
  createServices,
  type Services,
  type ServiceOverrides,
} from "./services/container.js";
import { registerRoutes } from "./routes/index.js";
import { migrateManagerToolNames } from "./services/manager-tool-migration.js";
import { isIntegrationBridgePath, isManagerBridgePath } from "./services/mcp/manager-http.js";
import { isBrowserPreviewStreamPath } from "./routes/browser-preview.js";
import { healthReport } from "./health.js";
import { startPerfMonitor } from "./perf.js";
import { registerRequestLog } from "./request-log.js";
import { frameworkErrorReply, newRequestId, registerErrorPath } from "./http/error-path.js";
import { logger } from "./log.js";
import { registerSecurityHeaders } from "./security-headers.js";
import { noteUpgradeRefusal, watchUpgradeSockets } from "./upgrade-sockets.js";
import { describeTrustProxy, parseTrustProxy, trustProxyError } from "./trust-proxy.js";
import { isLocalRequest, LOCAL_ONLY_MESSAGE, LOCAL_ONLY_PAGE } from "./local-only.js";
import {
  FOREIGN_HOST_MESSAGE,
  FOREIGN_HOST_PAGE,
  FOREIGN_ORIGIN_MESSAGE,
  isOwnHost,
  isOwnOrigin,
  loopbackPortsOf,
  originCheckApplies,
} from "./same-origin.js";
import { isWithin, viewerPathParams, viewerRefusal } from "./viewer-policy.js";
import { canonicalRequestPath } from "./request-path.js";
import { AuthService, type AnyRequestIdentity } from "./services/auth.js";
import { OAuthServer } from "./services/oauth-server.js";
import { HttpError, INTEGRATION_TOKEN_PREFIX } from "@dispatch/shared";
import { realProjects } from "@dispatch/shared";
import { readFault } from "./store/read-fault.js";

/** Wired context shared across routes/services via `app.cm`. */
export interface CmContext {
  config: ServerConfig;
  store: Store;
  bus: EventBus;
}

declare module "fastify" {
  interface FastifyInstance {
    cm: CmContext;
    services: Services;
    auth: AuthService;
    /** Dispatch as an OAuth 2.1 authorization server for remote-MCP connectors; see services/oauth-server.ts. */
    oauthServer: OAuthServer;
    /**
     * Begin a graceful shutdown. Decorated by `installShutdown`, which the
     * ENTRYPOINT wires — never `buildApp` — so it is genuinely absent in tests
     * and anywhere the app is built but not run. `POST /api/shutdown` refuses
     * rather than pretending when it's missing.
     */
    requestShutdown?: (reason: string) => Promise<void>;
    /**
     * The same teardown, ending in an exit the launcher answers by starting us
     * again. Decorated only when the launcher says it will (`DISPATCH_RESTART`);
     * see `installShutdown`. Absent under `pnpm dev`.
     */
    requestRestart?: (reason: string, resumeAgents: boolean) => Promise<void>;
    /** A stop or restart has already begun. Decorated alongside `requestShutdown`. */
    shuttingDown?: () => boolean;
  }
  interface FastifyRequest {
    authIdentity?: AnyRequestIdentity;
  }
}

export interface BuildAppOptions {
  config?: ServerConfig;
  store?: Store;
  bus?: EventBus;
  /** Pre-built service container (tests inject fakes); built from ctx otherwise. */
  services?: Services;
  /** Per-service overrides used when `services` isn't supplied (tests inject fakes). */
  serviceOverrides?: ServiceOverrides;
  /** Override the client dist dir (defaults to ../client/dist relative to this file). */
  clientDist?: string;
  /** Dev mode: serve the SPA + HMR via Vite middleware on this same port. */
  dev?: boolean;
}

const here = dirname(fileURLToPath(import.meta.url));

/** The paths an integration token may reach — the REST surface and its MCP mount. */
export function isIntegrationApiPath(path: string): boolean {
  return (
    path === "/api/integration" ||
    path.startsWith("/api/integration/") ||
    isIntegrationBridgePath(path)
  );
}

/**
 * The three `/api/oauth/` endpoints exempt from the JWT gate. EXACT paths, and
 * only these: they ARE the credential exchange and carry their own proof (a
 * PKCE verifier bound to the consent, a client secret, a refresh token), and a
 * connector calling them holds no Dispatch session by definition. The consent
 * endpoints under `/api/oauth/requests/` are deliberately NOT here — the
 * decision is the one step that must come from the owner's logged-in session.
 * Registration is rate-limited per address inside the handler because, exempt,
 * it is otherwise a free write into the state database.
 */
export function isOAuthExchangePath(path: string): boolean {
  return path === "/api/oauth/register" || path === "/api/oauth/token" || path === "/api/oauth/revoke";
}

/** Build (but do not listen on) the Fastify app. */
export async function buildApp(
  opts: BuildAppOptions = {},
): Promise<FastifyInstance> {
  const config = opts.config ?? defaultConfig;
  const store = opts.store ?? new Store(config.dataDir, config.configDir);
  // Loop-lag sampling from the first moment there is a loop worth watching.
  // Idempotent, so the tests' many apps share one histogram; `perf.log` is
  // only written when a data dir was actually configured.
  startPerfMonitor({ dataDir: config.dataDir });
  const bus = opts.bus ?? defaultBus;

  await store.init();

  const services =
    opts.services ?? createServices({ config, store, bus, ...(opts.dev ? { dev: true } : {}) }, opts.serviceOverrides);
  // Before Fastify, because `trustProxy` is a constructor option: changing the
  // setting therefore needs a restart, and the session panel says so.
  const settings = await store.getSettings();
  const envTrustProxy = config.trustProxy ?? "";
  // `||`, not `??` — a setting cleared to empty defers to the environment.
  const wantTrustProxy = settings.auth?.trustedProxies?.trim() || envTrustProxy;
  const badTrustProxy = trustProxyError(wantTrustProxy);
  if (badTrustProxy) {
    // Warn and carry on rather than throw: handing a typo to proxy-addr fails
    // inside the Fastify constructor, and a server that won't boot is a much
    // worse answer to a mistyped subnet than one that doesn't trust it.
    logger("dispatch").warn("ignoring trusted proxies setting", { value: wantTrustProxy, why: badTrustProxy });
  }
  const trustProxy = badTrustProxy ? undefined : parseTrustProxy(wantTrustProxy);
  const auth = new AuthService(store, undefined, {
    fromEnv: envTrustProxy,
    // The OUTCOME, not the input: `off` is a valid value that trusts nobody, so
    // reporting the raw string would have the boot banner and the settings
    // panel both announce that `off` is being trusted.
    active: badTrustProxy ? "" : describeTrustProxy(wantTrustProxy),
  });

  // Base64/data-URL image uploads (POST /api/chats/:id/assets) ride the JSON body,
  // so the body cap must clear the route's MAX_UPLOAD_BYTES (12 MiB) with headroom
  // for base64 (~+34%) + JSON wrapping. Fastify's 1 MiB default would 413 any
  // real screenshot/photo before the handler's own size check ever ran.
  // Annotated rather than inlined: spreading a conditional into the call makes
  // TypeScript pick the HTTP/2 overload, and every later `app` use stops
  // type-checking against the plain-HTTP instance the rest of the file expects.
  const options: FastifyServerOptions = {
    logger: false,
    bodyLimit: 16 * 1024 * 1024,
    // Omitted entirely when unset, so Fastify keeps its own default of `false`
    // and `req.ip` stays the socket peer. See trust-proxy.ts.
    ...(trustProxy === undefined ? {} : { trustProxy }),
    // Destroy every open connection at close, not just the idle ones. Fastify
    // runs `server.close()` as an `onClose` hook registered at preReady, AHEAD
    // of ours, and that waits for every in-flight request to finish. So one
    // Codex chat parked in `watch_pr` on the manager bridge, or one 29s
    // `/api/projects/:id/memory` on a loaded box, held `services.dispose()` off
    // until the 20s grace timer `exit(1)`ed. Then the resume capture never ran,
    // the broker never settled, and every running chat came back from the
    // update as `error`. A request that is still in flight while we shut down
    // has no answer worth waiting for.
    forceCloseConnections: true,
    genReqId: newRequestId,
    frameworkErrors: frameworkErrorReply,
  };
  const app = Fastify(options);
  // Fastify's stock JSON parser answers a bodyless POST that still carries
  // `content-type: application/json` with FST_ERR_CTP_EMPTY_JSON_BODY (400)
  // before any handler runs. Browsers and fetch wrappers send exactly that, and
  // it silently broke every bodyless auth endpoint (TOTP setup, passkey
  // enrollment, invites, logout, disable). An empty body is simply no body.
  app.addContentTypeParser<string>("application/json", { parseAs: "string" }, (_req, body, done) => {
    // Strictly empty only — a whitespace-only payload is malformed JSON, and
    // trimming would copy every byte of a 16 MiB base64 image upload.
    if (body.length === 0) return done(null, undefined);
    try { done(null, JSON.parse(body) as unknown); }
    catch { done(new HttpError(400, "Invalid JSON body.")); }
  });
  // RFC 6749 mandates form encoding at the token and revocation endpoints, and
  // every OAuth client library sends it. Fastify has no parser for it out of
  // the box — without this, `POST /api/oauth/token` answers 415 to every
  // connector before the handler runs. Parsed to a flat object; a repeated key
  // keeps its last value, which is all the grant parameters ever need.
  //
  // ONLY there. Registered globally, it made a form-encoded body valid input
  // for every route, which is exactly what a cross-site `<form method=post>`
  // sends without a CORS preflight: `chatId=…&command=…` was a well-formed
  // `POST /api/terminals/run`. The Origin check in the gate is what refuses
  // that page; this keeps a browser that ever omits Origin from getting a body
  // parsed anywhere else. Nothing in the SPA posts a native form.
  app.addContentTypeParser<string>("application/x-www-form-urlencoded", { parseAs: "string" }, (req, body, done) => {
    if (!isOAuthExchangePath(canonicalRequestPath(req.url))) {
      return done(new HttpError(415, "Unsupported Media Type: application/x-www-form-urlencoded"));
    }
    done(null, Object.fromEntries(new URLSearchParams(body)));
  });

  // First, so its request id is on every reply, the gate's refusals included.
  registerErrorPath(app, {
    isContractPath: (url) => {
      const path = canonicalRequestPath(url);
      return isIntegrationApiPath(path) || isOAuthExchangePath(path);
    },
    ownsNotFound: !opts.dev,
  });
  // Before the routes, so the hooks see every one of them. The companion to
  // `perf.log`: that one says the loop stalled, this one says which request it
  // cost. Neither writes a byte while the server is healthy.
  registerRequestLog(app, { dataDir: config.dataDir });
  // nosniff, referrer and frame protection on every reply. See the module for
  // why it stops short of a full CSP and what it checked before denying framing.
  registerSecurityHeaders(app);

  app.decorate("cm", { config, store, bus } satisfies CmContext);
  app.decorate("services", services);
  app.decorate("auth", auth);
  // Built here rather than in the container because it mints THROUGH the auth
  // service, which only exists at this level.
  const oauthServer = new OAuthServer({ store, auth });
  app.decorate("oauthServer", oauthServer);

  /**
   * RFC 9728 §5.1: a 401 on the integration MCP mount names the protected-
   * resource metadata so an MCP client can discover the authorization server
   * from the refusal alone — that header is the whole of what "connect Dispatch
   * to Claude.ai by URL" relies on. Absent when OAuth is not offered.
   */
  const unauthorized = async (reply: FastifyReply, path: string, message: string) => {
    if (isIntegrationBridgePath(path)) {
      const challenge = await oauthServer.challenge(path);
      if (challenge) reply.header("www-authenticate", challenge);
    }
    return reply.code(401).send({ error: message });
  };

  /**
   * Whether a viewer-supplied repo path is a registered project's checkout or
   * lies under its worktree root. Both sides go through `realpath`, so a
   * junction inside a project that points elsewhere on disk is judged by where
   * it LEADS — git follows it, so this has to.
   */
  const insideAProject = async (candidate: string): Promise<boolean> => {
    const target = await realpath(candidate).catch(() => resolve(candidate));
    for (const project of realProjects(await store.listProjects().catch(readFault("project list", {}, [])))) {
      if (!project.repoPath) continue;
      for (const root of [project.repoPath, services.worktrees.worktreeRoot(project)]) {
        const real = await realpath(root).catch(() => resolve(root));
        if (isWithin(real, target)) return true;
      }
    }
    return false;
  };

  // A single gate covers every current and future API route. Missing auth
  // settings resolve to disabled.
  app.addHook("onRequest", async (req, reply) => {
    // Canonical, not raw: the router decodes `%73` to `s` before matching, so a
    // check against the raw string is a check against a different request.
    // See request-path.ts.
    const path = canonicalRequestPath(req.url);
    // Sign-in off means "nobody to authenticate", which is only true of the
    // person at this computer. The launcher binds every interface, and this
    // used to be a bare `return` — the whole API, shell included, open to the
    // LAN. Every path, the SPA and setup included: a fresh install's
    // first-owner wizard is exactly what a peer must not get to first. See
    // `local-only.ts` for the callers this was checked against.
    const enabled = await auth.enabled();
    const api = path.startsWith("/api/") || path === "/ws";
    if (!enabled) {
      if (!isLocalRequest(req.raw)) {
        noteUpgradeRefusal(req, "sign-in is off and the caller is not on this computer");
        if (api) return reply.code(403).send({ error: LOCAL_ONLY_MESSAGE });
        return reply.code(403).type("text/html; charset=utf-8").send(LOCAL_ONLY_PAGE);
      }
      // DNS rebinding. A page on attacker.example that has re-resolved itself
      // to 127.0.0.1 is local by peer address AND same-origin with itself, so
      // neither the check above nor the Origin check below catches it. Its
      // Host still says attacker.example. Sign-in off only: with it on, proxies
      // and canonical-URL hosts send arbitrary Hosts, and a rebound page has no
      // credentials. See `same-origin.ts`.
      if (!isOwnHost(req.raw)) {
        noteUpgradeRefusal(req, "asked for under another host's name");
        if (api) return reply.code(403).send({ error: FOREIGN_HOST_MESSAGE });
        return reply.code(403).type("text/html; charset=utf-8").send(FOREIGN_HOST_PAGE);
      }
    }
    // Cross-site WebSocket hijacking and CORS simple requests. Any page in the
    // owner's browser could open `/ws` (WebSockets ignore CORS; with sign-in
    // off that socket IS the owner) or POST a form-encoded body to any route.
    // The browser's Origin is the one thing such a page cannot fake, so where
    // one is sent it must be Dispatch's. No Origin = not a browser page (CLI,
    // agents, the MCP bridge, curl), and the OAuth exchange is exempt because
    // it answers CORS `*` by design and carries its own proof. Both sign-in
    // states: with sign-in on it is defence in depth, and login CSRF is still
    // a thing. The caller inventory is in `same-origin.ts`.
    const origin = req.headers.origin;
    if (origin !== undefined && !isOAuthExchangePath(path) &&
        originCheckApplies(req.method, path, isBrowserPreviewStreamPath(path))) {
      const own = isOwnOrigin(origin, {
        protocol: req.protocol,
        host: req.host,
        rawHost: req.headers.host,
        loopbackPorts: loopbackPortsOf(req.raw),
        // Read only for a request that carries an Origin that needs checking.
        // Everything else would otherwise pay for a settings read.
        canonicalUrl: (await auth.settings())?.canonicalUrl,
      });
      if (!own) {
        noteUpgradeRefusal(req, "another site's page");
        return reply.code(403).send({ error: FOREIGN_ORIGIN_MESSAGE });
      }
    }
    if (!enabled) return;
    // `/api/update/progress` is exempt for the same reason `/api/health` is: the
    // updating screen polls it across a restart, and it must answer during the
    // window where the tab has no live session to authenticate with. It gates
    // its own log tail on a bearer token — see routes/update.ts.
    if (path === "/api/health" || path === "/api/update/progress" ||
        path === "/api/auth/status" ||
        path === "/api/auth/login" || path === "/api/auth/refresh" ||
        path === "/api/auth/enable" || path === "/api/auth/setup/redeem" ||
        path === "/api/auth/passkeys/login/options" || path === "/api/auth/passkeys/login/verify" ||
        // The manager bridge has its own per-chat, ephemeral bearer grants. A
        // browser JWT cannot replace those without breaking tool isolation.
        //
        // A PREFIX, because the bridge serves one path per tool category. It was
        // an exact match on the parent path, which stopped matching the moment
        // the category segment was added: with auth ON, Codex dialled
        // `/api/mcp/manager/session` with a grant token, `verifyJwt` returned
        // null for it, and every Dispatch tool 401'd for the whole session.
        // Auth-disabled installs never saw it.
        isManagerBridgePath(path) ||
        // The OAuth credential exchange — see `isOAuthExchangePath` for why
        // exactly these three and nothing else under `/api/oauth/`.
        isOAuthExchangePath(path)) return;
    // The browser-preview stream is a WebSocket too, and a browser WebSocket
    // cannot send an Authorization header — so it takes the same ticket.
    if (path === "/ws" || isBrowserPreviewStreamPath(path)) {
      const ticket = new URL(req.url, "http://dispatch.local").searchParams.get("ticket") ?? undefined;
      const found = await auth.authenticateWs(ticket);
      if (!found) {
        noteUpgradeRefusal(req, auth.whyWsRefused(ticket));
        return reply.code(401).send({ error: "Authentication required." });
      }
      req.authIdentity = found;
      // A viewer may open both sockets — watching is the point — and is held
      // to reads frame by frame inside them (ws.ts, browser-preview.ts).
      return;
    }
    if (!path.startsWith("/api/")) return;
    const header = req.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    // Integration tokens BEFORE the JWT path. They are not sessions: handing a
    // `dsp_` bearer to `verifyJwt` would reject it with a message about sessions
    // for a credential that was never one. The prefix is the discriminant.
    if (token?.startsWith(INTEGRATION_TOKEN_PREFIX)) {
      const integration = await auth.authenticateIntegration(token);
      if (!integration) return unauthorized(reply, path, "Invalid or revoked integration token.");
      // A token reaches ONLY the curated surface and the integration MCP
      // mount. Every other `/api/` route is the SPA's, reads no identity
      // beyond "the gate let it through", and would answer a `projects:read`
      // token as if it were the owner — terminals, settings, permission
      // approvals, the lot. Scopes are meaningless unless the surface they
      // apply to is the only one a token can see.
      if (!isIntegrationApiPath(path)) {
        return reply.code(403).send({
          error: "Integration tokens may only call /api/integration/* and /api/mcp/integration/*.",
        });
      }
      // Counted on the way in, so a flood is refused before it costs a handler.
      const retryAfter = auth.tokens.checkRate(integration.tokenId);
      if (retryAfter !== null) {
        return reply
          .code(429)
          .header("retry-after", String(retryAfter))
          .send({ error: "Rate limit exceeded for this token.", retryAfter });
      }
      req.authIdentity = integration;
      return;
    }
    const found = await auth.authenticateAccess(token);
    if (!found) return unauthorized(reply, path, "Authentication required.");
    req.authIdentity = found;
    // Read-only accounts are held here, once, for every route that exists or
    // will — see viewer-policy.ts for why this is default-deny rather than a
    // check in each handler.
    if (found.user.role === "viewer") {
      const refusal = viewerRefusal(req.method, path);
      if (refusal) return reply.code(403).send({ error: refusal, readOnly: true });
      for (const candidate of viewerPathParams(path, (req.query ?? {}) as Record<string, unknown>)) {
        if (!(await insideAProject(candidate))) {
          return reply.code(403).send({ error: "Read-only access covers repositories inside a project only.", readOnly: true });
        }
      }
    }
  });

  await app.register(fastifyWebsocket);
  watchUpgradeSockets(app);

  if (opts.dev) {
    // Dev: Vite runs in-process (middleware mode) so the SPA and HMR are served
    // from this same port. `/api` + `/ws` still resolve to their Fastify handlers.
    // Loaded dynamically so vite never enters the prod/test dependency graph.
    const { attachViteDev } = await import("./dev-vite.js");
    await attachViteDev(app);
  } else {
    const clientDist = opts.clientDist ?? resolve(here, "../../client/dist");
    if (existsSync(clientDist)) {
      await app.register(fastifyStatic, { root: clientDist });
    }
  }

  // 503 when degraded, so a caller that only looks at the status code (the
  // verify harness, any future load balancer) still gets the right answer
  // without parsing the body.
  app.get("/api/health", async (_req, reply) => {
    const report = await healthReport({
      store,
      dataDir: config.dataDir,
      ...(config.configDir ? { configDir: config.configDir } : {}),
      ...(opts.dev ? { dev: true } : {}),
      ...(opts.clientDist ? { clientDist: opts.clientDist } : {}),
    });
    return reply.code(report.ok ? 200 : 503).send(report);
  });

  registerRoutes(app);

  // Carry permission allowlists and metric rows off the retired `manager` MCP
  // server name.
  //
  // BEFORE the server listens, and this ordering is load-bearing:
  // `services.warm()` calls `resume.restore()`, which re-arms auto-resumes
  // persisted before the last shutdown — and one that came due while the
  // process was down arms at a 0 ms timer. Running the migration afterwards
  // means it awaits file reads, yields the loop, and that session starts
  // against an allowlist that has not been migrated yet: a permission prompt on
  // a tool approved months ago, which is the exact failure the migration exists
  // to prevent. `warm()` runs from `start.ts` after `listen`, so staying here —
  // ahead of both — keeps the guarantee without depending on where in boot
  // `resume.restore()` currently sits.
  //
  // Never fatal — the worst case if it is skipped is that same prompt, which is
  // strictly better than a server that will not boot.
  //
  // The Claude settings scan follows the Claude plugin's switch, read off the
  // settings rather than the registry: plugins activate in `services.start()`,
  // below, so at this point the registry is still empty either way.
  const claudeOn = (await store.settingsOrNull())?.plugins?.claude?.enabled !== false;
  await migrateManagerToolNames(
    store,
    realProjects(await store.listProjects().catch(readFault("project list", {}, [])))
      .map((p) => p.repoPath)
      .filter(Boolean),
    undefined,
    undefined,
    claudeOn,
  ).catch(logger("services").swallow("manager tool name migration failed"));
  try {
    const moved = services.metrics.migrateLegacyManagerDetail();
    if (moved) logger("metrics").info("re-filed metric rows onto their tool category", { rows: moved });
  } catch {
    /* telemetry cosmetics must never stop a boot */
  }

  // Background wiring (attention aggregation, notifier, auto-checkpoint).
  // Best-effort; a failure here must not stop the app booting.
  //
  // Only the BOUNDED half of boot. The half that scales with the install — the
  // PR catalog backfill, the runner/terminal reconciles, worktree detection —
  // is `services.warm()`, which `start.ts` calls after `app.listen()`. Awaiting
  // it here is what it used to do, and it held the port shut long enough on a
  // large install for `install.mjs` to roll a healthy update back.
  await services.start().catch(logger("services").swallow("services failed to start; the server is up without them", undefined, { level: "error" }));

  // Tear the service container down with the server, then release the state
  // database — services dispose FIRST because their teardown still writes (the
  // broker persists live session state, the terminal service flushes its
  // write-behind buffer), and a store closed underneath them would silently
  // reopen mid-shutdown.
  app.addHook("onClose", async () => {
    await auth.dispose().catch(() => {});
    await services.dispose().catch(() => {});
    store.close();
  });

  return app;
}
