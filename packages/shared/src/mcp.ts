/**
 * MCP catalog view DTOs — the read-only shape returned by
 * `GET /api/projects/:projectId/mcp` and consumed by the client's MCP catalog
 * overlay. These are transient VIEW types (never persisted), so unlike the
 * entities in `domain.ts` they are plain interfaces rather than zod schemas —
 * the server assembles them by introspecting the in-process "manager" MCP and
 * probing each external server's `tools/list`.
 */
import type { McpEnablement } from "./mcp-enablement.js";

/** One flattened input parameter of a tool (derived from its JSON Schema). */
export interface McpToolParam {
  name: string;
  /** Human-readable JSON-Schema type (e.g. "string", "number", "array<string>"). */
  type: string;
  required: boolean;
  description?: string;
}

/** One MCP tool/endpoint exposed by a server. */
export interface McpToolInfo {
  /** Fully-qualified name the agent sees, e.g. "mcp__dispatch-session__wait". */
  qualifiedName: string;
  /** Bare tool name within its server, e.g. "wait". */
  name: string;
  description: string;
  /** The tool's input JSON Schema (draft 2020-12). */
  inputSchema: Record<string, unknown>;
  /** Flattened top-level parameters (from the JSON Schema `properties`). */
  params: McpToolParam[];
  /** Whether the session would actually OFFER this tool (broker gating). */
  available: boolean;
  /** Display title the server gave the tool, when it differs from `name`. */
  title?: string;
  /**
   * The server's behaviour hints (`readOnlyHint`, `destructiveHint`,
   * `idempotentHint`, `openWorldHint`). Hints, not guarantees — but they are the
   * only machine-readable answer to "can this tool break something?".
   */
  annotations?: McpToolAnnotations;
  /** JSON Schema of the tool's structured result, when the server declares one. */
  outputSchema?: Record<string, unknown>;
}

/** Behaviour hints a server attaches to a tool (MCP `ToolAnnotations`). */
export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** One concrete resource a server exposes (`resources/list`). */
export interface McpResourceInfo {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

/** One parameterized resource family (`resources/templates/list`). */
export interface McpResourceTemplateInfo {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

/** One argument a prompt takes. */
export interface McpPromptArgument {
  name: string;
  description?: string;
  required: boolean;
}

/** One prompt template a server exposes (`prompts/list`). */
export interface McpPromptInfo {
  name: string;
  title?: string;
  description?: string;
  arguments: McpPromptArgument[];
}

/**
 * Everything a server says about itself during the MCP handshake and the
 * non-tool listings — the half of a server's surface the catalog used to throw
 * away after `tools/list`. Tools are only one of the three things an MCP server
 * can offer; a server whose value is its RESOURCES or PROMPTS read here as
 * "exposes no tools", indistinguishable from a broken one.
 */
export interface McpServerIntrospection {
  /** `serverInfo` from `initialize` — what the server calls itself, and its version. */
  serverInfo?: { name: string; version: string; title?: string };
  /**
   * The server's `instructions` — free text it asks the CLIENT to put in the
   * model's context. Sessions get this verbatim, so it is part of what adding the
   * server costs and part of how it steers the agent.
   */
  instructions?: string;
  /** Capability families the server declared (`tools`, `resources`, `prompts`, `logging`, …). */
  capabilities: string[];
  resources: McpResourceInfo[];
  resourceTemplates: McpResourceTemplateInfo[];
  prompts: McpPromptInfo[];
  /**
   * Per-listing failures that did NOT fail the probe (a server that advertises
   * `resources` but errors on `resources/list`). Tools are the load-bearing
   * listing; a broken optional one is reported, not fatal.
   */
  warnings?: string[];
  /** Set when a listing was cut at the cap rather than exhausted. */
  truncated?: boolean;
}

/**
 * Where a server came from.
 *
 *   custom   — in-process, built into this app (`manager`).
 *   bundled  — ships inside Dispatch and is injected on the project's behalf
 *              (the browser pair), so it has no entry in `mcpServers` to point
 *              at. It was invisible here until it had a kind of its own, which
 *              made "why can the agent call playwright?" unanswerable from the
 *              one screen that exists to answer it.
 *   external — declared by the project under `mcpServers`.
 *   plugin   — contributed by an installed plugin's `contributes.mcpServers`.
 *              Its own kind rather than `external` because the thing to fix
 *              when it misbehaves is in `<configDir>/plugins/<id>/`, not in
 *              this project's manifest, and the toggle beside it defaults to
 *              the PLUGIN's enabled state rather than to "declared, so on".
 */
export type McpServerKind = "custom" | "bundled" | "external" | "plugin";

/**
 * Probe outcome for one server. `unconfigured` = no transport to connect on;
 * `disabled` = switched off by an app or project toggle, so it was never probed
 * (a server nobody will run should not be spawned just to list its tools).
 */
export type McpServerStatus = "ok" | "error" | "unconfigured" | "disabled";

/** Sanitized transport descriptor (never carries env/headers/secrets). */
export interface McpServerTransport {
  type: "sdk" | "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  url?: string;
}

/** One server in the project's catalog (the custom manager + any external). */
export interface McpServerCatalogEntry {
  /** The server key (e.g. "manager" or a project-config server name). */
  name: string;
  kind: McpServerKind;
  transport?: McpServerTransport;
  status: McpServerStatus;
  /** Populated only when `status === "error"`. */
  error?: string;
  tools: McpToolInfo[];
  /**
   * Handshake metadata + resources + prompts, for servers that were actually
   * probed (`external`/`bundled`/`plugin` with `status === "ok"`). Absent for
   * Dispatch's in-process servers, which are described from their descriptors.
   */
  introspection?: McpServerIntrospection;
  /**
   * Whether this server runs, and which layer decided — every layer's value
   * kept, so the UI can show the effective state AND which switch to flip.
   * A disabled entry is still listed: you cannot turn back on what you can't see.
   */
  enablement: McpEnablement;
  /** One line on where `byDefault` came from, when it isn't simply "declared". */
  defaultReason?: string;
}

/** The full per-project MCP catalog. */
export interface McpCatalog {
  servers: McpServerCatalogEntry[];
}
