/**
 * mcp-catalog — assemble the per-project MCP catalog the UI visualizes.
 *
 * The catalog reflects EXACTLY what a session gets in `SessionBroker.buildOptions`
 * (`{ ...projectMcpServers, ...dispatchCategoryServers }`):
 *
 *   - Dispatch's own in-process category servers, enumerated from
 *     {@link managerToolDescriptors} (the same tool definitions the SDK registers,
 *     grouped by the same registry — one source, no drift),
 *   - the BUNDLED servers Dispatch injects on the project's behalf (the browser
 *     pair) — 53 tools that every gated-in session has been getting while this
 *     view, the one place that claims to list them all, never named them, and
 *   - every external/passthrough server on the project's `mcpServers` config,
 *     probed over a short-timeout MCP connection that reads back its whole
 *     surface — handshake (`serverInfo`, `instructions`, capabilities), tools
 *     with their annotations, resources, resource templates and prompts.
 *
 * A server switched off by an app or project toggle is listed with its tools
 * empty and `status:"disabled"`, and is NOT probed — spawning a process to
 * enumerate tools nobody can call is pure cost. It stays visible because this
 * screen is also where you switch it back on.
 *
 * External probing is defensive: each server is connected in isolation with a
 * hard timeout, and ANY connect/list failure is captured as a `status:"error"`
 * entry — one bad server never fails the whole catalog. The transport is torn
 * down (child process killed / socket closed) whether the probe succeeds, errors,
 * or times out. The `probe` seam is injectable so tests can script outcomes
 * without spawning anything.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  resolveMcpEnablement,
  type McpCatalog,
  type McpEnablementLayers,
  type McpServerCatalogEntry,
  type McpServerConfig,
  type McpServerKind,
  type McpServerIntrospection,
  type McpServerTransport,
  type McpToolAnnotations,
  type McpToolInfo,
  type McpToolParam,
  type Project,
} from "@dispatch/shared";
import { managerToolDescriptors, type ManagerToolBindings } from "./manager-mcp.js";
import { MANAGER_CATEGORIES, isReservedServerName, managerServerName } from "@dispatch/shared";

/** Default per-server probe budget — bounds a hanging/slow external server. */
export const DEFAULT_PROBE_TIMEOUT_MS = 4_000;

/**
 * Per-listing cap for resources / templates / prompts. One page is requested and
 * cut here: a filesystem or database server can expose thousands of resources,
 * and a catalog response the size of a disk listing would freeze the overlay
 * that renders it. `introspection.truncated` says when it bit.
 */
export const INTROSPECTION_LIST_CAP = 200;

/**
 * Budget for EACH optional listing (resources, templates, prompts), separate
 * from — and on top of — the connect + `tools/list` budget. Sharing one budget
 * meant a server that advertised `resources` but never answered
 * `resources/list` timed the WHOLE probe out, turning a server whose tools work
 * red; and every extra round trip ate time a cold `npx` start used to have.
 */
export const OPTIONAL_LISTING_TIMEOUT_MS = 2_000;

/* --------------------------------------------------------- schema flatten */

/** Best-effort human-readable type for a JSON-Schema property. */
function jsonSchemaTypeLabel(prop: Record<string, unknown>): string {
  const t = prop.type;
  if (typeof t === "string") {
    if (t === "array") {
      const items = prop.items as Record<string, unknown> | undefined;
      const it = items && typeof items.type === "string" ? items.type : undefined;
      return it ? `array<${it}>` : "array";
    }
    return t;
  }
  if (Array.isArray(t)) {
    const types = t.filter((x): x is string => typeof x === "string");
    return types.length ? types.join(" | ") : "unknown";
  }
  if (Array.isArray(prop.enum)) return "enum";
  const variants = (prop.anyOf ?? prop.oneOf) as unknown;
  if (Array.isArray(variants)) {
    const types = variants.map((v) => {
      const vt = (v as Record<string, unknown> | null)?.type;
      return typeof vt === "string" ? vt : "?";
    });
    const uniq = [...new Set(types)];
    return uniq.join(" | ");
  }
  if (prop.const !== undefined) return "const";
  return "unknown";
}

/**
 * Flatten a tool's input JSON Schema `properties` into a `params[]` table
 * (name · type · required · description). Non-object / schema-less inputs → [].
 */
export function paramsFromJsonSchema(
  schema: Record<string, unknown> | undefined,
): McpToolParam[] {
  if (!schema || typeof schema !== "object") return [];
  const props = schema.properties as Record<string, Record<string, unknown>> | undefined;
  if (!props || typeof props !== "object") return [];
  const required = new Set(
    Array.isArray(schema.required)
      ? (schema.required as unknown[]).filter((x): x is string => typeof x === "string")
      : [],
  );
  return Object.entries(props).map(([name, prop]) => ({
    name,
    type: jsonSchemaTypeLabel(prop ?? {}),
    required: required.has(name),
    description: typeof prop?.description === "string" ? prop.description : undefined,
  }));
}

/* ------------------------------------------------------------- probing */

/** One tool as reported by an external server's `tools/list`. */
export interface RawMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  title?: string;
  annotations?: McpToolAnnotations;
  outputSchema?: Record<string, unknown>;
}

/** Outcome of probing one external server. Never rejects for a connect failure. */
export interface McpProbeResult {
  status: "ok" | "error";
  error?: string;
  tools: RawMcpTool[];
  /** Everything beyond `tools/list` — handshake, resources, prompts. */
  introspection?: McpServerIntrospection;
}

/**
 * The injectable external-server probe seam. `cwd` is the directory a stdio
 * server is spawned in (the project repo, unless the server overrides it).
 */
export type McpProbe = (
  name: string,
  config: McpServerConfig,
  timeoutMs: number,
  cwd?: string,
) => Promise<McpProbeResult>;

/** Reject if `fn` hasn't settled within `ms`. */
function withTimeout<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error(`timed out after ${ms}ms`));
    }, ms);
    fn().then(
      (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/**
 * The real MCP probe: connect the configured transport, `tools/list`, tear down.
 * Prefers stdio (a `command`), else an HTTP/SSE `url`. Any failure resolves as
 * `{ status: "error", ... }` — it never throws.
 */
export const probeExternalMcpServer: McpProbe = async (_name, config, timeoutMs, cwd) => {
  let transport: Transport | undefined;
  let client: Client | undefined;
  try {
    if (config.command) {
      transport = new StdioClientTransport({
        command: config.command,
        args: config.args,
        env: config.env,
        // Spawn in the project repo (or the server's own override) — a config's
        // relative command/args are written relative to the repo, and without
        // this the child would inherit the MANAGER's cwd and die on startup.
        cwd: config.cwd ?? cwd,
        // Never let a child's stderr bleed into the manager's own logs.
        stderr: "ignore",
      });
    } else if (config.url) {
      const url = new URL(config.url);
      // The configured headers (already secret-expanded by the route) MUST ride
      // along: the probe used to drop them, so every server behind a bearer
      // token showed up red with a 401 here while working fine in sessions.
      const opts = config.headers ? { requestInit: { headers: config.headers } } : undefined;
      transport =
        config.type === "sse"
          ? new SSEClientTransport(url, opts)
          : new StreamableHTTPClientTransport(url, opts);
    } else {
      return { status: "error", error: "server has neither a command nor a url", tools: [] };
    }

    client = new Client(
      { name: "Dispatch-mcp-catalog", version: "0.1.0" },
      { capabilities: {} },
    );
    const c = client;
    const t = transport;
    // connect + tools/list share the caller's budget exactly as before this
    // probe learned to read anything else; the optional listings run on their
    // own clock afterwards (see OPTIONAL_LISTING_TIMEOUT_MS).
    const deadline = Date.now() + timeoutMs;
    await withTimeout(timeoutMs, () => c.connect(t));
    const { tools, introspection } = await introspectConnectedClient(c, {
      toolsTimeoutMs: Math.max(1, deadline - Date.now()),
    });
    return { status: "ok", tools, introspection };
  } catch (err) {
    return {
      status: "error",
      error: err instanceof Error ? err.message : String(err),
      tools: [],
    };
  } finally {
    // Kill the child / close the socket regardless of outcome (incl. timeout).
    try {
      await client?.close();
    } catch {
      /* ignore */
    }
    try {
      await transport?.close();
    } catch {
      /* ignore */
    }
  }
};

/** Plain string or nothing — servers are not trusted to send well-typed metadata. */
function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length ? v : undefined;
}

function annotationsOf(raw: unknown): McpToolAnnotations | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const a = raw as Record<string, unknown>;
  const out: McpToolAnnotations = {};
  if (str(a.title)) out.title = str(a.title);
  for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
    if (typeof a[k] === "boolean") out[k] = a[k] as boolean;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Everything an already-connected client can learn about its server: the
 * handshake (`serverInfo`, `instructions`, declared capabilities) plus tools,
 * resources, resource templates and prompts.
 *
 * Only `tools/list` may fail the probe. The other listings are asked for only
 * when the server ADVERTISED the capability (asking otherwise is a protocol
 * error some servers answer by dropping the connection), and a failure there
 * becomes a warning — a server whose tools work is a working server, even if
 * its `resources/list` is broken.
 *
 * Each optional listing runs under its own deadline, so one that HANGS is a
 * warning too — `try/catch` alone only covers one that rejects.
 *
 * Exported so tests can drive it against an in-memory server pair.
 */
export async function introspectConnectedClient(
  c: Client,
  opts: { toolsTimeoutMs?: number; listingTimeoutMs?: number } = {},
): Promise<{ tools: RawMcpTool[]; introspection: McpServerIntrospection }> {
  const listingTimeoutMs = opts.listingTimeoutMs ?? OPTIONAL_LISTING_TIMEOUT_MS;
  const caps = (c.getServerCapabilities() ?? {}) as Record<string, unknown>;
  const info = c.getServerVersion();
  const warnings: string[] = [];
  let truncated = false;
  const cap = <T>(items: T[], next?: unknown): T[] => {
    if (items.length > INTROSPECTION_LIST_CAP || next) truncated = true;
    return items.slice(0, INTROSPECTION_LIST_CAP);
  };
  const optional = async <T>(label: string, fn: () => Promise<T[]>): Promise<T[]> => {
    try {
      return await withTimeout(listingTimeoutMs, fn);
    } catch (err) {
      warnings.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  };

  // Servers that never declared `tools` still get asked: plenty of hand-rolled
  // servers answer `tools/list` without advertising it, and the agent's SDK
  // asks regardless — the catalog should see what the session will see.
  const toolsRes = opts.toolsTimeoutMs
    ? await withTimeout(opts.toolsTimeoutMs, () => c.listTools())
    : await c.listTools();
  const tools: RawMcpTool[] = toolsRes.tools.map((tool) => {
    const annotations = annotationsOf(tool.annotations);
    const title = str((tool as { title?: unknown }).title) ?? annotations?.title;
    return {
      name: String(tool.name),
      description: typeof tool.description === "string" ? tool.description : "",
      inputSchema: (tool.inputSchema ?? {}) as Record<string, unknown>,
      ...(title ? { title } : {}),
      ...(annotations ? { annotations } : {}),
      ...(tool.outputSchema ? { outputSchema: tool.outputSchema as Record<string, unknown> } : {}),
    };
  });

  const [resources, resourceTemplates, prompts] = await Promise.all([
    caps.resources
      ? optional("resources/list", async () => {
          const r = await c.listResources();
          return cap(r.resources, r.nextCursor).map((x) => ({
            uri: String(x.uri),
            name: String(x.name),
            ...(str(x.title) ? { title: str(x.title) } : {}),
            ...(str(x.description) ? { description: str(x.description) } : {}),
            ...(str(x.mimeType) ? { mimeType: str(x.mimeType) } : {}),
          }));
        })
      : [],
    caps.resources
      ? optional("resources/templates/list", async () => {
          const r = await c.listResourceTemplates();
          return cap(r.resourceTemplates, r.nextCursor).map((x) => ({
            uriTemplate: String(x.uriTemplate),
            name: String(x.name),
            ...(str(x.title) ? { title: str(x.title) } : {}),
            ...(str(x.description) ? { description: str(x.description) } : {}),
            ...(str(x.mimeType) ? { mimeType: str(x.mimeType) } : {}),
          }));
        })
      : [],
    caps.prompts
      ? optional("prompts/list", async () => {
          const r = await c.listPrompts();
          return cap(r.prompts, r.nextCursor).map((x) => ({
            name: String(x.name),
            ...(str(x.title) ? { title: str(x.title) } : {}),
            ...(str(x.description) ? { description: str(x.description) } : {}),
            arguments: (x.arguments ?? []).map((a) => ({
              name: String(a.name),
              ...(str(a.description) ? { description: str(a.description) } : {}),
              required: a.required === true,
            })),
          }));
        })
      : [],
  ]);

  const instructions = str(c.getInstructions());
  const introspection: McpServerIntrospection = {
    ...(info
      ? {
          serverInfo: {
            name: String(info.name),
            version: String(info.version),
            ...(str((info as { title?: unknown }).title) ? { title: str((info as { title?: unknown }).title) } : {}),
          },
        }
      : {}),
    ...(instructions ? { instructions } : {}),
    capabilities: Object.keys(caps).sort(),
    resources,
    resourceTemplates,
    prompts,
    ...(warnings.length ? { warnings } : {}),
    ...(truncated ? { truncated } : {}),
  };
  return { tools, introspection };
}

/* ------------------------------------------------------------- assembly */

/** Sanitized transport descriptor (never leaks env/headers). */
function describeTransport(config: McpServerConfig): McpServerTransport {
  if (config.command) {
    return { type: "stdio", command: config.command, args: config.args };
  }
  if (config.url) {
    return { type: config.type === "sse" ? "sse" : "http", url: config.url };
  }
  return { type: config.type === "sse" ? "sse" : "http" };
}

/** One spawnable server to describe: an external declaration, a bundled one, or a plugin's. */
interface SpawnableEntryInput {
  name: string;
  kind: Extract<McpServerKind, "bundled" | "external" | "plugin">;
  config: McpServerConfig;
  /** Enablement with neither layer pinning it (see {@link BundledCatalogServer}). */
  byDefault: boolean;
  defaultReason?: string;
  unavailable?: string;
}

async function buildSpawnableEntry(
  input: SpawnableEntryInput,
  layers: McpEnablementLayers | undefined,
  probe: McpProbe,
  timeoutMs: number,
  cwd: string | undefined,
): Promise<McpServerCatalogEntry> {
  const { name, kind, config } = input;
  const transport = describeTransport(config);
  const enablement = resolveMcpEnablement(name, layers, input.byDefault);
  const base = {
    name,
    kind,
    transport,
    enablement,
    ...(input.defaultReason ? { defaultReason: input.defaultReason } : {}),
  };

  // A server nobody will run is not worth spawning to interrogate. It is still
  // LISTED — with its toggle — because the catalog is where you go to turn it
  // back on, and an entry that vanished when switched off would strand it.
  if (!enablement.effective) return { ...base, status: "disabled", tools: [] };

  // Nothing on disk to spawn — say so rather than probing a command that isn't there.
  if (input.unavailable) {
    return { ...base, status: "error", error: input.unavailable, tools: [] };
  }

  // No transport to connect on → unconfigured (don't spawn/probe).
  if (!config.command && !config.url) {
    return { ...base, status: "unconfigured", tools: [] };
  }
  const result: McpProbeResult = await probe(name, config, timeoutMs, cwd).catch((err) => ({
    status: "error" as const,
    error: err instanceof Error ? err.message : String(err),
    tools: [],
  }));
  if (result.status === "error") {
    return { ...base, status: "error", error: result.error, tools: [] };
  }
  return {
    ...base,
    status: "ok",
    tools: result.tools.map(
      (t): McpToolInfo => ({
        qualifiedName: `mcp__${name}__${t.name}`,
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        params: paramsFromJsonSchema(t.inputSchema),
        available: true,
        ...(t.title ? { title: t.title } : {}),
        ...(t.annotations ? { annotations: t.annotations } : {}),
        ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
      }),
    ),
    ...(result.introspection ? { introspection: result.introspection } : {}),
  };
}

/** Options for {@link buildProjectMcpCatalog}. */
export interface BuildCatalogOptions {
  /** Which backing services the session has (gates manager tool availability). */
  bindings?: ManagerToolBindings;
  /** Override the external probe (tests inject a scripted one). */
  probe?: McpProbe;
  /** Per-server probe timeout. */
  timeoutMs?: number;
  /**
   * The effective external servers to enumerate, OVERRIDING `project.mcpServers`.
   * The route passes the session's real merged set — the `.data` record layered
   * with the `.dispatch/` config-sourced servers (config wins per-name) —
   * so the catalog reflects EXACTLY what a session gets in `buildOptions`.
   */
  mcpServers?: Record<string, McpServerConfig>;
  /**
   * Directory stdio servers are spawned in. Defaults to `project.repoPath` —
   * the same cwd a real session runs in — so a server configured with relative
   * paths probes exactly as it will launch.
   */
  cwd?: string;
  /**
   * The bundled servers Dispatch injects on this project's behalf — ALL of
   * them, including any a toggle has switched off, because the catalog has to
   * be able to offer them back.
   */
  bundled?: readonly BundledCatalogServer[];
  /** App + project `mcpEnabled` pins (see `mcp-enablement.ts`). */
  enablement?: McpEnablementLayers;
  /**
   * Every plugin-contributed server, enabled plugin or not — same reason as
   * `bundled`: a switched-off row is the only place to switch it back on.
   * `config.cwd` is already the plugin dir, which is what the probe spawns in.
   */
  plugins?: readonly PluginCatalogServer[];
}

/** One plugin-contributed server, with the plugin's toggle as its default. */
export interface PluginCatalogServer {
  name: string;
  pluginId: string;
  config: McpServerConfig;
  /** The plugin's own enabled state — see `PluginMcpDeclaration.byDefault`. */
  byDefault: boolean;
  defaultReason?: string;
}

/** One bundled server, with what its own config block says before any toggle. */
export interface BundledCatalogServer {
  name: string;
  config: McpServerConfig;
  /** Enablement with neither layer pinning it — e.g. the `browser:` auto-gate. */
  byDefault: boolean;
  /** One line on why `byDefault` is what it is, shown beside the toggle. */
  defaultReason?: string;
  /**
   * Set when the server is selected but its npm package couldn't be resolved off
   * disk. Reported as an error entry WITHOUT probing — there is nothing to
   * spawn — because "its tools are silently missing" was previously visible only
   * as a line in the server log nobody reads.
   */
  unavailable?: string;
}

/**
 * Build a project's full MCP catalog: Dispatch's own category servers plus every
 * configured external server (probed in parallel, each isolated behind a timeout).
 *
 * The category servers are listed FIRST and in registry order, so the view reads
 * the same way every time rather than in whatever order a Map happened to yield.
 */
export async function buildProjectMcpCatalog(
  project: Project,
  opts: BuildCatalogOptions = {},
): Promise<McpCatalog> {
  const probe = opts.probe ?? probeExternalMcpServer;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  // One entry per category server. Grouped from the SAME descriptor list the SDK
  // registration partitions, so a tool cannot appear in the catalog under one
  // category and be served under another.
  const descriptors = managerToolDescriptors(opts.bindings ?? {});
  const managerEntries: McpServerCatalogEntry[] = MANAGER_CATEGORIES.flatMap((category) => {
    const tools = descriptors.filter((d) => d.category === category);
    // A category with no tools is a registry bug, not a state to render — but
    // listing an empty server would look like a broken one, so skip it.
    if (!tools.length) return [];
    const name = managerServerName(category);
    return [
      {
        name,
        kind: "custom",
        transport: { type: "sdk" },
        status: "ok",
        // Resolved rather than hard-coded so the UI reads its always-on-ness off
        // the same rule the broker does, instead of a second copy of the exception.
        enablement: resolveMcpEnablement(name, opts.enablement, true),
        tools: tools.map(
          (d): McpToolInfo => ({
            qualifiedName: d.qualifiedName,
            name: d.name,
            description: d.description,
            inputSchema: d.inputSchema,
            params: paramsFromJsonSchema(d.inputSchema),
            available: d.available,
          }),
        ),
      } satisfies McpServerCatalogEntry,
    ];
  });

  // A `dispatch-*` entry can only reach here from the store's synced copy of an
  // older manifest — `project-config.ts` drops it at load and reports it as a
  // config error, which is where a human is told about it. Filtered rather than
  // listed: emitting a row would give `catalog.servers` two entries with the
  // same `name`, and the view keys selection on name (`servers.find(s => s.name
  // === selected)`), so the row added to explain the problem would render the
  // OTHER server's detail pane and never show its own message.
  const external = Object.fromEntries(
    Object.entries(
      (opts.mcpServers ?? project.mcpServers ?? {}) as Record<string, McpServerConfig>,
    ).filter(([name]) => !isReservedServerName(name)),
  );
  const cwd = opts.cwd ?? project.repoPath;
  // A project may declare a server of the same name as a bundled or plugin
  // one, in which case its declaration wins outright in the broker's merge —
  // so listing both would show an entry no session ever gets. Drop it here for
  // the same reason and by the same rule; a plugin server likewise shadows a
  // bundled one, and the first plugin (by id) to claim a name keeps it.
  const pluginRows: PluginCatalogServer[] = [];
  for (const p of opts.plugins ?? []) {
    if (p.name in external || isReservedServerName(p.name)) continue;
    if (pluginRows.some((r) => r.name === p.name)) continue;
    pluginRows.push(p);
  }
  const pluginNames = new Set(pluginRows.map((p) => p.name));
  const bundled = (opts.bundled ?? []).filter((b) => !(b.name in external) && !pluginNames.has(b.name));
  const inputs: SpawnableEntryInput[] = [
    ...bundled.map(
      (b): SpawnableEntryInput => ({
        name: b.name,
        kind: "bundled",
        config: b.config,
        byDefault: b.byDefault,
        ...(b.defaultReason ? { defaultReason: b.defaultReason } : {}),
        ...(b.unavailable ? { unavailable: b.unavailable } : {}),
      }),
    ),
    ...pluginRows.map(
      (p): SpawnableEntryInput => ({
        name: p.name,
        kind: "plugin",
        config: p.config,
        byDefault: p.byDefault,
        ...(p.defaultReason ? { defaultReason: p.defaultReason } : {}),
      }),
    ),
    ...Object.entries(external).map(
      ([name, config]): SpawnableEntryInput => ({
        name,
        kind: "external",
        config,
        // Declared servers default ON: somebody wrote them down on purpose.
        byDefault: true,
      }),
    ),
  ];
  const entries = await Promise.all(
    inputs.map((input) => buildSpawnableEntry(input, opts.enablement, probe, timeoutMs, cwd)),
  );

  return { servers: [...managerEntries, ...entries] };
}
