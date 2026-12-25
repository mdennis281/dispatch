/**
 * Modes as a person edits them: every definition with where it lives, and
 * writes that touch the copy the person was looking at and only the fields they
 * changed.
 *
 * `PUT /api/modes/:id` used to merge over the STORE's row whatever the mode
 * was. A project's mode has no row, so saving one from the Agents & modes
 * dialog wrote a new row holding only what the dialog sent: no blocked tools,
 * no restriction. The project's file still won, so the edit appeared to do
 * nothing; the row waited, and became the mode if the file was ever removed.
 */
import { basename } from "node:path";
import { nanoid } from "nanoid";
import {
  BUILTIN_MODE_CONFIGS,
  BUILTIN_MODE_PERMISSION,
  onlyListEntryFault,
  HttpError,
  isProtectedMode,
  realProjects,
  type ModeCatalogEntry,
  type ModeConfig,
  type ModeEdit,
  type ModePatch,
  type Project,
} from "@dispatch/shared";
import type { Store } from "../store/index.js";
import { KeyedMutex } from "../store/fsq.js";
import type { ProjectPaths } from "@dispatch/cli/core";
import { configPathsFor, resolveConfigDir } from "./config-location.js";
import { createModeEditor, modeIdFor, projectModeFiles, updateModeFile, type ManagerMcpModes } from "./mcp/mode-editor.js";
import type { ProjectConfigService } from "./project-config.js";

export class ModeError extends HttpError {}

export interface ModeCatalogDeps {
  store: Pick<Store, "listModes" | "getMode" | "saveMode" | "deleteMode" | "listProjects" | "projectOrNull" | "projectConfigDir">;
  projectConfig: Pick<ProjectConfigService, "getConfig" | "reload">;
  pluginModes: () => ModeConfig[];
}

/** Why a write to a protected id fails — the same answer the MCP editor gives. */
export function reservedMode(id: string): string {
  return (
    `"${id}" is a built-in posture and cannot be created, edited or deleted. The broker ` +
    "resolves it from the built-in record, so a stored copy would be a policy nobody enforces."
  );
}

export class ModeCatalog {
  /** One mode at a time: two edits to different fields must both survive the read-merge-write. */
  private readonly mutex = new KeyedMutex();

  constructor(private readonly deps: ModeCatalogDeps) {}

  /**
   * Every definition, most specific first; `modeInEffect` picks one for a
   * chat. Project modes come from the LOADED config and not from disk, because
   * the loaded one is what is being enforced.
   */
  async list(): Promise<ModeCatalogEntry[]> {
    const { store, projectConfig } = this.deps;
    const out: ModeCatalogEntry[] = [];
    const projects = realProjects(await store.listProjects());
    for (const project of projects) {
      const config = projectConfig.getConfig(project.id);
      for (const m of config?.modes ?? []) {
        const { file, ...rest } = m;
        out.push({
          mode: { ...rest, scope: "project", projectId: project.id },
          home: "project",
          projectName: project.name,
          ...(config && file ? { file: `${config.modesDir}/${file}`.replace(/\\/g, "/") } : {}),
          inRepo: resolveConfigDir(project, store.projectConfigDir(project.id)).location === "repo",
          // In its own project it always wins, unless the id is a built-in's alone.
          shadowed: isProtectedMode(m.id),
        });
      }
    }
    // Not the projects' ids: theirs win inside that project only.
    const taken = new Set<string>();
    const add = (home: ModeCatalogEntry["home"], modes: ModeConfig[]) => {
      for (const mode of modes) {
        const shadowed = taken.has(mode.id) || (home !== "builtin" && isProtectedMode(mode.id));
        out.push({ mode, home, shadowed });
      }
      for (const mode of modes) taken.add(mode.id);
    };
    const stored = await store.listModes();
    // One project's, from the old modes dialog. Its file, when it has one, beats
    // this everywhere; without one, chats elsewhere that are on it still get it.
    for (const mode of stored) if (mode.projectId) out.push({
      mode, home: "machine",
      projectName: projects.find((p) => p.id === mode.projectId)?.name ?? "a project that was removed",
      shadowed: isProtectedMode(mode.id) || out.some((e) => e.mode.id === mode.id && e.mode.projectId === mode.projectId),
    });
    add("machine", stored.filter((m) => !m.projectId));
    add("plugin", this.deps.pluginModes());
    // A protected id is the built-in's whatever else exists.
    for (const id of Object.keys(BUILTIN_MODE_CONFIGS)) if (isProtectedMode(id)) taken.delete(id);
    add("builtin", Object.entries(BUILTIN_MODE_PERMISSION).map(([id, permissionMode]) =>
      BUILTIN_MODE_CONFIGS[id] ?? { id, name: id, permissionMode, scope: "global" }));
    return out;
  }

  /** `projectId` names the project's file; without it, this machine's copy. */
  async update(id: string, { was, ...patch }: ModeEdit, projectId?: string): Promise<ModeConfig> {
    this.refuseProtected(id);
    return this.mutex.run(`${projectId ?? ""}:${id}`, async () => {
      if (projectId !== undefined) {
        const { project, configPaths } = await this.projectEditor(projectId);
        // Read again first. The loaded copy is what the editor was shown, and it
        // can be behind the file; a refusal must also leave the page the new one.
        const before = (await this.deps.projectConfig.reload(projectId)).config?.modes.find((m) => m.id === id);
        if (!before) throw new ModeError(404, `${project.name} has no mode "${id}".`);
        if (changedSince(before, patch, was)) throw changedElsewhere(before.name);
        this.refuseNewPatterns(patch, before);
        // The id IS the name's slug here. A chat pinned to the old id would find
        // no mode, and run with nothing blocked.
        if (patch.name !== undefined && modeIdFor(patch.name) !== id) {
          throw new ModeError(409, `A project mode's name is also its id. Chats using "${before.name}" would lose its rules, so rename it in the file.`);
        }
        await updateModeFile(configPaths, id, patch);
        await this.deps.projectConfig.reload(projectId);
        const after = this.deps.projectConfig.getConfig(projectId)?.modes.find((m) => m.id === id);
        if (!after) throw new ModeError(500, `Saved "${id}", but it did not load back. Check the project's settings for config errors.`);
        const { file: _file, ...mode } = after;
        return { ...mode, scope: "project", projectId };
      }
      const before = await this.deps.store.getMode(id);
      if (!before) throw await this.notStored(id);
      if (changedSince(before, patch, was)) throw changedElsewhere(before.name);
      this.refuseNewPatterns(patch, before);
      return this.deps.store.saveMode(applyModePatch(before, patch));
    });
  }

  /** A new mode, in a project's file when `projectId` is given. Never replaces one. */
  async create(mode: Omit<ModeConfig, "id" | "scope" | "pluginId"> & { id?: string }): Promise<ModeConfig> {
    this.refuseNewPatterns(mode, {});
    if (mode.projectId !== undefined) {
      const { editor, project, configPaths } = await this.projectEditor(mode.projectId);
      const { projectId } = mode;
      const id = modeIdFor(mode.name);
      // The name is also the file's, and only these survive in one.
      if (!id) throw new ModeError(400, `A project mode's name needs a letter from a to z, or a number. Rename "${mode.name}", or make it for every project.`);
      this.refuseProtected(id);
      return this.mutex.run(`${projectId}:${id}`, async () => {
        const [taken] = await projectModeFiles(configPaths, id);
        if (taken) {
          throw new ModeError(409, (await editor.read(id, "project"))
            ? `${project.name} already has a mode called "${mode.name}".`
            : `${project.name} has a mode called "${mode.name}" that doesn't load (${basename(taken)}). Fix or delete that file first.`);
        }
        await editor.write({ ...mode, scope: "project" });
        await this.deps.projectConfig.reload(projectId);
        const { id: _id, ...rest } = mode;
        return { ...rest, id, scope: "project" };
      });
    }
    const id = mode.id || nanoid();
    this.refuseProtected(id);
    return this.mutex.run(`:${id}`, async () => {
      if (await this.deps.store.getMode(id)) throw new ModeError(409, `A mode with the id "${id}" already exists.`);
      return this.deps.store.saveMode({ ...mode, id, scope: "global" });
    });
  }

  async remove(id: string, projectId?: string): Promise<void> {
    this.refuseProtected(id);
    await this.mutex.run(`${projectId ?? ""}:${id}`, async () => {
      if (projectId === undefined) return this.deps.store.deleteMode(id);
      const { editor, project } = await this.projectEditor(projectId);
      if (!(await editor.remove(id, "project"))) throw new ModeError(404, `${project.name} has no mode "${id}".`);
      await this.deps.projectConfig.reload(projectId);
    });
  }

  private refuseProtected(id: string): void {
    if (isProtectedMode(id)) throw new ModeError(400, reservedMode(id));
  }

  /** Only what this edit ADDS: a pattern already in a hand-written file must not make the mode uneditable. */
  private refuseNewPatterns(next: Pick<ModePatch, "allowedTools">, before: Pick<Partial<ModeConfig>, "allowedTools">): void {
    const fault = next.allowedTools?.filter((t) => !before.allowedTools?.includes(t)).map(onlyListEntryFault).find(Boolean);
    if (fault) throw new ModeError(400, fault);
  }

  /** Say where the mode really is, instead of making a second one under its id. */
  private async notStored(id: string): Promise<ModeError> {
    const found = (await this.list()).find((e) => e.mode.id === id);
    if (!found) return new ModeError(404, `No mode "${id}".`);
    const where = found.home === "project" ? `is defined in ${found.projectName}'s config` : found.home === "plugin" ? "comes from a plugin" : "is built into Dispatch";
    return new ModeError(409, `"${found.mode.name}" ${where}, so there is no copy on this machine to change.`);
  }

  private async projectEditor(projectId: string): Promise<{ editor: ManagerMcpModes; project: Project; configPaths: ProjectPaths }> {
    const project = await this.deps.store.projectOrNull(projectId);
    const configPaths = project && configPathsFor(project, this.deps.store.projectConfigDir(projectId));
    if (!project || !configPaths) throw new ModeError(404, "That project has no config folder to keep a mode in.");
    // Without a manifest nothing in the folder is loaded: the file would be
    // written, the page would say "Created", and no chat could ever pick it.
    if (!resolveConfigDir(project, this.deps.store.projectConfigDir(projectId)).exists) {
      throw new ModeError(409, `${project.name} has no Dispatch config yet, so a mode kept there would never load. Keep it on this machine instead.`);
    }
    return { project, configPaths, editor: createModeEditor({ store: this.deps.store, configPaths, builtin: BUILTIN_MODE_PERMISSION }) };
  }
}

/** Whether a field this edit replaces has moved since the editor read it. */
function changedSince(now: Pick<Partial<ModeConfig>, keyof ModePatch>, patch: ModePatch, was: ModeEdit["was"]): boolean {
  if (!was) return false;
  return (Object.keys(patch) as (keyof ModePatch)[]).some((k) => JSON.stringify(now[k] ?? null) !== JSON.stringify(was[k] ?? null));
}

const changedElsewhere = (name: string) =>
  new ModeError(409, `"${name}" was changed somewhere else after you opened it, so nothing was saved. Close it and open it again to see the new version.`);

/** `patch` over `mode`: absent leaves a field alone, `null` removes it, `[]` stays `[]`. */
export function applyModePatch(mode: ModeConfig, patch: ModePatch): ModeConfig {
  const next: Record<string, unknown> = { ...mode };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next as ModeConfig;
}
