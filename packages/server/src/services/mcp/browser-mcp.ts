/**
 * THE BUNDLED BROWSER MCPs — how an agent gets eyes.
 *
 * `run_subapp` has always told the agent it can "actually SEE your change
 * running" and then handed back a URL string. Nothing turned that URL into
 * pixels, so agents fell back to "the code looks right and the tests pass" and
 * shipped UI they had never looked at. The receiving half of the loop has been
 * in the tree since 57e9ebd (`mcp-assets.ts` renders an image a tool returns);
 * this is the half that produces one.
 *
 * TWO SERVERS, DELIBERATELY. They answer different questions and neither
 * subsumes the other:
 *
 *   • playwright     — "is it RIGHT?" Its accessibility-tree snapshot answers
 *                      "is the button there, does it say the right thing" in a
 *                      fraction of the context a screenshot costs, and it drives
 *                      any of chromium/firefox/webkit.
 *   • chrome-devtools — "then WHY is it wrong?" Real Chrome over CDP, with the
 *                      console, the network waterfall and performance traces
 *                      that an a11y snapshot cannot show you.
 *
 * SPAWNED WITH `node`, NOT `npx`. Both are real dependencies of this package,
 * resolved off disk. `npx` would mean a multi-minute download landing in the
 * middle of a task (exactly the friction that stops an agent bothering), a
 * different version per machine, and on Windows an outright failure: `npx` is a
 * `.cmd` shim, and since the CVE-2024-27980 fix Node refuses to spawn one
 * without a shell. `process.execPath` is a real executable and needs none.
 *
 * NOT RUNNING UNTIL ASKED. Each one is fronted by `lazy-browser-shim.mjs`,
 * which answers `initialize` and `tools/list` from a cached manifest and only
 * spawns the real server when something actually CALLS a tool. Both stay
 * advertised — neither is preferred, the agent picks whichever answers its
 * question — but a session that never opens a browser never pays for one. This
 * matters at the multiplier: fifteen resident chats were holding thirty idle
 * browser-server processes between them, ~100 MB each. What it does NOT change
 * is the `auto` gate below: the shim removes the PROCESS cost of advertising
 * these, not the 53 tools of context, so a repo with nothing to point a browser
 * at still shouldn't be offered them.
 *
 * NO PORT LEASE. Every other server that fronts a browser wants one (see
 * `references/per-worktree.md`), because two worktrees on one port means the
 * second drives the first one's browser and reports success against the wrong
 * code. These two escape that: each session spawns its own stdio process, and
 * `--isolated` gives each an ephemeral profile and a debugging port chosen by
 * the launcher. There is no fixed port to collide on.
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import {
  BROWSER_MCP_SERVERS,
  BrowserMcpConfigSchema,
  browserPreviewEnabled,
  resolveMcpEnablement,
  type BrowserMcpConfig,
  type BrowserMcpServer,
  type McpEnablementLayers,
  type McpServerConfig,
  type SubApp,
  type TerminalBundledProcess,
} from "@dispatch/shared";
import { RELAY_TOKEN_ENV } from "./placement.js";

const requireFrom = createRequire(import.meta.url);

/**
 * Absolute path to a dependency's CLI entry point.
 *
 * Resolved via its `package.json` rather than the script directly because
 * `@playwright/mcp` publishes an `exports` map that does NOT list `./cli.js` —
 * asking for it by name throws ERR_PACKAGE_PATH_NOT_EXPORTED even though the
 * file is right there. `./package.json` is exported by both, so this one route
 * works for both and keeps working if either adds an exports map later.
 */
function cliEntry(pkg: string, rel: string): string | null {
  try {
    return join(dirname(requireFrom.resolve(`${pkg}/package.json`)), rel);
  } catch {
    return null;
  }
}

/** What it takes to launch one bundled server. */
interface BrowserServerSpec {
  pkg: string;
  /** Path of the CLI entry WITHIN the package (its `bin` value). */
  bin: string;
  /** Flags derived from the resolved config. */
  args: (cfg: BrowserMcpConfig, outDir: string) => string[];
  env?: Record<string, string>;
}

const SPECS: Record<BrowserMcpServer, BrowserServerSpec> = {
  playwright: {
    pkg: "@playwright/mcp",
    bin: "cli.js",
    args: (cfg, outDir) => [
      // `--isolated` keeps the profile in memory. Without it every chat shares
      // one on-disk profile dir, and two agents browsing at once corrupt it.
      "--isolated",
      // Named explicitly because the default is the BUNDLED chromium, which is
      // pinned to this `@playwright/mcp` release and absent until someone runs
      // `playwright install`. See the `engine` docblock in project-config.ts.
      "--browser",
      cfg.engine,
      "--viewport-size",
      cfg.viewport,
      // Traces and saved files land in temp, never in the user's tree — a
      // screenshot showing up as an untracked file would end up in someone's
      // commit, and `--output-dir` has no per-repo-safe default.
      "--output-dir",
      outDir,
      ...(cfg.headless ? ["--headless"] : []),
    ],
  },
  "chrome-devtools": {
    pkg: "chrome-devtools-mcp",
    bin: "build/src/bin/chrome-devtools-mcp.js",
    args: (cfg) => [
      "--isolated",
      "--viewport",
      cfg.viewport,
      ...(cfg.headless ? ["--headless"] : []),
    ],
    // Google collects usage statistics from this server BY DEFAULT. Dispatch
    // installs it on the user's behalf, so it is not Dispatch's call to make —
    // opt out, and let a project turn it back on by configuring the server
    // itself under `mcpServers` if it wants to.
    env: { CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: "1" },
  },
};

/** True when the project has something a browser could usefully point at. */
export function hasWebSubApp(subApps: readonly SubApp[]): boolean {
  return subApps.some((s) => Boolean(s.url));
}

/**
 * The sub-apps to gate on: the live `.dispatch/` ones when there are any, else
 * the store's synced copy.
 *
 * Falling back on EMPTY rather than on nullish, which is the whole reason this
 * is a function instead of a `??` chain at each call site. `getSubApps` answers
 * `[]` — not `undefined` — for a project whose config isn't in the cache yet (a
 * restart, a project loaded moments ago), so `getSubApps(id) ?? project.subApps`
 * keeps the empty array and never falls back at all.
 *
 * Observed, not theorised: the MCP catalog reported both browser servers gated
 * off ("no sub-app declares a url") for a project that declares three of them.
 * The same expression was in `buildOptions`, where it means a session comes up
 * with no browser tools and says nothing about it.
 *
 * The store copy is synced FROM the same config, so it is the right answer
 * whenever the live one has nothing to say.
 */
export function effectiveSubApps(
  fromConfig: readonly SubApp[] | undefined,
  fromStore: readonly SubApp[] | undefined,
): readonly SubApp[] {
  return fromConfig?.length ? fromConfig : (fromStore ?? []);
}

/**
 * What the `browser:` block alone says about one server, before any toggle.
 *
 * `auto` is gated on a sub-app with a `url` because these two cost 53 tools of
 * context between them (24 + 29, measured). A repo with nothing to point a
 * browser at should pay nothing for them; an explicit list means the author has
 * decided, so the gate is skipped.
 *
 * This is the DEFAULT layer, not the answer: an `mcpEnabled` pin at either scope
 * overrides it, which is how you get playwright in a repo that declares no
 * sub-app at all (`browser: auto` would never offer it).
 */
export function browserServerDefault(
  server: BrowserMcpServer,
  config: BrowserMcpConfig | undefined,
  subApps: readonly SubApp[],
  contextWindow?: number,
): boolean {
  const cfg = config ?? BrowserMcpConfigSchema.parse({});
  if (cfg.servers === "off") return false;
  if (Array.isArray(cfg.servers)) return cfg.servers.includes(server);
  if (!fitsBrowserTools(contextWindow)) return false;
  return hasWebSubApp(subApps);
}

/**
 * Tokens the two bundled browser servers cost just by being attached.
 *
 * Measured from the cached `tools/list` manifests, not estimated:
 * chrome-devtools is 29 tools / 24,426 bytes and playwright 24 / 19,478 —
 * ~11k tokens of schema before the agent has read a word of the task.
 */
export const BROWSER_TOOLS_APPROX_TOKENS = 11_000;

/**
 * The window below which the browsers are not worth their seat.
 *
 * A local model on Ollama's default 32k had its FIRST prompt rejected at
 * 36,191 tokens — the session could never start, and the browsers were a
 * third of the overhead. Four times their cost is the bar: at 44k they are an
 * affordable quarter of the window, below it they are crowding out the task.
 *
 * Only ever applied as a DEFAULT, so a project that genuinely wants a browser
 * on a small model still gets one by pinning `mcpEnabled` — this decides what
 * happens when nobody said, and the old answer ("attach them, always") was a
 * bad default for a 32k window rather than a decision anyone made.
 */
export const MIN_CONTEXT_FOR_BROWSER_TOOLS = BROWSER_TOOLS_APPROX_TOKENS * 4;

/**
 * Whether a context window has room to spare for the browser tool schemas.
 *
 * An unknown window is treated as roomy: every provider except the local-model
 * one reports nothing here, and silently dropping their browser tools over a
 * number Dispatch failed to look up would be a far worse bug than the one this
 * is fixing.
 */
export function fitsBrowserTools(contextWindow?: number): boolean {
  return contextWindow === undefined || contextWindow >= MIN_CONTEXT_FOR_BROWSER_TOOLS;
}

/** Human-readable reason for {@link browserServerDefault}'s verdict. */
export function browserServerDefaultReason(
  config: BrowserMcpConfig | undefined,
  subApps: readonly SubApp[],
  contextWindow?: number,
): string {
  const cfg = config ?? BrowserMcpConfigSchema.parse({});
  if (cfg.servers === "off") return "project.yaml sets browser: off";
  if (Array.isArray(cfg.servers)) return "project.yaml lists browser servers explicitly";
  if (!fitsBrowserTools(contextWindow)) {
    return (
      `off automatically — their tools are ~${BROWSER_TOOLS_APPROX_TOKENS.toLocaleString()} ` +
      `tokens and this model's context is only ${contextWindow?.toLocaleString()}`
    );
  }
  return hasWebSubApp(subApps)
    ? "on automatically — this project has a sub-app with a url"
    : "off automatically — no sub-app declares a url to point a browser at";
}

/**
 * Which servers this project actually gets: the `browser:` default for each,
 * overridden by an app- or project-scoped `mcpEnabled` pin.
 */
export function selectBrowserServers(
  config: BrowserMcpConfig | undefined,
  subApps: readonly SubApp[],
  enablement?: McpEnablementLayers,
  contextWindow?: number,
): BrowserMcpServer[] {
  return BROWSER_MCP_SERVERS.filter(
    (name) =>
      resolveMcpEnablement(
        name,
        enablement,
        browserServerDefault(name, config, subApps, contextWindow),
      ).effective,
  );
}

/** Inputs for {@link buildBrowserMcpServers}. */
export interface BrowserMcpBuildOptions {
  config?: BrowserMcpConfig;
  subApps?: readonly SubApp[];
  /** App/project `mcpEnabled` pins, applied over the `browser:` default. */
  enablement?: McpEnablementLayers;
  /**
   * Build EXACTLY these, skipping selection entirely. The catalog passes the
   * full set because it has to describe a disabled server too — you can't offer
   * to switch on something the builder already filtered away.
   */
  servers?: readonly BrowserMcpServer[];
  /**
   * The session model's real context window, when known. Below
   * {@link MIN_CONTEXT_FOR_BROWSER_TOOLS} these servers default OFF, because
   * their schemas would crowd out the task. Ignored when `servers` is given.
   */
  contextWindow?: number;
  /**
   * Namespaces the output dir. The broker always passes the session's chat id,
   * so in practice every chat writes somewhere of its own; it is optional only
   * because tests build configs without a session. Omitted → one shared
   * fallback dir, which is fine for a caller that never launches a browser and
   * wrong for anything that does.
   */
  chatId?: string;
  /** Called when a selected server isn't installed, so it can be surfaced. */
  onUnavailable?: (server: BrowserMcpServer, pkg: string) => void;
  /**
   * Spawn the real server directly instead of fronting it with the lazy shim.
   *
   * For callers that need the SERVER's own answers rather than a cached
   * projection of them — the catalog, which probes a server to describe its
   * tools. A session never wants this: paying for a process to list tools it
   * may never call is the cost the shim exists to remove.
   */
  eager?: boolean;
}

/**
 * Assemble the bundled browser servers as ordinary `mcpServers` entries.
 *
 * The result is merged UNDER a project's own `mcpServers`, so a project that
 * wants different flags just declares a server of the same name and wins.
 */
export function buildBrowserMcpServers(
  opts: BrowserMcpBuildOptions = {},
): Record<string, McpServerConfig> {
  const cfg = opts.config ?? BrowserMcpConfigSchema.parse({});
  const selected =
    opts.servers ??
    selectBrowserServers(opts.config, opts.subApps ?? [], opts.enablement, opts.contextWindow);
  const out: Record<string, McpServerConfig> = {};

  for (const name of selected) {
    const spec = SPECS[name];
    const entry = cliEntry(spec.pkg, spec.bin);
    if (!entry) {
      // Missing rather than broken: report it and carry on. Half a browser is
      // better than none, and a hard failure here would take down a session
      // whose task may have nothing to do with the UI.
      opts.onUnavailable?.(name, spec.pkg);
      continue;
    }
    const outDir = browserOwnerDir(opts.chatId);
    const realArgs = [entry, ...spec.args(cfg, outDir)];
    // The SAME argv with the per-chat output dir standing in as a placeholder.
    // Keying the manifest on `realArgs` would fold the chat id into the hash and
    // give every new chat its own cache — which is a cold start each time, i.e.
    // exactly the eager spawn the shim exists to avoid. What the tool list
    // actually depends on is the CLI and its config flags, and neither of those
    // is the directory screenshots land in.
    const keyArgs = [entry, ...spec.args(cfg, MANIFEST_KEY_OUTDIR)];
    out[name] = {
      type: "stdio",
      command: process.execPath,
      // Fronted by the lazy shim unless the caller opted out. The CATALOG opts
      // out: it builds these configs to describe and probe a server, and a
      // description that reports the shim's cached manifest instead of the
      // server's own answer would be describing the cache.
      args: opts.eager
        ? realArgs
        : [
            SHIM_ENTRY,
            // Ownership belongs to the SHIM, independently of whether the real
            // server happens to support an output-dir flag (Chrome DevTools does
            // not). ChatProcessService can therefore recover every browser root.
            "--owner-dir",
            outDir,
            "--manifest",
            manifestPathFor(name, keyArgs),
            // The live preview's side port is chosen and injected by the SHIM
            // at spawn time, never added to `realArgs`: a per-spawn port there
            // would change the manifest key and make every session cold. This
            // flag only says which server's argument shape to use.
            ...(browserPreviewEnabled(name, cfg) ? ["--preview", name] : []),
            "--",
            process.execPath,
            ...realArgs,
          ],
      ...(spec.env ? { env: spec.env } : {}),
    };
  }
  return out;
}

/** Whether `name` is one of the two servers Dispatch bundles. */
export function isBrowserMcpServer(name: string): name is BrowserMcpServer {
  return (BROWSER_MCP_SERVERS as readonly string[]).includes(name);
}

/** The bundled package's own version, off its `package.json`. */
function bundledVersion(pkg: string): string | null {
  try {
    const raw = requireFrom(`${pkg}/package.json`) as { version?: unknown };
    return typeof raw.version === "string" ? raw.version : null;
  } catch {
    return null;
  }
}

/**
 * One bundled server, described for ANOTHER machine to run: package, version
 * and the flags the `browser:` config implies, but none of this host's paths.
 * The output directory is dropped on purpose; on the far side it is the
 * backend's to choose, and a `C:\…\Temp` there would be nonsense.
 *
 * Null when the package isn't installed here: its version is what the cached
 * tool list was taken from, and a placed server without one could advertise
 * tools the far side's copy doesn't have.
 */
export function bundledProcessFor(
  name: BrowserMcpServer,
  config: BrowserMcpConfig | undefined,
): TerminalBundledProcess | null {
  const cfg = config ?? BrowserMcpConfigSchema.parse({});
  const spec = SPECS[name];
  const version = bundledVersion(spec.pkg);
  if (!version) return null;
  const args = spec.args(cfg, MANIFEST_KEY_OUTDIR);
  const i = args.indexOf("--output-dir");
  if (i !== -1) args.splice(i, 2);
  return {
    server: name,
    package: spec.pkg,
    version,
    bin: spec.bin,
    args,
    ...(spec.env ? { env: { ...spec.env } } : {}),
  };
}

/** Inputs for {@link relayMcpServer}. */
export interface RelayMcpServerOptions {
  /** Dispatch's relay socket (`McpPlacementService.socketPath`). */
  socketPath: string;
  /** The placed server's token, from `McpPlacementService.place`. */
  token: string;
  /**
   * For a bundled server: its name and the portable spec. Gives the shim a
   * manifest to answer `tools/list` from, so nothing starts over there until a
   * tool is CALLED. The same laziness the local pair has. Keyed by the backend
   * as well, because a different machine may run a different build.
   */
  bundled?: { backendId: string; process: TerminalBundledProcess };
  chatId?: string;
  /** False when the project turned the live preview off (`browser.preview`). */
  preview?: boolean;
}

/**
 * The stdio entry a runtime is handed for a server placed on another machine:
 * the same shim, in relay mode. It never spawns anything itself, and never
 * exits because the far side went away (see `placement.ts`).
 */
export function relayMcpServer(opts: RelayMcpServerOptions): McpServerConfig {
  const outDir = browserOwnerDir(opts.chatId);
  const manifest = opts.bundled
    ? manifestPathFor(opts.bundled.process.server as BrowserMcpServer, [
        "relay",
        opts.bundled.backendId,
        `${opts.bundled.process.package}@${opts.bundled.process.version}`,
        ...opts.bundled.process.args,
      ])
    : undefined;
  return {
    type: "stdio",
    command: process.execPath,
    args: [
      SHIM_ENTRY,
      // Kept so ChatProcessService still recognises the shim as this chat's.
      "--owner-dir",
      outDir,
      ...(manifest ? ["--manifest", manifest] : []),
      // A placed browser runs on the other machine, out of the preview's
      // reach. The flag makes the shim record that, so the preview can say
      // "not available here" rather than "nothing started".
      ...(opts.bundled && opts.preview !== false && isBrowserMcpServer(opts.bundled.process.server)
        ? ["--preview", opts.bundled.process.server]
        : []),
      "--relay",
      opts.socketPath,
    ],
    env: { [RELAY_TOKEN_ENV]: opts.token },
  };
}

/**
 * The per-chat directory every browser shim owns: its cwd, its output dir,
 * the process-ownership marker, and where it publishes its live-preview
 * descriptor (`preview-<server>.json`, read by `services/browser-preview.ts`).
 *
 * Under `os.tmpdir()`, so it is shared by every Dispatch instance on the box
 * (see project memory `browser-mcp-marker-is-machine-wide`); chat ids keep the
 * instances apart.
 */
export function browserOwnerDir(chatId: string | undefined): string {
  // "no-chat" rather than "shared": it names what actually happened, so a
  // stray dir on disk says which caller omitted the id instead of implying
  // some deliberate sharing arrangement.
  return join(tmpdir(), "dispatch-browser-mcp", chatId ?? "no-chat");
}

/**
 * The shim that stands in for a browser server until something calls it.
 *
 * Resolved relative to THIS module so the same expression is right in both
 * modes — `src/services/mcp/` under `tsx watch`, `dist/services/mcp/` under
 * `node dist/index.js` — which is the whole reason the shim is a hand-written
 * `.mjs` copied by the build rather than a `.ts` that tsc would only ever emit
 * to one of those two places. See `scripts/copy-mjs-assets.mjs`.
 */
const SHIM_ENTRY = fileURLToPath(new URL("./lazy-browser-shim.mjs", import.meta.url));

/**
 * Stands in for the per-chat output dir when hashing a manifest key.
 *
 * A literal, not a real path, so the key is identical for every chat — see the
 * `keyArgs` note in {@link buildBrowserMcpServers}.
 */
const MANIFEST_KEY_OUTDIR = "<per-chat-output-dir>";

/**
 * Where one server's cached manifest lives.
 *
 * Keyed by the EXACT argv it fronts, so a flag change (a different `browser:`
 * config, a new bundled version resolving to a different entry path) misses the
 * cache and re-learns rather than advertising the tools of a server nobody is
 * going to run. Hashing keeps a long argv inside a filename; a collision would
 * cost one wrong tool list, so a non-cryptographic digest would be the wrong
 * kind of cheap.
 *
 * Joined on NUL — written as an escape, never as a literal, because a literal
 * control byte in a source file makes git call it binary and GitHub then shows
 * reviewers an opaque blob instead of the diff. NUL rather than a space so an
 * argument that CONTAINS a space can't forge a different argv's key.
 */
function manifestPathFor(name: BrowserMcpServer, argv: readonly string[]): string {
  const key = createHash("sha256").update(argv.join("\u0000")).digest("hex").slice(0, 16);
  return join(tmpdir(), "dispatch-browser-mcp", "manifests", `${name}-${key}.json`);
}
