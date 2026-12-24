/**
 * authored-config — reading and WRITING the instructions and skills a session
 * is given, across the three scopes defined in `@dispatch/shared/authoring`.
 *
 * Two things live here because they are the same problem seen from both ends:
 *
 *  1. **The APP-LEVEL halves of the pipeline.** A project's `.dispatch/` is
 *     already loaded by `ProjectConfigService`; this adds the two scopes it has
 *     no business knowing about — `shipped` (committed in the Dispatch repo,
 *     delivered by upgrade) and `global` (this machine's shared config dir,
 *     applying to every project on it). The broker merges all three.
 *
 *  2. **The WRITE surface** behind `mcp__dispatch-config__*`. Authoring a skill
 *     used to mean hand-placing `.dispatch/skills/<name>/SKILL.md`; authoring an
 *     instruction ALSO meant hand-editing `project.yaml`, because an instruction
 *     file is inert until the manifest lists it. That second step is the one
 *     everybody forgets, so `write()` does it — see {@link registerInstruction}.
 *
 * WHY `shipped` skills are already handled elsewhere: `bundled-skills.ts` got
 * there first and the broker already calls it. It is left as the shipped-SKILLS
 * reader and re-exported through here, so there is still exactly one function
 * that answers "what skills does Dispatch itself ship". Shipped INSTRUCTIONS are
 * new and read here.
 *
 * Everything is best-effort on the READ paths — a malformed skill or an
 * unreadable dir yields fewer items, never a failed session launch. WRITE paths
 * throw with a real reason, because the caller is a tool that has to report it.
 */
import { join, dirname, resolve, basename } from "node:path";
import { readdir, readFile, writeFile, mkdir, rm, cp, copyFile } from "node:fs/promises";
import { stringify as stringifyYaml } from "yaml";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  HttpError,
  SkillConfigSchema,
  AUTHORED_NAME_RE,
  isWritableScope,
  type AuthoredItem,
  type AuthoredKind,
  type AuthoredScope,
  type SkillConfig,
} from "@dispatch/shared";
import { parseFrontmatter } from "./project-config.js";
import { bundledSkills } from "./bundled-skills.js";

/** Dir name (under the server package root) holding shipped instructions. */
const SHIPPED_INSTRUCTIONS_DIR = "instructions";

/** Sub-dirs of the user-global root. */
export const GLOBAL_SKILLS_DIR = "skills";
export const GLOBAL_INSTRUCTIONS_DIR = "instructions";

/* ------------------------------------------------------------------ shared */

/** First non-blank, non-heading line of a markdown body — an instruction's blurb. */
function summarize(text: string): string | undefined {
  for (const raw of text.split("\n")) {
    const line = raw.trim().replace(/^#+\s*/, "").trim();
    if (line) return line.length > 160 ? `${line.slice(0, 157)}…` : line;
  }
  return undefined;
}

/**
 * Locate a directory that sits at the SERVER PACKAGE ROOT, from this module's
 * location — which differs between `tsx src/…` in dev (→ `src/services/`) and
 * `node dist/…` in production (→ `dist/services/`). Same walk-up as
 * `bundled-skills.ts` uses, and for the same reason: encoding either layout
 * makes one of the two silently find nothing.
 */
function findPackageDir(name: string): string | null {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/* ------------------------------------------------------------------ skills */

/**
 * Every skill in one directory, in both supported layouts (`<dir>/SKILL.md` and
 * a flat `<name>.md`). A near-twin of `ProjectConfigService.loadSkills`, kept
 * separate rather than shared because that one's job is also to REPORT each
 * malformed skill into the project's config-errors list, which the app-level
 * scopes have nowhere to show. Here a bad skill is simply skipped.
 */
export function readSkillsDir(dir: string): SkillConfig[] {
  if (!existsSync(dir)) return [];
  let entries: { name: string; isDir: boolean; isFile: boolean }[];
  try {
    // Sync on purpose: this feeds `buildOptions`, which is already on the hot
    // path of starting a turn, and these dirs hold a handful of files.
    entries = readdirSync(dir, { withFileTypes: true }).map((e) => ({
      name: e.name,
      isDir: e.isDirectory(),
      isFile: e.isFile(),
    }));
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const out: SkillConfig[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const src = entry.isDir
      ? { path: join(dir, entry.name, "SKILL.md"), skillDir: entry.name, layout: "dir" as const }
      : entry.isFile && entry.name.toLowerCase().endsWith(".md")
        ? {
            path: join(dir, entry.name),
            skillDir: entry.name.replace(/\.md$/i, ""),
            layout: "flat" as const,
          }
        : null;
    if (!src || !existsSync(src.path) || seen.has(src.skillDir)) continue;
    try {
      const { data } = parseFrontmatter(readFileSync(src.path, "utf8"));
      const name =
        typeof data.name === "string" && data.name.trim() ? data.name.trim() : src.skillDir;
      const parsed = SkillConfigSchema.safeParse({
        id: src.skillDir,
        name,
        description:
          typeof data.description === "string" ? data.description.trim() || undefined : undefined,
        dir: src.skillDir,
        path: src.path,
        layout: src.layout,
      });
      if (!parsed.success) continue;
      seen.add(src.skillDir);
      out.push(parsed.data);
    } catch {
      /* an unreadable skill is one fewer skill, never a failed launch */
    }
  }
  return out;
}

/* ------------------------------------------------------------ instructions */

/** One instruction file read off disk. */
export interface InstructionFile {
  name: string;
  path: string;
  text: string;
  description?: string;
}

/**
 * `README.md` documents the directory for a human; it is not guidance for the
 * model. Skipped by name rather than by a convention nobody would discover,
 * because a config dir without a README is a config dir nobody can author into
 * — and paying for that README on every turn of every session is absurd.
 */
const NOT_AN_INSTRUCTION = new Set(["readme.md"]);

/** Every `*.md` instruction in a directory, name-sorted so injection order is stable. */
export async function readInstructionsDir(dir: string): Promise<InstructionFile[]> {
  if (!existsSync(dir)) return [];
  let names: string[];
  try {
    names = (await readdir(dir, { withFileTypes: true }))
      .filter(
        (e) =>
          e.isFile() &&
          e.name.toLowerCase().endsWith(".md") &&
          !NOT_AN_INSTRUCTION.has(e.name.toLowerCase()),
      )
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
  const out: InstructionFile[] = [];
  for (const file of names) {
    try {
      const text = (await readFile(join(dir, file), "utf8")).replace(/\r\n/g, "\n").trimEnd();
      if (!text) continue;
      const name = file.replace(/\.md$/i, "");
      out.push({ name, path: join(dir, file), text, description: summarize(text) });
    } catch {
      /* skip */
    }
  }
  return out;
}

/* ------------------------------------------------------------------ service */

export interface AuthoredConfigOptions {
  /**
   * The user-global root — `<configDir>/global`. Its `skills/` and
   * `instructions/` sub-dirs apply to EVERY project on this machine. Lives in
   * the CONFIG root rather than `.data` deliberately: config is shared by the
   * stable and dev instances and is never replaced by an upgrade, which is
   * exactly the lifetime "my own house style" wants.
   */
  globalRoot: string;
  /** The `plugin` scope's source, when known at construction (tests). */
  plugins?: PluginContributionSource;
}

/**
 * What the plugin host supplies for the `plugin` scope — the enabled plugins'
 * contribution files, each tagged with the plugin it came from. Declared here
 * (and implemented by `PluginService`) so this module depends on nothing in
 * `plugins/`, which depends on it.
 */
export interface PluginContributionSource {
  skills(): Array<{ pluginId: string; skill: SkillConfig }>;
  instructions(): Array<{ pluginId: string; file: InstructionFile }>;
  personas(): Array<{ pluginId: string; file: InstructionFile }>;
}

/**
 * The app-level (non-project) half of authored guidance, plus the write surface
 * the config tools drive. Project-scope writes are delegated in by the caller —
 * see {@link ProjectAuthoringTarget} — so this service never needs to know how a
 * project's config dir is discovered.
 */
export class AuthoredConfigService {
  private readonly globalRoot: string;
  /** Memoized shipped instructions — a published payload can't change under us. */
  private shippedInstructions: InstructionFile[] | null = null;
  /**
   * The `plugin` scope's source. Set AFTER construction (`setPluginSource`)
   * because the plugin host is built last in the container — it adapts over
   * the services this one is among. Absent means no plugins contribute, which
   * is exactly what every install did before the scope existed.
   */
  private plugins: PluginContributionSource | undefined;

  constructor(opts: AuthoredConfigOptions) {
    this.globalRoot = opts.globalRoot;
    this.plugins = opts.plugins;
  }

  /** Wire the plugin host in. See {@link AuthoredConfigService.plugins}. */
  setPluginSource(source: PluginContributionSource | undefined): void {
    this.plugins = source;
  }

  globalSkillsDir(): string {
    return join(this.globalRoot, GLOBAL_SKILLS_DIR);
  }
  globalInstructionsDir(): string {
    return join(this.globalRoot, GLOBAL_INSTRUCTIONS_DIR);
  }

  /** Skills every enabled plugin contributes, in plugin-id order. */
  pluginSkills(): SkillConfig[] {
    return (this.plugins?.skills() ?? []).map((s) => s.skill);
  }

  /**
   * App-level skills in MATERIALIZATION ORDER — global, then plugin, then
   * shipped, so an operator's own `code-review` skill quietly wins over a
   * plugin's, which wins over a shipped one of the same name (materialization
   * skips a target that already exists). The caller puts project skills ahead
   * of all three.
   */
  appSkills(): SkillConfig[] {
    return [...readSkillsDir(this.globalSkillsDir()), ...this.pluginSkills(), ...bundledSkills()];
  }

  /** Shipped instructions — `packages/server/instructions/*.md`, memoized. */
  async shipped(): Promise<InstructionFile[]> {
    if (this.shippedInstructions) return this.shippedInstructions;
    const dir = findPackageDir(SHIPPED_INSTRUCTIONS_DIR);
    this.shippedInstructions = dir ? await readInstructionsDir(dir) : [];
    return this.shippedInstructions;
  }

  /** Reset the shipped memo (tests only). */
  resetCache(): void {
    this.shippedInstructions = null;
  }

  /**
   * The app-level system-prompt append: shipped instructions first, then every
   * enabled plugin's, then global. Null when there are none, so an untouched
   * install injects nothing.
   *
   * Broadest-first is the whole point — the project's own instructions are
   * appended AFTER this block by the broker, so the most specific guidance is
   * the last thing the model reads.
   */
  async buildInjection(): Promise<string | null> {
    const sections = [
      ...(await this.shipped()),
      ...(this.plugins?.instructions() ?? []).map((p) => p.file),
      ...(await readInstructionsDir(this.globalInstructionsDir())),
    ];
    const text = sections
      .map((s) => s.text)
      .filter(Boolean)
      .join("\n\n");
    if (!text.trim()) return null;
    return [
      "## Global instructions",
      "_Apply to every project on this machine (Dispatch-shipped + plugin-contributed + operator-authored)._",
      "",
      text.length > MAX_GLOBAL_INJECTION_CHARS
        ? `${text.slice(0, MAX_GLOBAL_INJECTION_CHARS)}\n\n… (global instructions truncated)`
        : text,
    ].join("\n");
  }

  /** Ids of the app-level instruction files riding along, for the usage ledger. */
  async listInjected(): Promise<string[]> {
    const shipped = (await this.shipped()).map((i) => `shipped:${i.name}`);
    const plugin = (this.plugins?.instructions() ?? []).map((p) => `plugin:${p.pluginId}:${p.file.name}`);
    const global = (await readInstructionsDir(this.globalInstructionsDir())).map(
      (i) => `global:${i.name}`,
    );
    return [...shipped, ...plugin, ...global];
  }

  /* ------------------------------------------------------------- listing */

  /**
   * Every app-level item of a kind, broadest scope first: `shipped`, then
   * `plugin`, then `global`. That order is load-bearing for `listPersonas`,
   * which replaces by id as it walks the list so the most specific definition
   * is the one left standing.
   */
  async list(kind: AuthoredKind): Promise<AuthoredItem[]> {
    if (kind === "persona") {
      const shipped = findPackageDir("personas");
      return [
        ...(shipped ? await readInstructionsDir(shipped) : []).map((f) => ({
          ...toInstructionItem(f, "shipped"), kind: "persona" as const,
        })),
        ...(this.plugins?.personas() ?? []).map((p) => ({
          ...toInstructionItem(p.file, "plugin"), kind: "persona" as const, plugin: p.pluginId,
        })),
        ...(await readInstructionsDir(join(this.globalRoot, "personas"))).map((f) => ({
          ...toInstructionItem(f, "global"), kind: "persona" as const,
        })),
      ];
    }
    if (kind === "skill") {
      return [
        ...bundledSkills().map((s) => toSkillItem(s, "shipped")),
        ...(this.plugins?.skills() ?? []).map((p) => ({ ...toSkillItem(p.skill, "plugin"), plugin: p.pluginId })),
        ...readSkillsDir(this.globalSkillsDir()).map((s) => toSkillItem(s, "global")),
      ];
    }
    return [
      ...(await this.shipped()).map((i) => toInstructionItem(i, "shipped")),
      ...(this.plugins?.instructions() ?? []).map((p) => ({
        ...toInstructionItem(p.file, "plugin"), plugin: p.pluginId,
      })),
      ...(await readInstructionsDir(this.globalInstructionsDir())).map((i) =>
        toInstructionItem(i, "global"),
      ),
    ];
  }

  /* --------------------------------------------------------------- write */

  /** Create/overwrite a user-global item. Returns the file written. */
  async write(kind: AuthoredKind, name: string, body: string, description?: string): Promise<string> {
    name = assertName(name);
    if (kind === "skill") {
      const dir = join(this.globalSkillsDir(), name);
      await mkdir(dir, { recursive: true });
      const path = join(dir, "SKILL.md");
      await writeFile(path, renderSkill(name, description, body, await existingFrontmatter(path)), "utf8");
      return path;
    }
    const dir = kind === "persona" ? join(this.globalRoot, "personas") : this.globalInstructionsDir();
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${name}.md`);
    await writeFile(path, `${body.trimEnd()}\n`, "utf8");
    return path;
  }

  /**
   * Copy a shipped/plugin item into the global scope under the same name — the
   * Settings page's "Customize". A COPY, not a write of the body: a shipped
   * skill like `mcp-setup` is a directory whose SKILL.md cites
   * `references/*.md`, and the skill materializer ships the whole directory. A
   * global override rebuilt from SKILL.md alone would shadow the original by
   * name and leave the model following links to files that no longer exist.
   *
   * Refuses when a global copy already exists: that copy may hold edits, and
   * "customize" silently resetting it to upstream is how they'd be lost.
   */
  async customize(kind: AuthoredKind, name: string, sourcePath: string): Promise<string> {
    name = assertName(name);
    if ((await this.list(kind)).some((i) => i.scope === "global" && i.name === name)) {
      throw new AuthoredConflictError(`A global ${kind} named "${name}" already exists — edit that one instead.`);
    }
    if (kind === "skill") {
      const target = join(this.globalSkillsDir(), name);
      // A flat `skills/<name>.md` has no directory of its own — its dirname is
      // the whole skills dir, which must never be copied wholesale.
      if (basename(sourcePath).toLowerCase() === "skill.md") {
        await cp(dirname(sourcePath), target, { recursive: true });
      } else {
        await mkdir(target, { recursive: true });
        await copyFile(sourcePath, join(target, "SKILL.md"));
      }
      return join(target, "SKILL.md");
    }
    const dir = kind === "persona" ? join(this.globalRoot, "personas") : this.globalInstructionsDir();
    await mkdir(dir, { recursive: true });
    const target = join(dir, `${name}.md`);
    await copyFile(sourcePath, target);
    return target;
  }

  /**
   * Remove a user-global item. False when it wasn't there.
   *
   * EVERY layout that exists is removed, not the first one found. A skill can
   * legally be `skills/<name>/SKILL.md` OR a flat `skills/<name>.md`, and both
   * can exist at once — `write()` always creates the directory form, so one
   * `config_write` over a hand-authored flat file produces the pair.
   * `readSkillsDir` dedupes them (the directory sorts first and wins), so reads
   * look right; a first-match delete would then report success, leave the flat
   * file behind, and the `/` menu would keep offering the OLD body under the
   * same name with nothing anywhere reporting a problem.
   */
  async remove(kind: AuthoredKind, name: string): Promise<boolean> {
    name = assertName(name);
    const targets =
      kind === "skill"
        ? [join(this.globalSkillsDir(), name), join(this.globalSkillsDir(), `${name}.md`)]
        : [join(kind === "persona" ? join(this.globalRoot, "personas") : this.globalInstructionsDir(), `${name}.md`)];
    let removed = false;
    for (const target of targets) {
      if (!existsSync(target)) continue;
      await rm(target, { recursive: true, force: true });
      removed = true;
    }
    return removed;
  }
}

/** Cap on the app-level append, mirroring the project one so neither can run away. */
export const MAX_GLOBAL_INJECTION_CHARS = 16_000;

/* ----------------------------------------------------------------- helpers */

function toSkillItem(skill: SkillConfig, scope: AuthoredScope): AuthoredItem {
  return {
    kind: "skill",
    scope,
    name: skill.dir,
    description: skill.description,
    path: skill.path,
    writable: isWritableScope(scope),
    active: true,
  };
}

function toInstructionItem(
  file: InstructionFile,
  scope: AuthoredScope,
  active = true,
): AuthoredItem {
  return {
    kind: "instruction",
    scope,
    name: file.name,
    description: file.description,
    path: file.path,
    writable: isWritableScope(scope),
    active,
  };
}

export { toSkillItem, toInstructionItem };

/** A name nothing can be written under. A 400, in words that say what one looks like. */
class AuthoredNameError extends HttpError {
  constructor(name: string) {
    super(
      400,
      `"${name}" is not a valid name — use lowercase letters, digits and dashes ` +
        "(starting with a letter or digit), up to 64 characters.",
    );
  }
}

/** Reject a name that would escape its directory or produce an untypable command. */
export function assertName(name: string): string {
  if (!AUTHORED_NAME_RE.test(name)) throw new AuthoredNameError(name);
  // A no-op for anything the regex admits. Returned (and used by the writers)
  // because CodeQL's js/path-injection accepts `basename` as a barrier but not
  // a regex test — the Settings page's HTTP route made these paths
  // request-derived and red-gated the PR on it. Same reasoning as
  // `assertEntityId` in store/index.ts.
  return basename(name);
}

/**
 * A SKILL.md with the frontmatter the SDK requires.
 *
 * `name` and `description` are not decoration: skill discovery reads the
 * description to decide whether to surface the skill at all, so a skill written
 * without one is a skill the model never reaches for.
 */
export function renderSkill(
  name: string,
  description: string | undefined,
  body: string,
  /** Frontmatter keys to carry over from the file being replaced (allowed-tools,
   *  model, …). `name`/`description` here are ignored — the arguments win. */
  extra?: Record<string, unknown>,
): string {
  const desc = (description ?? "").replace(/\r?\n/g, " ").trim();
  const rest = Object.fromEntries(
    Object.entries(extra ?? {}).filter(([k]) => k !== "name" && k !== "description"),
  );
  const carried = Object.keys(rest).length ? stringifyYaml(rest).trimEnd().split("\n") : [];
  const front = ["---", `name: ${name}`, `description: ${desc || name}`, ...carried, "---", ""];
  return `${front.join("\n")}\n${body.trim()}\n`;
}

/** A write/customize that would clobber an existing item — a 409, not a 400. */
export class AuthoredConflictError extends HttpError {
  constructor(message: string) {
    super(409, message);
  }
}

/**
 * The frontmatter of a skill file about to be overwritten, so a save from an
 * editor that only knows `description` + body doesn't silently strip the keys
 * it never showed (`allowed-tools`, `model`, …). Empty when there is no file or
 * its frontmatter doesn't parse.
 */
async function existingFrontmatter(path: string): Promise<Record<string, unknown>> {
  try {
    return parseFrontmatter(await readFile(path, "utf8")).data;
  } catch {
    return {};
  }
}

/** Last path segment, tolerant of either separator. */
export function baseName(path: string): string {
  return basename(path.replace(/\\/g, "/"));
}
