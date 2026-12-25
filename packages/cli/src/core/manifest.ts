/**
 * manifest — locate and safely edit a repo's `.dispatch/project.yaml`.
 *
 * `project.yaml` is a HAND-AUTHORED, committable file: contributors write it,
 * review it in PRs, and comment it. So every edit here goes through the `yaml`
 * package's Document API rather than a parse → mutate-JS → re-serialize round
 * trip, which would silently strip every comment and reflow the whole file.
 * Comments, key order and blank lines survive.
 *
 * "Only the nodes an operation touches are rewritten" is what this file used to
 * claim, and it was not true: `toString` re-emits the WHOLE document, so any
 * emitter default that disagrees with how a human wrote a node rewrites that
 * node too. `saveManifest` pins the one such default that reached real
 * manifests — see the note there. Treat the claim as "comments and structure
 * survive", not as byte-for-byte, and check `mcp.test.ts`'s `manifest fidelity`
 * cases before assuming a write is inert.
 *
 * Two invariants hold for every write:
 *   - the resulting document is re-validated against {@link ProjectManifestSchema}
 *     BEFORE it hits disk, so the CLI can never author a manifest the server's
 *     loader would then reject, and
 *   - the write is atomic (tmp file + rename), so a crash mid-write can't leave a
 *     project with a truncated config.
 */
import { readFile, writeFile, rename, mkdir, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname, basename, resolve, parse as parsePath } from "node:path";
import { Document, isMap, isSeq, parseDocument, type YAMLMap, type YAMLSeq } from "yaml";
import {
  CONFIG_DIR_NAME,
  CONFIG_DIR_NAMES,
  MANIFEST_FILE,
  ProjectManifestSchema,
  type ProjectManifest,
} from "@dispatch/shared";

/** Raised for every expected, user-facing failure (bad args, missing server). */
export class CmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CmError";
  }
}

/* ------------------------------------------------------------- discovery */

/** Where a project's config lives, and whether it exists yet. */
export interface ProjectPaths {
  /** Absolute repo root (the dir that holds — or would hold — the config dir). */
  root: string;
  /** Absolute `<root>/.dispatch` — or the legacy dir when only that one exists. */
  configDir: string;
  /** Absolute `<configDir>/project.yaml`. */
  manifestPath: string;
  /** Whether `project.yaml` already exists. */
  exists: boolean;
}

/**
 * The config dir for a repo root: `.dispatch/` when it exists, else the legacy
 * `.claude-manager/` when THAT exists, else `.dispatch/` (so anything creating a
 * config authors the current name). Reads tolerate a pre-rename checkout; writes
 * only ever land in a dir that already exists, or in `.dispatch/`.
 */
export function configDirFor(root: string): string {
  for (const name of CONFIG_DIR_NAMES) {
    const dir = join(root, name);
    if (existsSync(dir)) return dir;
  }
  return join(root, CONFIG_DIR_NAME);
}

/**
 * {@link ProjectPaths} for a config dir the caller ALREADY knows, skipping the
 * walk-up entirely.
 *
 * The walk-up below can only ever find a config dir INSIDE a repo, which is the
 * right answer for the CLI (it starts from your cwd and has no other way to
 * know) and the wrong one for the server, whose projects may keep their config
 * outside the repo entirely — see `ProjectConfigLocationSchema`. Without this,
 * every manifest write from the server would walk up from `repoPath`, miss the
 * external dir, and helpfully create the `.dispatch/` in the working tree that
 * the project chose not to have.
 *
 * `root` stays explicit because it is NOT derivable from an external config dir:
 * the dir's parent is the install's `projects/` folder, not a checkout, and the
 * one thing `root` feeds — the synthesized `name:` of a fresh manifest — wants
 * the repo it describes.
 */
export function pathsForConfigDir(configDir: string, root: string): ProjectPaths {
  const manifestPath = join(configDir, MANIFEST_FILE);
  return { root, configDir, manifestPath, exists: existsSync(manifestPath) };
}

/**
 * Resolve the project whose config an invocation targets, by walking UP from
 * `startDir`. An existing config dir (either name) always wins; failing that, the
 * nearest `.git` marks the repo root (so `dispatch mcp add` from a nested package
 * dir still writes to the one config at the top). With neither marker anywhere up
 * the tree, `startDir` itself is the root — `dispatch mcp add` in a fresh
 * directory just creates the config there.
 */
export function resolveProjectPaths(startDir: string): ProjectPaths {
  const start = resolve(startDir);
  const { root: fsRoot } = parsePath(start);
  let gitRoot: string | null = null;

  for (let dir = start; ; dir = dirname(dir)) {
    if (CONFIG_DIR_NAMES.some((name) => existsSync(join(dir, name)))) return pathsFor(dir);
    if (!gitRoot && existsSync(join(dir, ".git"))) gitRoot = dir;
    if (dir === fsRoot) break;
  }
  return pathsFor(gitRoot ?? start);
}

function pathsFor(root: string): ProjectPaths {
  const configDir = configDirFor(root);
  const manifestPath = join(configDir, MANIFEST_FILE);
  return { root, configDir, manifestPath, exists: existsSync(manifestPath) };
}

/* --------------------------------------------------------------- reading */

/** A loaded manifest document plus where it came from. */
export interface LoadedManifest {
  paths: ProjectPaths;
  /** The live YAML document — edit this, then hand it to {@link saveManifest}. */
  doc: Document;
  /** False when the document was synthesized because no file existed yet. */
  existed: boolean;
}

/**
 * Load `project.yaml` as an editable document. When the file doesn't exist a
 * MINIMAL in-memory document is synthesized (`name: <repo dir name>`) so the
 * caller can add to it and save — first `dispatch mcp add` in a repo scaffolds the
 * config instead of erroring. Nothing is written until {@link saveManifest}.
 *
 * Takes either a directory to walk up from (the CLI, which only knows a cwd) or
 * an already-resolved {@link ProjectPaths} (the server, which knows the project
 * and therefore where its config dir actually is — see {@link pathsForConfigDir}).
 */
export async function loadManifest(
  target: string | ProjectPaths,
): Promise<LoadedManifest> {
  const resolved = typeof target === "string" ? resolveProjectPaths(target) : target;
  // Re-stat rather than trusting `resolved.exists`. On a caller-supplied
  // ProjectPaths that flag is a SNAPSHOT from whenever the paths were resolved,
  // and the server holds one for a whole session: the first `mcp_add` creates
  // the manifest, and every later call would still read `exists: false`,
  // synthesize an empty document, and save it OVER the file it just wrote.
  const paths: ProjectPaths = { ...resolved, exists: existsSync(resolved.manifestPath) };
  if (!paths.exists) {
    const doc = new Document({ name: basename(paths.root) });
    doc.commentBefore =
      " Dispatch project config — the committable source of truth for how\n" +
      " agents run on this repo. Edit MCP servers with `dispatch mcp`; see ./README.md.";
    return { paths, doc, existed: false };
  }

  const raw = await readFile(paths.manifestPath, "utf8");
  const doc = parseDocument(raw);
  if (doc.errors.length) {
    throw new CmError(
      `${paths.manifestPath} is not valid YAML: ${doc.errors[0]?.message ?? "parse error"}`,
    );
  }
  // A manifest that's already invalid would make every later edit fail validation
  // with a confusing message. Surface the real problem now, pointing at the file.
  const parsed = ProjectManifestSchema.safeParse(manifestValue(doc, paths.manifestPath));
  if (!parsed.success) {
    throw new CmError(
      `${paths.manifestPath} is not a valid project manifest:\n${formatZodIssues(parsed.error)}`,
    );
  }
  return { paths, doc, existed: true };
}

/**
 * What the document says. `ship: *.log` parses without an error and only fails
 * here, as an alias to an anchor nobody set: still the file's fault, and still
 * something its author can fix once told.
 */
function manifestValue(doc: Document, path: string): unknown {
  try {
    return doc.toJS() ?? {};
  } catch (err) {
    throw new CmError(`${path} is not valid YAML: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/* --------------------------------------------------------------- writing */

/**
 * Validate the edited document and write it atomically. Returns the manifest
 * path. Validation runs against the SAME schema the server's loader uses, so a
 * successful `dispatch` command guarantees the server can load the result.
 */
export async function saveManifest(loaded: LoadedManifest): Promise<string> {
  const parsed = ProjectManifestSchema.safeParse(loaded.doc.toJS() ?? {});
  if (!parsed.success) {
    throw new CmError(
      `Refusing to write an invalid manifest:\n${formatZodIssues(parsed.error)}`,
    );
  }
  const { manifestPath, configDir } = loaded.paths;
  await mkdir(configDir, { recursive: true });
  // tmp + rename: a crash mid-write leaves the previous config intact rather
  // than a half-written file that breaks every session in the project.
  const tmp = `${manifestPath}.${process.pid}.tmp`;
  // `flowCollectionPadding: false` because the emitter's default rewrites every
  // flow collection in the document — `ports: [4319]` comes back as
  // `ports: [ 4319 ]` — even when the edit was three keys away. The Document API
  // protects the comments and the key order; it does NOT protect nodes it
  // re-emits, and this is the one such reflow that hits real manifests.
  //
  // It matters more than it reads: this file is committed and reviewed, so an
  // edit that touches lines nobody changed puts noise in someone's diff. And the
  // MCP toggles now write it on a UI click, not just on an occasional
  // `dispatch mcp add`, so the churn compounds.
  //
  // `false` is a style choice, not fidelity — the emitter has one setting for
  // the whole document. It matches the unpadded form every manifest in this repo
  // is written in.
  await writeFile(
    tmp,
    loaded.doc.toString({ lineWidth: 0, flowCollectionPadding: false }),
    "utf8",
  );
  await rename(tmp, manifestPath);
  return manifestPath;
}

/** Render zod issues as `  path: message` lines. */
export function formatZodIssues(error: { issues: readonly { path: PropertyKey[]; message: string }[] }): string {
  return error.issues
    .map((i) => `  ${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`)
    .join("\n");
}

/* ------------------------------------------------------------ seq access */

/**
 * Get the document's `mcpServers` sequence node, creating an empty one when the
 * key is absent (`create`) or returning null when it isn't there. Throws when the
 * key exists but holds something other than a list, rather than clobbering it.
 */
export function mcpServersSeq(doc: Document, create: true): YAMLSeq;
export function mcpServersSeq(doc: Document, create?: false): YAMLSeq | null;
export function mcpServersSeq(doc: Document, create = false): YAMLSeq | null {
  const node = doc.get("mcpServers", true);
  if (node === undefined || node === null) {
    if (!create) return null;
    const seq = doc.createNode([]) as YAMLSeq;
    doc.set("mcpServers", seq);
    return seq;
  }
  if (!isSeq(node)) {
    throw new CmError(
      "`mcpServers` in project.yaml is not a list — fix it by hand before using `dispatch mcp`.",
    );
  }
  return node;
}

/**
 * Get the document's `mcpEnabled` map node, creating an empty one when the key
 * is absent (`create`) or returning null when it isn't there. Same contract as
 * {@link mcpServersSeq}, including refusing to clobber a key that holds
 * something else — a hand-written manifest is nobody's scratch space.
 */
export function mcpEnabledMap(doc: Document, create: true): YAMLMap;
export function mcpEnabledMap(doc: Document, create?: false): YAMLMap | null;
export function mcpEnabledMap(doc: Document, create = false): YAMLMap | null {
  const node = doc.get("mcpEnabled", true);
  if (node === undefined || node === null) {
    if (!create) return null;
    const map = doc.createNode({}) as YAMLMap;
    doc.set("mcpEnabled", map);
    return map;
  }
  if (!isMap(node)) {
    throw new CmError(
      "`mcpEnabled` in project.yaml is not a map of name → true/false — fix it by hand.",
    );
  }
  return node;
}

/** The plain-JS view of the manifest (for read-only listing). */
export function manifestJs(doc: Document): ProjectManifest | null {
  const parsed = ProjectManifestSchema.safeParse(doc.toJS() ?? {});
  return parsed.success ? parsed.data : null;
}

/* ------------------------------------------------------------ scaffolding */

/** A short README dropped next to a freshly scaffolded manifest. */
const CONFIG_README = `# .dispatch

This directory is the committable source of truth for how Dispatch runs agents on
this repo. It is read at startup and re-read live whenever a file here changes.

- \`project.yaml\` — the manifest: MCP servers, sub-apps, instructions, defaults.
- \`instructions/\` — markdown appended to every session's system prompt.
- \`agents/\` — custom agent definitions (\`*.md\` with frontmatter).
- \`modes/\` — permission/tool presets (\`*.yaml\`).
- \`skills/\` — skills materialized into sessions (\`<name>/SKILL.md\`).
- \`memory/\` — durable project memory.

## MCP servers

Add them with the CLI rather than hand-editing:

    dispatch mcp add <name> -- <command> [args...]      # stdio
    dispatch mcp add <name> --transport http --url <url>
    dispatch mcp list
    dispatch mcp remove <name>

Secrets belong in \`\${VAR}\` placeholders, which are expanded from the manager
process's environment when a session starts — so this file stays safe to commit.
`;

/**
 * Write a starter `README.md` alongside a newly created config dir. Best-effort
 * and never clobbers an existing file — it's a convenience, not a guarantee.
 */
export async function ensureConfigReadme(configDir: string): Promise<void> {
  const target = join(configDir, "README.md");
  if (existsSync(target)) return;
  try {
    await mkdir(configDir, { recursive: true });
    // Only seed the README for a genuinely fresh config dir; a repo that already
    // authored instructions/agents doesn't want our boilerplate dropped in.
    const entries = await readdir(configDir);
    if (entries.some((e) => e !== MANIFEST_FILE && !e.endsWith(".tmp"))) return;
    await writeFile(target, CONFIG_README, "utf8");
  } catch {
    /* best-effort */
  }
}
