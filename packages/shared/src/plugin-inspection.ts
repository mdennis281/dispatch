/**
 * The report `POST /api/plugins/inspect` returns: what a plugin at a git URL
 * IS and what it HOOKS INTO, read without executing any of it.
 *
 * Deterministic on purpose — manifest, README and a static scan of the
 * source, no model in the loop — so the same sha always produces the same
 * report, and the report never claims more than the files say. The scan half
 * (`hooks`) is a token scan, not an evaluation: a plugin that reaches `ctx`
 * through an alias the scanner does not follow, or builds a member name at
 * runtime, can hide from it. The card says so; `scan.note` carries the words.
 *
 * See docs/plugins.md → "Inspecting a plugin before installing it".
 */
import * as z from "zod";
import { PluginCapabilitySchema, PluginDependencyInfoSchema, PluginStatusSchema } from "./plugin-manifest.js";
import { parsePluginUse } from "./plugin-dependencies.js";

/**
 * One plain-language line per capability — what declaring it LETS the plugin
 * do, worded for the human deciding whether to install it. Shared so the
 * server's report and any other consent surface say the same sentence.
 */
export const PLUGIN_CAPABILITY_LINES: Record<z.infer<typeof PluginCapabilitySchema>, string> = {
  events: "Sees every event the server publishes — chat status, messages, attention items.",
  routes: "Serves its own HTTP endpoints under /api/plugins/<id>/.",
  "chats:read": "Lists, searches and reads your chats' transcripts.",
  "chats:write": "Sends messages and questions into your chats, and answers question cards.",
  memory: "Reads and writes projects' durable memory.",
  secrets: "Reads the secret values it lists under secrets: from the global store.",
  "secrets:write":
    "Creates, replaces and deletes the secrets it lists under secrets: in the global store — shared by every Dispatch instance on this machine.",
  kv: "Keeps its own key/value data in this instance's database.",
  mcp: "Adds MCP servers (tools) to your agents' sessions.",
  process: "Starts and stops long-running processes on this machine.",
  oauth: "Connects to outside services with OAuth and holds their tokens.",
  ui: "Runs code in your browser: controls, panels, settings pages, badges.",
  providers: "Adds an agent runtime your chats can run on, and runs that runtime's CLI on this machine.",
  terminals:
    "Runs your chats' managed terminals somewhere else (a container, another machine) and sees every command and its output there.",
  approvals:
    "Asks you to approve or deny an action it is about to take, on a card in your chats — the same card a tool-call permission uses.",
  runner:
    "Sees which local ports your projects' sub-apps, its fellow plugins and Dispatch itself hold or reserve, and which project and chat each belongs to.",
  tools:
    "Adds tools every chat's agent can call. They run this plugin's code inside Dispatch, and are told which chat called.",
  shared:
    "Keeps data and locks that every Dispatch instance on this machine shares, and that survive its updates.",
  ssh:
    "Signs in to other machines with the SSH keys you grant it in Settings → SSH keys. It can use them, never read them.",
};

/** `machines@1, events@2` as the card says it: "its `machines` API v1, its `events` API v2". */
function describeUses(uses: readonly string[]): string {
  return uses
    .map((u) => {
      const p = parsePluginUse(u);
      return p ? `its \`${p.name}\` API v${p.major}` : u;
    })
    .join(", ");
}

/**
 * The consent sentence for one dependency, worded for the owner deciding
 * whether to install the plugin that declares it. `name` is the provider's
 * display name when it is known (installed, or in the same collection).
 */
export function pluginDependencyLine(d: { id: string; uses: readonly string[]; optional?: boolean }, name?: string): string {
  const who = name && name !== d.id ? `${name} (${d.id})` : d.id;
  const optional = d.optional ? " Optional: it runs without it, with less." : "";
  return `Uses ${who} — ${describeUses(d.uses)}. ${name ?? d.id} acts on what this plugin hands it.${optional}`;
}

/** The consent sentence for a provider: what other plugins may call of it. Undefined when it exports nothing. */
export function pluginProvidesLine(provides: Readonly<Record<string, readonly number[]>> | undefined): string | undefined {
  const parts = Object.entries(provides ?? {}).map(([name, majors]) => `\`${name}\` ${majors.map((m) => `v${m}`).join(" and ")}`);
  return parts.length ? `Lets other plugins use: ${parts.join(", ")}.` : undefined;
}

/** One declared dependency in a report: where it would resolve if installed now, and the consent sentence. */
export const PluginInspectionDependencySchema = PluginDependencyInfoSchema.extend({
  /**
   * `installed` — something installed satisfies it (or is the one in a bad state, `state` says which);
   * `collection` — a member of the same collection at the same sha does, and is installed with it;
   * `missing` — nothing does.
   */
  from: z.enum(["installed", "collection", "missing"]),
  /** The manifest's `version` range for it, verbatim. */
  range: z.string().optional(),
  /** The version that satisfies it. */
  found: z.string().optional(),
  /** Its display name, when it is installed or in the collection. */
  name: z.string().optional(),
  line: z.string(),
  /** The collection member to install with it — `from: "collection"` only. */
  subdir: z.string().optional(),
});
export type PluginInspectionDependency = z.infer<typeof PluginInspectionDependencySchema>;

/** Where the inspected files came from, and exactly which commit. */
export const PluginInspectionSourceSchema = z.object({
  /** The URL as the owner pasted it. */
  url: z.string(),
  /** `github` — fetched as GitHub's tarball of the commit; `git` — any other https git host, fetched with git. */
  host: z.enum(["github", "git"]),
  /** `owner/repo` on GitHub; `host/path` elsewhere. */
  repo: z.string(),
  /** The clone URL install fetches from (normalised; never the pasted string). */
  cloneUrl: z.string(),
  /** The ref the URL named (`main`, `v1.2.0`), or the remote's default branch when it named none. */
  ref: z.string(),
  /** The full 40-hex commit sha that was inspected — what Install pins to. */
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  /** Directory inside the repository holding `plugin.yaml`; `""` for the root. */
  subdir: z.string(),
  /** A browsable link to that directory AT that sha, when the host has one. */
  browseUrl: z.string().optional(),
});
export type PluginInspectionSource = z.infer<typeof PluginInspectionSourceSchema>;

/** One thing the static scan found the code doing. */
export const PluginHookSchema = z.object({
  /**
   * event   — a bus / client event subscription
   * route   — an HTTP route the server half registers
   * slot    — a client slot (composerControl, settingsSection, panelTab, chatBadge, page, toast)
   * engine  — a dictation / TTS engine
   * chat    — per-chat state or actions from the browser (`chat.ext`, `chat.send`, `chat.setMode`)
   * api     — a host API call (`ctx.chats.send`, `ctx.kv.set`, …)
   * io      — reaches outside Dispatch: network, child processes, the filesystem, dynamic code
   */
  kind: z.enum(["event", "route", "slot", "engine", "chat", "api", "io"]),
  /** What it is, as it reads in source: `bus.on("chat-status")`, `GET /status`, `fetch(https://…)`. */
  label: z.string(),
  /** The capability this use requires, when one gates it. */
  capability: PluginCapabilitySchema.optional(),
  /** First place it was seen: path relative to the plugin dir, 1-based line. */
  file: z.string(),
  line: z.number().int(),
  /** How many times it appears across the scanned files. */
  count: z.number().int(),
});
export type PluginHook = z.infer<typeof PluginHookSchema>;

export const PluginInspectionMcpServerSchema = z.object({
  name: z.string(),
  transport: z.string(),
  /** stdio: the command and args AS DECLARED — `${…}` placeholders are left unexpanded. */
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  /** http / sse: the URL as declared. */
  url: z.string().optional(),
  /** Names of env vars / headers it sets (values are not shown). */
  env: z.array(z.string()).optional(),
});

export const PluginInspectionProcessSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  command: z.string(),
  args: z.array(z.string()).optional(),
  ports: z.array(z.number()).optional(),
  url: z.string().optional(),
  autostart: z.boolean(),
  singleton: z.boolean(),
});

export const PluginInspectionSchema = z.object({
  source: PluginInspectionSourceSchema,
  /** Bounded fetch bookkeeping, so the card can say what it did NOT read. */
  fetched: z.object({
    files: z.number().int(),
    bytes: z.number().int(),
    /** Entries the extractor refused to write: symlinks, hard links, devices, unsafe names. */
    skipped: z.array(z.string()),
  }),
  /** `plugin.yaml` parsed AND passed `PluginManifestSchema`. */
  valid: z.boolean(),
  /** The manifest's validation errors, `path: message`, exactly as the host's loader would report them. */
  errors: z.array(z.string()),
  /** May the install route take this sha? False when invalid or incompatible; `refusal` says why. */
  installable: z.boolean(),
  refusal: z.string().optional(),

  /** Identity — best-effort even from an invalid manifest, so the card can still say what it is looking at. */
  id: z.string().optional(),
  name: z.string().optional(),
  version: z.string().optional(),
  description: z.string().optional(),
  readme: z
    .object({
      file: z.string(),
      /** The first prose of the README (markdown), capped. */
      excerpt: z.string(),
    })
    .optional(),

  compatibility: z.object({
    /** The manifest's `dispatch` range, verbatim. */
    range: z.string().optional(),
    /** This host's `PLUGIN_API_VERSION`. */
    hostApi: z.number().int(),
    compatible: z.boolean(),
  }),

  /** What runs, and whether the entry file is actually in the tree (built output is often gitignored). */
  entries: z.object({
    server: z.object({ path: z.string(), present: z.boolean() }).optional(),
    client: z.object({ path: z.string(), present: z.boolean() }).optional(),
  }),

  capabilities: z.array(
    z.object({
      name: PluginCapabilitySchema,
      line: z.string(),
      /** Did the scan find a use? `null` when there was no code to scan for it. */
      used: z.boolean().nullable(),
      /** Granted from `optionalCapabilities` — the plugin runs without it on a host that lacks it. */
      optional: z.boolean().optional(),
    }),
  ),

  contributions: z.object({
    modes: z.array(z.string()),
    skills: z.array(z.string()),
    instructions: z.array(z.string()),
    personas: z.array(z.string()),
    mcpServers: z.array(PluginInspectionMcpServerSchema),
    processes: z.array(PluginInspectionProcessSchema),
  }),

  secrets: z.array(z.string()),
  oauth: z.array(
    z.object({
      name: z.string(),
      /** Host of the authorization URL — who the owner would be signing in to. */
      provider: z.string(),
      scopes: z.array(z.string()),
    }),
  ),
  /** The `settings` JSON Schema, parsed; the client renders its fields with the same reader the settings form uses. */
  settingsSchema: z.unknown().optional(),

  scan: z.object({
    /** Files the static scan read, relative to the plugin dir. */
    files: z.array(z.string()),
    /** Why the scan may be incomplete — always present; it is a token scan. */
    note: z.string(),
  }),
  hooks: z.array(PluginHookSchema),

  mismatches: z.object({
    /** Used in code (or by a contribution) but not declared — would be `undefined` at runtime, or ignored. */
    undeclared: z.array(z.object({ capability: PluginCapabilitySchema, because: z.array(z.string()) })),
    /** Declared but nothing found using it. */
    unused: z.array(PluginCapabilitySchema),
  }),
  /** Everything else worth reading before Install, most important first. */
  warnings: z.array(z.string()),

  /**
   * The plugins it uses (`dependencies:` in its manifest), judged against
   * what is installed NOW — and, for a collection member, its siblings at the
   * same sha. A required one nothing satisfies makes it not `installable`.
   */
  dependencies: z.array(PluginInspectionDependencySchema).optional(),
  /** What it exports to other plugins, `name@major`. */
  provides: z.array(z.string()).optional(),
  /** {@link pluginProvidesLine}. */
  providesLine: z.string().optional(),
  /**
   * Installed plugins that use it today and would not after this install
   * replaced it — a dropped major, a version outside their range. Install
   * and Update refuse while this is non-empty unless the owner confirms it.
   */
  breaks: z.array(z.object({ id: z.string(), detail: z.string() })).optional(),

  /** The same id already under `<configDir>/plugins/`, and how its version compares. */
  installed: z
    .object({
      version: z.string().optional(),
      status: PluginStatusSchema.optional(),
      needsRestart: z.boolean().optional(),
      /** The inspected version against the installed one. */
      comparison: z.enum(["same", "newer", "older", "unknown"]),
      /** It is a `dispatch plugin link` junction — Install would replace the link with a copy. */
      linked: z.boolean().optional(),
    })
    .optional(),
});
export type PluginInspection = z.infer<typeof PluginInspectionSchema>;

export const PluginInspectRequestSchema = z.object({ url: z.string().min(1).max(2048) });
export const PluginInstallRequestSchema = z.object({
  url: z.string().min(1).max(2048),
  /** The commit the owner was shown. Install fetches THIS, not whatever the ref points at now. */
  sha: z.string().regex(/^[0-9a-f]{40}$/, "sha must be a full 40-character commit hash"),
  /**
   * Repository-relative directory of the plugin to install, when `url` names
   * a COLLECTION (see plugin-collection.ts). Must sit inside the directory the
   * URL names; omitted, the URL's own directory is the plugin.
   */
  subdir: z.string().max(512).optional(),
  /** The owner typed the confirmation: this replace breaks the installed plugins the report's `breaks` names. */
  allowBreaking: z.boolean().optional(),
});

/** What `POST /api/plugins/install` answers. */
export const PluginInstallResultSchema = z.object({
  id: z.string(),
  outcome: z.enum(["copied", "replaced"]),
  sha: z.string(),
  /** It replaced a plugin that was running, whose old code runs until a restart. */
  needsRestart: z.boolean(),
});
export type PluginInstallResult = z.infer<typeof PluginInstallResultSchema>;
