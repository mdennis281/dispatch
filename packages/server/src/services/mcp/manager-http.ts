/**
 * THE MANAGER TOOLS, SERVED OVER HTTP.
 *
 * `mcp__dispatch-*__*` is Dispatch's own toolbox — wait, wait_for_chat,
 * context_usage, compact_context, watch_pr, approve_pr, terminal, remember /
 * recall / forget, run_subapp, and the MCP config editors. Every one of them
 * closes over live server objects (the TerminalService, the GitHubService, the
 * SessionBroker itself), so they are built as IN-PROCESS MCP servers: the
 * Claude Agent SDK accepts `{ type: "sdk", instance }` and calls straight into
 * it with no transport at all.
 *
 * Codex cannot do that. It only speaks to MCP servers over stdio or streamable
 * HTTP. The naive fix — a separate `manager-mcp` binary — would mean every tool
 * re-implemented against an RPC boundary, i.e. a second copy of 1800 lines that
 * drifts from the first.
 *
 * So instead we keep ONE implementation and give it a second front door. The
 * same factory produces a plain MCP-SDK `McpServer`; here we bolt a
 * `StreamableHTTPServerTransport` onto it and expose it on the Fastify server
 * Dispatch already runs. Claude keeps calling in-process; Codex dials
 * `http://127.0.0.1:<port>/api/mcp/manager/<category>` with a bearer token. Neither knows
 * the other exists, and a change to a tool lands in both at once.
 *
 * ONE TOKEN, EIGHT PATHS. Dispatch's tools are partitioned across eight category
 * servers, and Codex wants each as a separate MCP server — so the bridge mounts
 * `/api/mcp/manager/<category>` and builds only that category per request. The
 * grant stays per-CHAT: the token authorises a session, not a category, so
 * minting eight would multiply what a session has to revoke for no gain.
 *
 * SECURITY. The endpoint drives real side effects (shells, merges, memory), so
 * it is not open just because it is on loopback — anything running as the user
 * could reach it. Every session mints a single-use-scope bearer token bound to
 * its chat; a request without a token that resolves to a live grant is refused
 * before any tool is constructed. Tokens die with their session.
 */
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createManagerCategoryServer, type ManagerMcpContext } from "./manager-mcp.js";
import type { IntegrationIdentity } from "../integration-tokens.js";
import {
  MANAGER_CATEGORIES,
  managerServerName,
  toolScope,
  type ManagerCategory,
  PLUGIN_TOOL_SERVER_PREFIX,
} from "@dispatch/shared";
import { logger } from "../../log.js";

const closeLog = logger("manager-mcp");

/** A minted grant: which chat's manager tools a token unlocks. */
interface Grant {
  chatId: string;
  /** Rebuilt per request so a tool always sees current service state. */
  context: () => ManagerMcpContext;
}

/** What a session needs to hand Codex. */
export interface ManagerMcpGrant {
  /** Bearer token value. */
  token: string;
  /** Name of the env var the token is passed through. */
  tokenEnvVar: string;
  /** Absolute URL of one category server's streamable HTTP endpoint. */
  urlFor: (serverName: string) => string;
  /** Drop the grant (called when the session disposes). */
  revoke: () => void;
}

/** Path prefix the bridge is mounted under; one child path per category. */
export const MANAGER_MCP_PATH = "/api/mcp/manager";

/** The route pattern Fastify registers — the category is the last segment. */
export const MANAGER_MCP_ROUTE = `${MANAGER_MCP_PATH}/:category`;

/**
 * Is this request path the bridge's?
 *
 * Exported so the global auth gate can exempt it WITHOUT restating the path —
 * the exemption was an exact match on {@link MANAGER_MCP_PATH} and silently
 * stopped matching when the category segment was added, 401ing every Codex
 * session on any install with auth enabled.
 */
export function isManagerBridgePath(path: string): boolean {
  return path === MANAGER_MCP_PATH || path.startsWith(`${MANAGER_MCP_PATH}/`);
}

/**
 * The SECOND mount: the same category servers for an INTEGRATION, built from a
 * context with no self chat (see `integration-context.ts`).
 *
 * Deliberately NOT under {@link MANAGER_MCP_PATH} and deliberately NOT exempt
 * from the auth gate. The per-chat mount carries its own ephemeral grant and
 * must be exempt — that is what {@link isManagerBridgePath} is for. This one
 * is authenticated by the `dsp_` bearer the gate already understands, so the
 * gate stamps the identity and the handler reads it. Putting it under the
 * exempt prefix would have been one `startsWith` away from an unauthenticated
 * tool surface.
 */
export const INTEGRATION_MCP_PATH = "/api/mcp/integration";

/** The route pattern Fastify registers for the integration mount. */
export const INTEGRATION_MCP_ROUTE = `${INTEGRATION_MCP_PATH}/:category`;

/** Is this request path the integration mount's? (NOT an auth-gate exemption.) */
export function isIntegrationBridgePath(path: string): boolean {
  return path === INTEGRATION_MCP_PATH || path.startsWith(`${INTEGRATION_MCP_PATH}/`);
}

/** The path segment of a plugin's tool server: `dispatch-plugin-<id>` with `dispatch-` stripped. */
const PLUGIN_SEGMENT_PREFIX = PLUGIN_TOOL_SERVER_PREFIX.replace(/^dispatch-/, "");

/** Recognise a category from a URL segment, or undefined when it isn't one. */
export function managerCategoryFromPath(segment: string | undefined): ManagerCategory | undefined {
  return MANAGER_CATEGORIES.find((c) => c === segment);
}
/** Env var Codex reads the bearer token from. */
export const MANAGER_MCP_TOKEN_ENV = "DISPATCH_MANAGER_MCP_TOKEN";

export class ManagerMcpBridge {
  private readonly grants = new Map<string, Grant>();
  /** Loopback origin of this server, e.g. "http://127.0.0.1:4319". */
  private origin: string;
  /** Builds the chat-less context the integration mount serves from. */
  private integrationContext:
    | ((identity: IntegrationIdentity) => ManagerMcpContext | Promise<ManagerMcpContext>)
    | null = null;

  constructor(origin = "http://127.0.0.1:4319") {
    this.origin = origin;
  }

  /** Wire the external context factory (the container does this once). */
  setIntegrationContext(
    factory: (identity: IntegrationIdentity) => ManagerMcpContext | Promise<ManagerMcpContext>,
  ): void {
    this.integrationContext = factory;
  }

  /** Called once the HTTP server knows its real port. */
  setOrigin(origin: string): void {
    this.origin = origin;
  }

  /** Mint a token for one session. */
  mint(chatId: string, context: () => ManagerMcpContext): ManagerMcpGrant {
    const token = randomBytes(24).toString("base64url");
    this.grants.set(token, { chatId, context });
    // Captured, not read at call time: a `setOrigin` between mint and use would
    // otherwise hand out URLs for a port the grant was never issued against.
    const origin = this.origin;
    return {
      token,
      tokenEnvVar: MANAGER_MCP_TOKEN_ENV,
      urlFor: (serverName) => `${origin}${MANAGER_MCP_PATH}/${serverName.replace(/^dispatch-/, "")}`,
      revoke: () => this.grants.delete(token),
    };
  }

  /** Number of live grants (tests, diagnostics). */
  size(): number {
    return this.grants.size;
  }

  /** Resolve a bearer token, or undefined when it isn't ours. */
  resolve(header: string | undefined): Grant | undefined {
    if (!header) return undefined;
    // ONE `\s`, the rest left to `.trim()`. `\s+(.+)$` let both quantifiers
    // claim a run of spaces, so a header of "Bearer" plus a few thousand spaces
    // backtracked polynomially — on a path any local process can reach before
    // it holds a token (CodeQL js/polynomial-redos).
    const m = /^Bearer\s(.*)$/i.exec(header.trim());
    const token = m?.[1]?.trim();
    return token ? this.grants.get(token) : undefined;
  }

  /**
   * Serve one MCP request.
   *
   * Stateless: a fresh transport and a fresh server per request, with no MCP
   * session id. That costs a little setup per call but removes a whole class of
   * bug — a stale transport outliving the chat it belonged to — and manager
   * calls are rare compared to ordinary tool use. Long-running tools (`wait`,
   * `watch_pr`) simply hold their request open, which streamable HTTP is built
   * for.
   */
  async handle(
    req: IncomingMessage,
    res: ServerResponse,
    body: unknown,
    authorization: string | undefined,
    category: string | undefined,
  ): Promise<void> {
    const grant = this.resolve(authorization);
    if (!grant) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    // A plugin's tools: `urlFor` stripped `dispatch-` from `dispatch-plugin-<id>`.
    // Built from the grant's own context, so a grant only ever reaches the
    // plugin servers its session was bound to — and none at all from a
    // context with no `pluginTools`.
    if (category?.startsWith(PLUGIN_SEGMENT_PREFIX)) {
      const server = grant.context().pluginTools?.server(`dispatch-${category}`);
      if (!server) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "plugin-tools-unavailable", server: `dispatch-${category}` }));
        return;
      }
      await this.serve(req, res, body, server);
      return;
    }
    const resolved = managerCategoryFromPath(category);
    if (!resolved) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unknown-category" }));
      return;
    }

    const server = createManagerCategoryServer(grant.context(), resolved);
    // A category this session has no bound tool in is a 404, not an empty server:
    // an MCP server that lists nothing reads to Codex as a working integration
    // with no tools, which is indistinguishable from a broken one.
    if (!server) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "category-unavailable", category: managerServerName(resolved) }));
      return;
    }
    await this.serve(req, res, body, server);
  }

  /**
   * Serve one request on the INTEGRATION mount. The gate has already resolved
   * the bearer; what is checked here is the SCOPE — a category is offered only
   * when the token holds `tools:<category>` — and the identity's existence,
   * which a request on an auth-disabled install would lack. That last case is
   * a 401 on purpose: with auth off there are no tokens, and this mount is not
   * the per-chat one that loopback processes are allowed to reach.
   */
  async handleIntegration(
    req: IncomingMessage,
    res: ServerResponse,
    body: unknown,
    identity: IntegrationIdentity | undefined,
    category: string | undefined,
  ): Promise<void> {
    if (!identity) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "integration token required" }));
      return;
    }
    const resolved = managerCategoryFromPath(category);
    if (!resolved) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unknown-category" }));
      return;
    }
    const scope = toolScope(resolved);
    if (!identity.scopes.includes(scope)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `This token does not have the "${scope}" scope.`, scope }));
      return;
    }
    if (!this.integrationContext) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "integration mount not wired" }));
      return;
    }
    const server = createManagerCategoryServer(await this.integrationContext(identity), resolved);
    // Same contract as the per-chat mount: a category with nothing external in
    // it (or nothing bound — memory without a single project) is a 404.
    if (!server) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "category-unavailable", category: managerServerName(resolved) }));
      return;
    }
    await this.serve(req, res, body, server);
  }

  private async serve(
    req: IncomingMessage,
    res: ServerResponse,
    body: unknown,
    instance: McpServer,
  ): Promise<void> {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    // Closing the transport must also close the server, or the pair leaks for
    // the lifetime of the process.
    // Both `.catch`ed: closing an already-torn-down stream rejects, and from a
    // socket 'close' handler there is no caller to receive that — it surfaced as
    // an unhandled rejection and killed the process.
    res.on("close", () => {
      void transport.close().catch(closeLog.swallow("manager MCP transport close failed", undefined, { level: "debug" }));
      void instance.close().catch(closeLog.swallow("manager MCP server close failed", undefined, { level: "debug" }));
    });
    await instance.connect(transport);
    await transport.handleRequest(req, res, body);
  }
}
