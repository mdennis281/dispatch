/**
 * The plugin manifest — `plugin.yaml` at the root of `<configDir>/plugins/<id>/`.
 *
 * One schema, three consumers: the server's loader decides what to activate
 * from it, `dispatch plugin add` validates a candidate BEFORE copying it into place,
 * and the Settings pane renders the row from the server's parse of it. Keeping
 * the shape here (and not in the server) is what stops the CLI accepting a
 * manifest the loader would then list as `invalid` — the failure that
 * `project.yaml` had before its schema moved into this package.
 *
 * See docs/plugins.md → "Anatomy of a plugin".
 */
import * as z from "zod";
import { ManifestMcpServerSchema } from "./project-config.js";
import {
  MAX_PLUGIN_DEPENDENCIES,
  MAX_PLUGIN_EXPORTS,
  PLUGIN_DEPENDENCY_STATES,
  PLUGIN_EXPORT_NAME_PATTERN,
  PLUGIN_USE_PATTERN,
  isValidSemverRange,
  type PluginDependencyState,
} from "./plugin-dependencies.js";

/**
 * The host's plugin-API MAJOR. A manifest's `dispatch` range is matched against
 * this number alone: the API is additive within a major, so a plugin built
 * against `>=1` keeps working until something in {@link PluginContext} is
 * removed or changes meaning — and that is the only event that bumps this.
 */
export const PLUGIN_API_VERSION = 1;

/** The manifest filename inside a plugin directory. */
export const PLUGIN_MANIFEST_FILE = "plugin.yaml";

/** The directory under the config root that holds every plugin. */
export const PLUGINS_DIR_NAME = "plugins";

/**
 * Reserved id prefix. Dispatch's own MCP servers are `dispatch-*`, and a plugin
 * whose id collides with that namespace would be indistinguishable from the
 * host in a tool name, a settings key or a route prefix. Same rule, same
 * reason, as the MCP server-name chokepoint.
 */
export const RESERVED_PLUGIN_ID_PREFIX = "dispatch-";

/**
 * `[a-z0-9][a-z0-9-]{0,39}` — a path segment, a settings key, a route prefix and
 * a `plugin-event` discriminator all at once, so it is the strictest of the four.
 */
export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const PluginIdSchema = z
  .string()
  .regex(PLUGIN_ID_PATTERN, "id must be 1–40 chars of [a-z0-9-], starting with a letter or digit")
  .refine((id) => !id.startsWith(RESERVED_PLUGIN_ID_PREFIX), {
    message: `ids starting with "${RESERVED_PLUGIN_ID_PREFIX}" are reserved for Dispatch`,
  });

/**
 * What a plugin declares it will touch. Each one gates a member of the server
 * context (see the table in docs/plugins.md → "Capabilities"); a capability not
 * declared is simply absent from the object `activate` receives. The list is
 * for the consent card and the Settings row — a declaration, not a sandbox.
 */
export const PLUGIN_CAPABILITIES = [
  "events",
  "routes",
  "chats:read",
  "chats:write",
  "memory",
  "secrets",
  "secrets:write",
  "kv",
  "mcp",
  "process",
  "oauth",
  "ui",
  "providers",
  "terminals",
  "approvals",
  "runner",
  "shared",
  "tools",
  "ssh",
] as const;
export const PluginCapabilitySchema = z.enum(PLUGIN_CAPABILITIES);
export type PluginCapability = z.infer<typeof PluginCapabilitySchema>;

/**
 * A relative path inside the plugin directory. Absolute paths and `..` are
 * refused here rather than at load time so the CLI's validation and the
 * server's agree: a manifest pointing outside its own directory is invalid,
 * not merely unloadable.
 */
const RelativePathSchema = z
  .string()
  .min(1)
  .refine((p) => !/^([a-zA-Z]:)?[\\/]/.test(p), { message: "must be relative to the plugin directory" })
  .refine((p) => !p.split(/[\\/]/).includes(".."), { message: "must not leave the plugin directory" });

/**
 * A `secrets:` entry that ends in `*` is a PREFIX: `REMOTE_HOST_KEY_*` covers
 * every global secret whose name starts with `REMOTE_HOST_KEY_`. It exists for
 * a plugin that mints one secret per thing it manages (a key per paired
 * machine) and so cannot list the names up front. The part before the `*` is a
 * secret-name prefix — at least one character, so a bare `*` (every secret in
 * the store) is not expressible. The consent card and the inspector show the
 * pattern verbatim.
 */
export const PLUGIN_SECRET_PREFIX_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}\*$/;

/**
 * Does a manifest's `secrets:` list cover `name`? An exact entry matches
 * itself; a `PREFIX*` entry matches every name starting with `PREFIX`. The ONE
 * test every reader of that list goes through — `ctx.secrets`, a plugin MCP
 * server's `${secret:NAME}`, an OAuth client's `${secret:NAME}`, the
 * inspector and uninstall — so a prefix grants the same thing everywhere.
 */
export function pluginSecretAllowed(declared: readonly string[] | undefined, name: string): boolean {
  for (const entry of declared ?? []) {
    if (entry.endsWith("*") ? name.startsWith(entry.slice(0, -1)) : entry === name) return true;
  }
  return false;
}

/** `[a-z0-9][a-z0-9-]{0,31}` — an `oauth.clients` key is a URL path segment of the callback and a column value, so it is kept this strict. */
export const PLUGIN_OAUTH_CLIENT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * `oauth.clients.<name>` — parsed here so an invalid entry is an invalid
 * manifest. `clientId` / `clientSecret` may be literals or `${secret:NAME}`
 * references; a reference resolves ONLY when `NAME` is also listed under
 * `secrets:`, the same rule `ctx.secrets.get` follows, so a manifest cannot
 * reach a secret it never declared by routing it through the OAuth block.
 */
export const PluginOAuthClientSchema = z.object({
  authorizationUrl: z.string().url(),
  tokenUrl: z.string().url(),
  scopes: z.array(z.string()).optional(),
  clientId: z.string().min(1),
  clientSecret: z.string().optional(),
  /**
   * Extra query parameters on the authorization URL — `access_type=offline`,
   * `prompt=consent`, an `audience`. Values are sent verbatim; the standard
   * parameters (`client_id`, `redirect_uri`, `state`, PKCE…) are the host's
   * and cannot be overridden from here.
   */
  extraParams: z.record(z.string(), z.string()).optional(),
});
export type PluginOAuthClient = z.infer<typeof PluginOAuthClientSchema>;

/**
 * One `dependencies:` entry — what this plugin uses of another, keyed by that
 * plugin's id. See docs/plugins.md → "Dependencies".
 */
export const PluginDependencySpecSchema = z.object({
  /** The provider's exports this plugin calls, `<name>@<major>`. What the consent card names. */
  uses: z
    .array(z.string().regex(PLUGIN_USE_PATTERN, "a uses: entry is <export>@<major>, e.g. machines@1"))
    .min(1, "uses: must name at least one export (e.g. machines@1)")
    .max(16),
  /** A semver range over the provider's plugin `version` — a floor for "has the fix I need". */
  version: z
    .string()
    .min(1)
    .refine(isValidSemverRange, { message: "version must be a semver range, e.g. >=0.10.0 or ^1.2" })
    .optional(),
  /**
   * Activate without it. An optional dependency still orders activation (the
   * provider first, when it is there) and is still offered at install; the
   * plugin feature-detects it and is told when it goes away.
   */
  optional: z.boolean().optional(),
});
export type PluginDependencySpecManifest = z.infer<typeof PluginDependencySpecSchema>;

/** Normalised parent directory of a manifest path: `./client/index.js` → `client`, `index.js` → `` (the root). */
export function manifestPathDir(p: string): string {
  const parts = p.replace(/\\/g, "/").replace(/^\.\//, "").split("/").filter((s) => s && s !== ".");
  return parts.slice(0, -1).join("/");
}

const PluginManifestObjectSchema = z.object({
  id: PluginIdSchema,
  name: z.string().min(1),
  /** The plugin's own version. Semver-shaped; not interpreted by the host. */
  version: z.string().regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/, "version must be semver (x.y.z)"),
  /**
   * The host plugin-API major the plugin was built against, as a range over
   * {@link PLUGIN_API_VERSION}: `">=1"`, `"^1"`, `"1"`, `"1.x"`, `">=1 <3"`.
   * Required, because a manifest that says nothing about compatibility would
   * have to be guessed at — and guessing "compatible" is how a plugin built
   * against a retired context member crashes at activate instead of being
   * listed as incompatible.
   */
  dispatch: z.string().min(1),
  description: z.string().optional(),
  /** ESM module exporting `activate` / `deactivate`. Relative to the plugin dir. */
  server: RelativePathSchema.optional(),
  /** ESM module exporting `activate(host)`; served under `/plugins/<id>/` (workstream E). */
  client: RelativePathSchema.optional(),
  /** JSON Schema for `AppSettings.plugins[id].settings`, rendered as a generic form. */
  settings: RelativePathSchema.optional(),
  /**
   * Secret names the plugin may read through `ctx.secrets` (and write, with
   * `secrets:write`). Anything else is invisible to it. An entry ending in `*`
   * is a prefix — see {@link PLUGIN_SECRET_PREFIX_PATTERN}. Exact entries are
   * not re-validated as secret names: older manifests were accepted with any
   * non-empty string, and an entry the store would refuse simply never matches.
   */
  secrets: z
    .array(
      z
        .string()
        .min(1)
        .refine((s) => !s.includes("*") || PLUGIN_SECRET_PREFIX_PATTERN.test(s), {
          message: "a secrets: pattern is a name prefix followed by a single trailing * (e.g. MY_PLUGIN_KEY_*)",
        }),
    )
    .optional(),
  capabilities: z.array(PluginCapabilitySchema).optional(),
  /**
   * Capabilities the plugin USES WHEN THE HOST HAS THEM. A name this host
   * knows is granted exactly like one under `capabilities` (same consent line,
   * shown as optional); a name it does not know is ignored with a note,
   * where `capabilities` would make the whole manifest invalid.
   *
   * Why it exists: a plugin adopting a capability newer than some of the hosts
   * it runs on (remote-host and `approvals`) was otherwise invalid on all of
   * them. Older hosts strip this unknown top-level key, so the plugin loads
   * there without it and can say "needs a newer Dispatch" for that feature.
   * Plain strings on purpose — validating against {@link PLUGIN_CAPABILITIES}
   * would refuse exactly the names this list is for. See
   * {@link grantedPluginCapabilities}.
   */
  optionalCapabilities: z.array(z.string().min(1).max(64)).max(64).optional(),
  /** Contribution roots — consumed by workstream D; validated here so the shape is settled. */
  contributes: z
    .object({
      modes: RelativePathSchema.optional(),
      skills: RelativePathSchema.optional(),
      instructions: RelativePathSchema.optional(),
      personas: RelativePathSchema.optional(),
      mcpServers: RelativePathSchema.optional(),
      processes: RelativePathSchema.optional(),
    })
    .optional(),
  oauth: z
    .object({
      clients: z.record(z.string().regex(PLUGIN_OAUTH_CLIENT_NAME_PATTERN), PluginOAuthClientSchema).optional(),
    })
    .optional(),
  /**
   * Other plugins this one calls, by id — see {@link PluginDependencySpecSchema}.
   * Keyed by plugin, not by interface: the owner consents to THIS plugin
   * driving THAT one, so there is no "any plugin that provides X". Older hosts
   * strip the key; a consumer feature-detects `ctx.dependencies`.
   */
  dependencies: z
    .record(PluginIdSchema, PluginDependencySpecSchema)
    .refine((d) => Object.keys(d).length <= MAX_PLUGIN_DEPENDENCIES, {
      message: `at most ${MAX_PLUGIN_DEPENDENCIES} dependencies`,
    })
    .optional(),
  /**
   * What this plugin lets other plugins call: export name → the majors it
   * serves (more than one during a transition, e.g. `[1, 2]`).
   */
  provides: z
    .record(
      z.string().regex(PLUGIN_EXPORT_NAME_PATTERN, "an export name is [a-z][a-z0-9-]{0,31}"),
      z.array(z.number().int().min(1).max(999)).min(1).max(8),
    )
    .refine((p) => Object.keys(p).length <= MAX_PLUGIN_EXPORTS, { message: `at most ${MAX_PLUGIN_EXPORTS} exports` })
    .optional(),
});

/**
 * The `client` directory is served to the browser WITHOUT authentication
 * (see docs/plugins.md → "Client host"), as a whole directory. So it must hold
 * nothing else of the plugin's: not the server module, which may embed a
 * token, and not the plugin root, which would publish the manifest, the
 * settings schema and every contribution. Enforced here so `dispatch plugin add`
 * refuses the layout before it is ever on disk.
 */
export const PluginManifestSchema = PluginManifestObjectSchema.superRefine((m, ctx) => {
  if (m.dependencies && Object.hasOwn(m.dependencies, m.id)) {
    ctx.addIssue({ code: "custom", path: ["dependencies", m.id], message: "a plugin cannot depend on itself" });
  }
  // `secrets:write` widens `ctx.secrets`; it is not a second, write-only
  // object. Requiring both keeps the consent card honest: the owner sees the
  // read line AND the write line, never a write that silently implies a read.
  // Judged on what is GRANTED: an optional `secrets:write` still widens
  // `ctx.secrets`, so it needs `secrets` from one list or the other.
  const granted = grantedPluginCapabilities(m);
  if (granted.includes("secrets:write") && !granted.includes("secrets")) {
    ctx.addIssue({
      code: "custom",
      path: [m.capabilities?.includes("secrets:write") ? "capabilities" : "optionalCapabilities"],
      message: "secrets:write extends secrets — declare both",
    });
  }
  if (!m.client) return;
  const clientDir = manifestPathDir(m.client);
  if (clientDir === "") {
    ctx.addIssue({
      code: "custom",
      path: ["client"],
      message: "client must sit in its own directory (e.g. ./client/index.js), not at the plugin root — that directory is served publicly",
    });
    return;
  }
  const others: Array<[string, string | undefined]> = [
    ["server", m.server],
    ["settings", m.settings],
    ...Object.entries(m.contributes ?? {}),
  ];
  for (const [key, value] of others) {
    if (!value) continue;
    const dir = manifestPathDir(value);
    const sameOrInside = dir === clientDir || dir.startsWith(`${clientDir}/`) || value.replace(/^\.\//, "").replace(/\\/g, "/").replace(/\/$/, "") === clientDir;
    if (sameOrInside) {
      ctx.addIssue({
        code: "custom",
        path: ["client"],
        message: `client's directory "${clientDir}/" is served publicly and must not also hold "${key}" (${value})`,
      });
    }
  }
});
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

type CapabilityLists = Pick<PluginManifest, "capabilities" | "optionalCapabilities">;
const KNOWN_CAPABILITIES: ReadonlySet<string> = new Set(PLUGIN_CAPABILITIES);

/**
 * Every capability a manifest is GRANTED on this host: `capabilities`, plus
 * each `optionalCapabilities` name this host knows. The one reader every
 * gate uses — a site that read `capabilities` alone would deny an optional
 * capability the consent screen showed as granted.
 */
export function grantedPluginCapabilities(m: CapabilityLists | undefined): PluginCapability[] {
  const out = new Set<PluginCapability>(m?.capabilities ?? []);
  for (const name of m?.optionalCapabilities ?? []) {
    if (KNOWN_CAPABILITIES.has(name)) out.add(name as PluginCapability);
  }
  return [...out];
}

/**
 * The `optionalCapabilities` split as this host reads them. `granted` leaves
 * out a name also under `capabilities` (it is required, not optional);
 * `ignored` is every name this host does not know, for the note that says so.
 */
export function optionalPluginCapabilities(m: CapabilityLists | undefined): {
  granted: PluginCapability[];
  ignored: string[];
} {
  const required = new Set<string>(m?.capabilities ?? []);
  const granted = new Set<PluginCapability>();
  const ignored = new Set<string>();
  for (const name of m?.optionalCapabilities ?? []) {
    if (!KNOWN_CAPABILITIES.has(name)) ignored.add(name);
    else if (!required.has(name)) granted.add(name as PluginCapability);
  }
  return { granted: [...granted], ignored: [...ignored] };
}

/**
 * The note for optional capabilities this host does not know — on the details
 * row, the inspect card and the CLI's consent summary.
 *
 * It says the later grant will be SILENT on purpose. Nothing records what was
 * consented to at install; the grant is recomputed from the manifest on every
 * boot, so an upgrade that adds the name hands it over with no new card.
 * Installing past this note is the consent to that.
 */
export function ignoredOptionalCapabilitiesNote(ignored: readonly string[]): string | undefined {
  if (!ignored.length) return undefined;
  const names = ignored.map((n) => `"${n}"`).join(", ");
  return `optional ${ignored.length === 1 ? "capability" : "capabilities"} ${names} ${ignored.length === 1 ? "is" : "are"} not known to this Dispatch and ${ignored.length === 1 ? "was" : "were"} ignored — a newer Dispatch that knows ${ignored.length === 1 ? "it" : "them"} will grant ${ignored.length === 1 ? "it" : "them"} without asking again`;
}

/**
 * Does a manifest's `dispatch` range admit host API major `major`?
 *
 * A deliberately small grammar rather than a semver dependency: the only thing
 * compared is one integer, and the forms below are every way an author would
 * reasonably write "built against major N". Space-separated clauses AND
 * together; `||` is not supported (nothing here needs it). Unparseable input
 * is `false` — a range nobody can read admits nothing, which lists the plugin
 * as incompatible with its range in the error text rather than activating it
 * on a guess.
 */
export function pluginRangeAccepts(range: string, major: number): boolean {
  const clauses = range.trim().split(/\s+/).filter(Boolean);
  if (!clauses.length) return false;
  for (const clause of clauses) {
    const m = /^(>=|<=|>|<|=|\^|~)?v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?$/.exec(clause);
    if (!m) return false;
    const op = m[1] ?? "";
    const n = Number(m[2]);
    let ok: boolean;
    switch (op) {
      case ">=":
        ok = major >= n;
        break;
      case ">":
        ok = major > n;
        break;
      case "<=":
        ok = major <= n;
        break;
      case "<":
        ok = major < n;
        break;
      // `^1`, `~1`, `1`, `1.x`, `=1` all pin the major.
      default:
        ok = major === n;
        break;
    }
    if (!ok) return false;
  }
  return true;
}

/* ------------------------------------------------------- contribution files */

/**
 * `contributes.mcpServers` — the file it points at (`mcp.yaml` by convention).
 *
 * The SAME per-server shape a project's `mcpServers:` list uses, so a server
 * definition can be moved between a project manifest and a plugin without
 * rewriting it. Two rules differ and are applied by the loader, not here:
 * the default `cwd` is the PLUGIN directory (a project server's default is
 * the chat's tree, which is wrong for code that ships with the plugin), and
 * `${secret:NAME}` expands only for names the manifest lists under `secrets:`.
 * Accepts either a bare list or `{ mcpServers: [...] }`, the latter so a file
 * copied from a project manifest works unchanged.
 */
export const PluginMcpServersFileSchema = z.union([
  z.array(ManifestMcpServerSchema),
  z.object({ mcpServers: z.array(ManifestMcpServerSchema).default([]) }).transform((o) => o.mcpServers),
]);

/** `[a-z0-9][a-z0-9-]*` — a process id is a runner `subAppId` and a port-lease key. */
export const PLUGIN_PROCESS_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * One entry of `contributes.processes` — a long-running process the host runs
 * through `RunnerService` on the plugin's behalf, with owner `plugin:<id>`.
 *
 * Modelled on a sub-app's `dev` rather than on a raw spawn: `command` + `args`
 * are joined VERBATIM into ONE shell line (the runner spawns through a shell,
 * which is what makes `pnpm`/`npx` shims work on Windows) — write an argument
 * with spaces quoted, as you would at the prompt. `{port}`/`{portN}` in any of
 * them are substituted from the leased ports, and `env` is overlaid on the
 * manager-quarantined environment exactly as for a sub-app.
 */
export const PluginProcessSchema = z
  .object({
    id: z.string().regex(PLUGIN_PROCESS_ID_PATTERN, "process id must be 1–40 chars of [a-z0-9-]"),
    /** Display name; defaults to the id. */
    name: z.string().min(1).optional(),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    /** Working directory, relative to the plugin dir. Defaults to the plugin dir. */
    cwd: z.string().optional(),
    /** Base ports to lease; the first is injected as `PORT` and fills `{port}`. */
    ports: z.array(z.number().int().min(1).max(65535)).max(8).optional(),
    /** One-click URL template, e.g. `http://localhost:{port}`. */
    url: z.string().optional(),
    /** Start on plugin activation (default false — `ctx.processes.start` otherwise). */
    autostart: z.boolean().optional(),
    /**
     * Only one may run per machine. Both Dispatch instances load the same
     * plugin, so the second to activate ADOPTS a process already listening on
     * the first declared port instead of spawning another. Requires `ports`,
     * because the port is the only identity two processes can see of each other.
     */
    singleton: z.boolean().optional(),
  })
  .refine((p) => !p.singleton || (p.ports?.length ?? 0) > 0, {
    message: "a singleton process must declare at least one port — that is how the second instance finds it",
    path: ["singleton"],
  });
export type PluginProcess = z.infer<typeof PluginProcessSchema>;

/** `contributes.processes` — the file (`processes.yaml`): a bare list or `{ processes: [...] }`. */
export const PluginProcessesFileSchema = z.union([
  z.array(PluginProcessSchema),
  z.object({ processes: z.array(PluginProcessSchema).default([]) }).transform((o) => o.processes),
]);

/* --------------------------------------------------------- install source */

/** How a git source's ref was named: a branch follows its tip, a tag looks for a newer semver tag, a sha is pinned. */
export const PluginRefKindSchema = z.enum(["branch", "tag", "sha"]);
export type PluginRefKind = z.infer<typeof PluginRefKindSchema>;

/**
 * Where an installed plugin came from, as the HOST recorded it at install
 * time — `AppSettings.plugins[id].source` in `<configDir>/config.json`.
 *
 * Never read from the plugin directory: everything in there arrived from the
 * plugin's author, and a source a plugin could write itself is a source it
 * could point at a different repository, so "Update" would install whatever
 * the plugin said it should. Config is the host's.
 */
export const PluginGitSourceSchema = z.object({
  type: z.literal("git"),
  /** The URL as the owner gave it (a GitHub /tree/ link, a clone URL). */
  url: z.string(),
  /** What `git ls-remote` / `git clone` are pointed at — so nothing has to re-parse `url`. */
  cloneUrl: z.string(),
  /** Branch or tag name, or the sha itself; `HEAD` when the remote never said which branch was default. */
  ref: z.string(),
  refKind: PluginRefKindSchema,
  /** Directory inside the repository holding `plugin.yaml`; `""` for the root. */
  subdir: z.string(),
  /** The exact commit that is installed. */
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  /** Epoch ms. */
  installedAt: z.number(),
  /**
   * sha256 over the installed files (`hashPluginTree`), recorded at install.
   * What lets Check for updates tell "the branch moved" from "THIS plugin
   * changed": in a repository holding several plugins, every push to any of
   * them moves the commit, and without this each sibling's push read as an
   * update to all the others. Absent on installs that predate it — the check
   * then hashes the installed directory instead.
   */
  contentHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type PluginGitSource = z.infer<typeof PluginGitSourceSchema>;

/**
 * What the background update check does with a git-installed plugin:
 *
 *   off     — never checked in the background (Check for updates still works)
 *   notify  — checked; an available update is announced, nothing installed (the default)
 *   auto    — checked; an update that asks for NOTHING new is installed and
 *             loads when the plugin next starts. One that adds a capability, a
 *             secret, an OAuth client or scope, an MCP server or a process is
 *             only announced: consent is not something an update gets to skip.
 */
export const PluginAutoUpdateSchema = z.enum(["off", "notify", "auto"]);
export type PluginAutoUpdate = z.infer<typeof PluginAutoUpdateSchema>;
export const DEFAULT_PLUGIN_AUTO_UPDATE: PluginAutoUpdate = "notify";

/** Copied from a directory or tarball (`dispatch plugin add ./x`) — nothing to check for updates against. */
export const PluginLocalSourceSchema = z.object({
  type: z.literal("local"),
  path: z.string(),
  installedAt: z.number(),
});

export const PluginSourceSchema = z.discriminatedUnion("type", [PluginGitSourceSchema, PluginLocalSourceSchema]);
export type PluginSource = z.infer<typeof PluginSourceSchema>;

/**
 * Where a plugin row came from, which decides what the pane offers for it:
 *
 *   url      — installed from a git URL; a source is recorded; Check / Update / Uninstall
 *   local    — copied from a path or tarball; Uninstall only
 *   linked   — a `dispatch plugin link` junction; Uninstall UNLINKS and never touches the target
 *   builtin  — shipped in the app payload; updates with Dispatch; enable/disable only
 *   unknown  — on disk with no recorded source (installed before sources were recorded, or by hand); Uninstall only
 */
export const PluginOriginSchema = z.enum(["url", "local", "linked", "builtin", "unknown"]);
export type PluginOrigin = z.infer<typeof PluginOriginSchema>;

/* ------------------------------------------------------------ API rows */

/**
 * Where a plugin stands, as `GET /api/plugins` reports it.
 *
 *   active        — its server module activated (or it has none to activate)
 *   disabled      — valid, but `AppSettings.plugins[id].enabled` is false
 *   error         — `activate` threw or ran past its budget; see `error`
 *   invalid       — the manifest failed validation; see `error`
 *   incompatible  — its `dispatch` range excludes this host's API major
 *   blocked       — valid and enabled, but a REQUIRED dependency is not there
 *                   to use (missing, off, failed, wrong version); see `error`
 *   uninstalled   — its files are deleted, but something it left behind could not
 *                   be; see `error`. Uninstalling it again finishes that, and is
 *                   all that can be done with it
 */
export const PluginStatusSchema = z.enum(["active", "disabled", "error", "invalid", "incompatible", "blocked", "uninstalled"]);
export type PluginStatus = z.infer<typeof PluginStatusSchema>;

/**
 * Per-chat cleanups of this plugin's that have failed and are being retried
 * (`plugin_cleanup` in state.db) — a container a delete could not destroy,
 * say. Drawn on the plugin's Settings row so a stuck one is seen by a human
 * rather than only by a log.
 */
export const PluginCleanupSummarySchema = z.object({
  count: z.number().int(),
  /** When the oldest still-pending cleanup first failed (epoch ms). */
  oldestAt: z.number(),
  /** When the next retry is due (epoch ms). */
  nextAt: z.number(),
  /** The most attempts any one of them has had. */
  attempts: z.number().int(),
  lastError: z.string().optional(),
  /** The chats concerned, oldest first, at most 20. */
  chats: z.array(z.string()),
});
export type PluginCleanupSummary = z.infer<typeof PluginCleanupSummarySchema>;

/** One declared dependency on a plugin's row — the resolver's verdict, folded with what is running. */
export const PluginDependencyInfoSchema = z.object({
  id: z.string(),
  uses: z.array(z.string()),
  optional: z.boolean(),
  state: z.enum(PLUGIN_DEPENDENCY_STATES as [PluginDependencyState, ...PluginDependencyState[]]),
  detail: z.string(),
});
export type PluginDependencyInfo = z.infer<typeof PluginDependencyInfoSchema>;

/**
 * One row of `GET /api/plugins`. A summary of the manifest plus the host's
 * verdict on it — never the raw manifest, which may be the thing that failed
 * to parse.
 */
export const PluginInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string().optional(),
  description: z.string().optional(),
  /** Absolute path of the plugin directory — what "open folder" opens. */
  dir: z.string(),
  /**
   * Ships inside the app (Codex, goose) rather than under `<configDir>/plugins/`.
   * It can be switched off but not replaced or removed: its directory is part
   * of the payload an upgrade swaps out.
   */
  builtin: z.boolean().optional(),
  status: PluginStatusSchema,
  /**
   * The message behind an `error` / `invalid` / `incompatible` / `blocked` status,
   * or, whatever the status, why an uninstall did not finish.
   */
  error: z.string().optional(),
  /** The stored toggle (default true). Distinct from `status`: an enabled plugin may be `error`. */
  enabled: z.boolean(),
  /**
   * What is on disk is not what runs: it was updated while it ran, or an
   * uninstall stopped it and could not delete it. A restart loads what is on disk,
   * and so does switching it off and on.
   */
  needsRestart: z.boolean().optional(),
  /** An update is on disk while the version above runs. Applying it restarts the plugin. */
  updateReady: z.object({ version: z.string().optional() }).optional(),
  /** Why an update that was applied did not start. The version above runs again. */
  updateError: z.string().optional(),
  /** The commit it was, when it came from git: a background check does not install that one again. */
  updateErrorSha: z.string().optional(),
  /** Every capability GRANTED — `optionalCapabilities` this host knows included. */
  capabilities: z.array(PluginCapabilitySchema),
  /** Which of `capabilities` came from `optionalCapabilities`, so the details can mark them. */
  optionalCapabilities: z.array(PluginCapabilitySchema).optional(),
  hasServer: z.boolean(),
  /** The agent tools it has registered right now, by bare name (`pluginToolQualifiedName` makes the full one). */
  tools: z.array(z.string()).optional(),
  /** The client entry module's URL (`/plugins/<id>/<file>`), when the manifest has one. The SPA imports it as-is. */
  clientUrl: z.string().optional(),
  /** The parsed `settings` JSON Schema, when the manifest names one. */
  settingsSchema: z.unknown().optional(),
  /** The stored `AppSettings.plugins[id].settings`, or `{}`. */
  settings: z.record(z.string(), z.unknown()),
  /**
   * Where the STORED settings fail the schema — values saved before the schema
   * said otherwise. Shown on the row; never a reason to refuse a write that
   * leaves those keys alone (see `checkPluginSettings`).
   */
  settingsErrors: z.array(z.string()).optional(),
  /** Secret names the manifest lists — the pane shows which are set. */
  secrets: z.array(z.string()).optional(),
  /**
   * The manifest's `oauth.clients`, each with its connection state — what the
   * pane's Connect / Disconnect row reads. Present only when the manifest
   * declares the `oauth` capability AND at least one client.
   */
  oauth: z
    .array(
      z.object({
        name: z.string(),
        connected: z.boolean(),
        expiresAt: z.number().optional(),
        scopes: z.array(z.string()).optional(),
        configError: z.string().optional(),
      }),
    )
    .optional(),
  /**
   * Non-fatal problems with the plugin's CONTRIBUTIONS — an `mcp.yaml` that
   * failed to parse, a server named `dispatch-*`, a process declared without
   * the `process` capability. The plugin still activates (its code is fine);
   * the offending contribution is dropped and named here, because the only
   * other place it shows is a server log nobody reads.
   */
  warnings: z.array(z.string()).optional(),
  /** Failed per-chat cleanups still being retried — see {@link PluginCleanupSummarySchema}. */
  pendingCleanups: PluginCleanupSummarySchema.optional(),
  /** Each declared dependency and where it stands, live — see {@link PluginDependencyInfoSchema}. */
  dependencies: z.array(PluginDependencyInfoSchema).optional(),
  /** Installed plugins that declare a dependency on this one (any status). */
  dependents: z.array(z.string()).optional(),
  /** What it lets other plugins call, as `name@major`. */
  provides: z.array(z.string()).optional(),
  /** Where it came from — see {@link PluginOriginSchema}. */
  origin: PluginOriginSchema,
  /** The recorded install source, when there is one (`url` and `local` origins). */
  source: PluginSourceSchema.optional(),
  /** The background update policy — `url` origins only, defaulted. */
  autoUpdate: PluginAutoUpdateSchema.optional(),
});
export type PluginInfo = z.infer<typeof PluginInfoSchema>;

/** `AppSettings.plugins[id]` — the only per-plugin state the host keeps in config. */
export const PluginSettingsEntrySchema = z.object({
  enabled: z.boolean().optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
  /** Written by install and update only — see {@link PluginSourceSchema}. */
  source: PluginSourceSchema.optional(),
  /** Unset means {@link DEFAULT_PLUGIN_AUTO_UPDATE}. */
  autoUpdate: PluginAutoUpdateSchema.optional(),
});
export type PluginSettingsEntry = z.infer<typeof PluginSettingsEntrySchema>;
