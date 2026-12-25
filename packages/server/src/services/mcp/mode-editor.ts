/**
 * mode-editor — bind the three MODE scopes to one session, for the `mode_*`
 * tools.
 *
 * A mode is a named permission posture (`permissionMode`) with an optional
 * instruction overlay. It has three homes, and this is the one place that knows
 * all three:
 *
 *  - **project** — `.dispatch/modes/<id>.yaml`, committed with the repo and
 *    loaded by `ProjectConfigService`. The source of truth: it wins on an id
 *    collision, exactly as the broker's `resolveMode` says.
 *  - **global** — the `.data` store, which is what `GET /api/modes` and the
 *    Settings UI have always edited. NOT the shared config dir, unlike global
 *    skills and instructions: modes predate the authored-config split and the
 *    UI still reads them from the store, so writing them anywhere else would
 *    produce a mode the composer's picker can't see.
 *  - **builtin** — the fixed ids (`plan`, `auto`, `yolo`, …) the broker falls
 *    back to when nothing defines one. Listed so an agent can name them, never
 *    written: they have no file to write.
 *
 * Reads go to the DIRECTORY for project modes rather than the loaded config,
 * for the same reason `listProjectItems` does: the config is refreshed by a
 * debounced watcher, so a `mode_list` straight after a `mode_write` would not
 * show the mode it just created and invite a second write.
 *
 * `configPaths` must name the project's MAIN working copy, never a session
 * worktree — same rule, same reason, as `authoring-editor` and
 * `mcp-config-editor`: committed config edited in a throwaway tree is
 * discarded with it.
 */
import { join } from "node:path";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { isScalar, isSeq, parse as parseYaml, parseDocument, stringify as stringifyYaml } from "yaml";
import { loadManifest, type ProjectPaths } from "@dispatch/cli/core";
import {
  migrateToolList,
  BUILTIN_MODE_CONFIGS,
  isProtectedMode,
  DEFAULT_MODES_DIR,
  PermissionModeSchema,
  type ModeConfig,
  type ModePatch,
  type PermissionMode,
} from "@dispatch/shared";
import { slugifyConfigName } from "../project-config.js";
import { readFault } from "../../store/read-fault.js";

/**
 * Where a mode is defined. Ordered most-specific-first, which is lookup order.
 * `plugin` — an installed plugin's `contributes.modes` — sits above `builtin`
 * and below the two authored homes, mirroring the authored-guidance scopes.
 */
export const MODE_SCOPES = ["project", "global", "plugin", "builtin"] as const;
export type ModeScope = (typeof MODE_SCOPES)[number];

/** Scopes a write/delete may target — `builtin` has no file behind it; `plugin` files belong to the plugin. */
export type WritableModeScope = "project" | "global";

/** One mode, as the tools list and read it. */
export interface ModeRecord {
  id: string;
  name: string;
  scope: ModeScope;
  permissionMode: PermissionMode;
  description?: string;
  /**
   * The mode's tool gate. Carried through read AND write because a `mode_write`
   * is a REPLACE: without these an agent editing a mode's instructions would
   * silently strip the allow/deny lists that made it safe, and `mode_read`
   * would never have shown them to be preserved.
   */
  allowedTools?: string[];
  disallowedTools?: string[];
  /** Tools that skip the prompt in this mode, on top of the app's list. */
  autoAllowTools?: string[];
  instructions?: string;
  /** Absolute file for a project mode; absent for the other scopes. */
  path?: string;
  /** The contributing plugin's id, for `scope: "plugin"`. */
  plugin?: string;
}

/** The subset of the store the editor needs — `.data` modes are `global`. */
export interface ModeStore {
  listModes(): Promise<ModeConfig[]>;
  getMode(id: string): Promise<ModeConfig | null>;
  saveMode(mode: ModeConfig): Promise<ModeConfig>;
  deleteMode(id: string): Promise<void>;
}

export interface ModeEditorDeps {
  store: ModeStore;
  /** The project's resolved config dir, or null for a session with no project. */
  configPaths: ProjectPaths | null;
  /** The broker's built-in id → posture table (`BUILTIN_MODE_PERMISSION`). */
  builtin: Record<string, PermissionMode>;
  /** Enabled plugins' contributed modes (scope `plugin`). Absent → none. */
  pluginModes?: () => ModeConfig[];
}

/** The per-session mode binding the `mode_*` tools consume. */
export interface ManagerMcpModes {
  /** Whether this session has a project to write `.dispatch/modes/` into. */
  hasProject: boolean;
  /** Every mode across every scope, most-specific scope first. */
  list(): Promise<ModeRecord[]>;
  /** One mode. Without `scope`, the copy actually in effect for that id. */
  read(id: string, scope?: ModeScope): Promise<ModeRecord | null>;
  write(input: {
    scope: WritableModeScope;
    name: string;
    permissionMode: PermissionMode;
    description?: string;
    allowedTools?: string[];
    disallowedTools?: string[];
    autoAllowTools?: string[];
    instructions?: string;
  }): Promise<ModeRecord>;
  remove(id: string, scope: WritableModeScope): Promise<boolean>;
}

/** The id a mode name becomes — the same slug the config loader derives. */
export function modeIdFor(name: string): string {
  return slugifyConfigName(name);
}

/** Build the per-session mode binding. */
export function createModeEditor(deps: ModeEditorDeps): ManagerMcpModes {
  const { store, configPaths, builtin } = deps;

  const pluginModes = (): ModeRecord[] =>
    (deps.pluginModes?.() ?? []).map((m) => ({ ...fromStore(m), scope: "plugin" as const, plugin: m.pluginId }));

  const projectModes = async (): Promise<ModeRecord[]> => {
    if (!configPaths) return [];
    const dir = await modesDir(configPaths);
    return readModesDir(dir);
  };

  const globalModes = async (): Promise<ModeRecord[]> =>
    (await store.listModes().catch(readFault("mode list", {}, [] as ModeConfig[])))
      // A `.data` row can carry a project scope from an older writer; those
      // are not this editor's to report as "global", and the config dir is
      // the source of truth for project modes anyway.
      .filter((m) => m.scope !== "project")
      .map((m) => fromStore(m));

  // A built-in is usually nothing but an id and a posture. The few that are a
  // full record (`global`) carry a name, a description and tool gating, and
  // must report those — an agent asking `mode_read("global")` to find out what
  // it is allowed to do should not be told only "permissionMode: default".
  const builtinModes = (): ModeRecord[] =>
    Object.entries(builtin).map(([id, permissionMode]) => {
      const full = BUILTIN_MODE_CONFIGS[id];
      return {
        id,
        name: full?.name ?? id,
        scope: "builtin" as const,
        permissionMode,
        ...(full?.description ? { description: full.description } : {}),
        ...(full?.allowedTools ? { allowedTools: [...full.allowedTools] } : {}),
        ...(full?.disallowedTools ? { disallowedTools: [...full.disallowedTools] } : {}),
        ...(full?.autoAllowTools ? { autoAllowTools: [...full.autoAllowTools] } : {}),
        ...(full?.instructions ? { instructions: full.instructions } : {}),
      };
    });

  return {
    hasProject: Boolean(configPaths),

    async list() {
      // A PROTECTED id is reported ONLY as its built-in self, whatever files
      // happen to exist. The broker resolves those from the built-in record
      // before it looks at either authored layer, so listing an authored copy
      // as "the project mode in effect" would be the catalogue stating a
      // policy that is not the one being enforced — and for a mode that is a
      // security boundary, a catalogue nobody can trust is worse than none.
      const authored = [...(await projectModes()), ...(await globalModes()), ...pluginModes()].filter(
        (m) => !isProtectedMode(m.id),
      );
      return [...authored, ...builtinModes()];
    },

    async read(id, scope) {
      if (isProtectedMode(id)) {
        return builtinModes().find((m) => m.id === id) ?? null;
      }
      const order: ModeScope[] = scope ? [scope] : [...MODE_SCOPES];
      for (const s of order) {
        const pool =
          s === "project"
            ? await projectModes()
            : s === "global"
              ? await globalModes()
              : s === "plugin"
                ? pluginModes()
                : builtinModes();
        const found = pool.find((m) => m.id === id);
        if (found) return found;
      }
      return null;
    },

    async write({
      scope,
      name,
      permissionMode,
      description,
      allowedTools,
      disallowedTools,
      autoAllowTools,
      instructions,
    }) {
      const id = modeIdFor(name);
      if (!id) throw new Error(`"${name}" leaves nothing to make a mode id from.`);
      // Writing one would produce a file that is never read — the broker
      // resolves protected ids from the built-in record — so the write has to
      // fail rather than succeed into a lie.
      if (isProtectedMode(id)) {
        throw new Error(
          `"${id}" is a built-in posture and cannot be redefined. It is what makes a ` +
            "project-less chat safe, so a project or store copy would be a policy nobody " +
            "enforces. Pick another name.",
        );
      }
      if (scope === "project") {
        if (!configPaths) throw new Error("this session has no project to write a mode into");
        const dir = await modesDir(configPaths);
        await mkdir(dir, { recursive: true });
        // A REPLACE has to leave exactly one file for the id. The loader takes
        // either extension, so a hand-authored `<id>.yml` must be overwritten in
        // place rather than joined by a fresh `<id>.yaml` — two files for one
        // id is a `duplicate mode id` config error on every reload, with the
        // alphabetical loser silently ignored.
        const yml = join(dir, `${id}.yml`);
        // The id comes from the `name:` inside, so a mode's file can be called
        // anything. Writing `<id>.yaml` beside a hand-named one is the same two
        // files for one id, and which one is enforced is then alphabetical. And
        // an `<id>.yaml` can be some OTHER mode's: writing there erased it, and
        // chats on it went on with nothing blocked.
        const own = await modeFilesFor(dir, id);
        const path = own[0] ?? freeModeFile(dir, id);
        if (path !== yml && own.includes(yml)) await rm(yml, { force: true });
        // Key order is the order a human reads the file in: what it's called,
        // when to use it, what it permits, then the overlay.
        const doc: Record<string, unknown> = { name };
        if (description) doc.description = description;
        doc.permissionMode = permissionMode;
        if (allowedTools) doc.allowedTools = allowedTools;
        if (disallowedTools) doc.disallowedTools = disallowedTools;
        if (autoAllowTools) doc.autoAllowTools = autoAllowTools;
        if (instructions) doc.instructions = instructions;
        await writeFile(path, stringifyYaml(doc), "utf8");
        return {
          id,
          name,
          scope,
          permissionMode,
          description,
          allowedTools,
          disallowedTools,
          autoAllowTools,
          instructions,
          path,
        };
      }
      const saved = await store.saveMode({
        id,
        name,
        description,
        permissionMode,
        allowedTools,
        disallowedTools,
        autoAllowTools,
        instructions,
        scope: "global",
      });
      return fromStore(saved);
    },

    async remove(id, scope) {
      if (isProtectedMode(id)) return false;
      if (scope === "project") {
        if (!configPaths) throw new Error("this session has no project to delete a mode from");
        const dir = await modesDir(configPaths);
        // Either extension: the loader accepts both, so a hand-authored `.yml`
        // is a real mode this must be able to remove. And whatever file holds
        // the id, which need not be named after it.
        const own = await modeFilesFor(dir, id);
        const byName = [join(dir, `${id}.yaml`), join(dir, `${id}.yml`)];
        for (const path of own.filter((p, i) => i === 0 || byName.includes(p))) await rm(path, { force: true });
        return own.length > 0;
      }
      const existing = await store.getMode(id).catch(readFault("mode", { modeId: id }));
      if (!existing || existing.scope === "project") return false;
      await store.deleteMode(id);
      return true;
    },
  };
}

/* ----------------------------------------------------------------- helpers */

function fromStore(m: ModeConfig): ModeRecord {
  return {
    id: m.id,
    name: m.name,
    scope: "global",
    permissionMode: m.permissionMode,
    description: m.description,
    allowedTools: m.allowedTools,
    disallowedTools: m.disallowedTools,
    autoAllowTools: m.autoAllowTools,
    instructions: m.instructions,
  };
}

/** The file the loader takes this id from, or undefined. */
async function modeFile(dir: string, id: string): Promise<string | undefined> {
  return (await readModesDir(dir)).find((m) => m.id === id)?.path;
}

/**
 * Every file that is this id's, the one the loader takes first. Includes files
 * the loader skips (a typo in `permissionMode`), which are still someone's
 * rules. One that can't be parsed says nothing, so it goes by its filename.
 */
async function modeFilesFor(dir: string, id: string): Promise<string[]> {
  const out: string[] = [];
  for (const file of await yamlFiles(dir)) {
    let name: unknown;
    try {
      name = (parseYaml(await readFile(join(dir, file), "utf8")) as Record<string, unknown> | null)?.name;
    } catch {
      /* by its filename */
    }
    if (slugifyConfigName(typeof name === "string" && name.trim() ? name : file.replace(/\.ya?ml$/i, "")) === id) {
      out.push(join(dir, file));
    }
  }
  const loaded = await modeFile(dir, id);
  return loaded ? [loaded, ...out.filter((p) => p !== loaded)] : out;
}

/** {@link modeFilesFor} for a project's config: whether an id is free to create. */
export async function projectModeFiles(paths: ProjectPaths, id: string): Promise<string[]> {
  return modeFilesFor(await modesDir(paths), id);
}

function freeModeFile(dir: string, id: string): string {
  let path = join(dir, `${id}.yaml`);
  for (let n = 2; existsSync(path); n++) path = join(dir, `${id}-${n}.yaml`);
  return path;
}

/**
 * Change some fields of one project mode, in place. False when there is no such
 * mode.
 *
 * Not `write`, which replaces the file: a person's edit to one list has no
 * business dropping the comments explaining the others, or a key this version
 * doesn't know. Only what the patch names is touched, and within a list only
 * the entries that came or went.
 */
export async function updateModeFile(paths: ProjectPaths, id: string, patch: ModePatch): Promise<boolean> {
  const path = await modeFile(await modesDir(paths), id);
  if (!path) return false;
  const raw = await readFile(path, "utf8");
  const doc = parseDocument(raw.replace(/\r\n/g, "\n"));
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const current = doc.get(key, true);
    if (value === null) doc.delete(key);
    else if (Array.isArray(value) && isSeq(current) && value.length > 0) {
      const nameOf = (item: unknown) => String(isScalar(item) ? item.value : item);
      current.items = current.items.filter((item) => value.includes(nameOf(item)));
      const kept = current.items.map(nameOf);
      for (const tool of value) if (!kept.includes(tool)) current.items.push(doc.createNode(tool));
    } else doc.set(key, value);
  }
  const text = doc.toString({ lineWidth: 0 });
  await writeFile(path, raw.includes("\r\n") ? text.replace(/\n/g, "\r\n") : text, "utf8");
  return true;
}

/** `<configDir>/<modes:>` — honouring the manifest's dir override. */
async function modesDir(paths: ProjectPaths): Promise<string> {
  const loaded = await loadManifest(paths);
  const v = loaded.doc.get("modes");
  return join(paths.configDir, typeof v === "string" && v.trim() ? v.trim() : DEFAULT_MODES_DIR);
}

async function yamlFiles(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((e) => e.isFile() && /\.ya?ml$/i.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Every mode in one directory. A near-twin of `ProjectConfigService.loadModes`,
 * kept separate for the same reason `readSkillsDir` is separate from
 * `loadSkills`: that one's job is also to REPORT each malformed file into the
 * project's config-errors list. Here a bad file is one fewer mode.
 */
export async function readModesDir(dir: string): Promise<ModeRecord[]> {
  const out: ModeRecord[] = [];
  const seen = new Set<string>();
  for (const file of await yamlFiles(dir)) {
    try {
      const data = (parseYaml(await readFile(join(dir, file), "utf8")) ?? {}) as Record<
        string,
        unknown
      >;
      const name =
        typeof data.name === "string" && data.name.trim() ? data.name : file.replace(/\.ya?ml$/i, "");
      const id = slugifyConfigName(name);
      const perm = PermissionModeSchema.safeParse(data.permissionMode);
      if (!id || !perm.success || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        name,
        scope: "project",
        permissionMode: perm.data,
        description: typeof data.description === "string" ? data.description.trim() || undefined : undefined,
        allowedTools: toolList(data.allowedTools),
        disallowedTools: toolList(data.disallowedTools),
        autoAllowTools: toolList(data.autoAllowTools),
        instructions:
          typeof data.instructions === "string" ? data.instructions.trim() || undefined : undefined,
        path: join(dir, file),
      });
    } catch {
      /* skip */
    }
  }
  return out;
}

/**
 * A YAML tool list, kept only when it really is a list of strings — and run
 * through the manager-server rename, exactly as the broker-facing loader does
 * (`project-config.ts`'s `toToolList`).
 *
 * Without the migration this surface and the broker disagree about the same
 * file: a mode carrying a pre-split tool name would be ENFORCED under the
 * current `mcp__dispatch-workspace__worktree` and REPORTED under the retired
 * one, and `mode_write` would faithfully write the stale name back. A
 * catalogue that describes a different policy from the one in force is the
 * failure this editor has already been corrected for twice.
 *
 * The retired name is deliberately not spelled here. `tools/verify/
 * no-stale-tool-names.mjs` fails the build on any occurrence of it anywhere —
 * prose included, with no exemptions — so that the rename cannot rot back in
 * through a comment. `migrateToolList` in `@dispatch/shared` is where the
 * actual before/after names live.
 */
function toolList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((e): e is string => typeof e === "string" && e.trim().length > 0);
  // `[]` is preserved: a defined-but-empty allowlist permits nothing, which is
  // a real policy. Only a non-array is "unset".
  return out.length ? migrateToolList(out).tools : [];
}
