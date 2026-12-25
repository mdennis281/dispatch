/**
 * Projects, agents and modes: the records in the CONFIG root, one file each.
 *
 * WHY EVERY ID-TAKING ACCESSOR BELOW IS `async`, even the ones whose body is a
 * single `return <promise>`: `assertEntityId` THROWS, and a Promise-returning
 * method that throws synchronously breaks every `store.getX(id).catch(…)`
 * caller — the catch never runs and the throw escapes into the caller's frame
 * instead. `session-broker.ts` resolving an agent id is exactly that shape.
 * `async` turns the throw into the rejection those callers already handle.
 */
import { rm } from "node:fs/promises";
import {
  AgentConfigSchema, globalProject, isGlobalProject, ModeConfigSchema, ProjectSchema, type AgentConfig, type ModeConfig,
  type Project,
} from "@dispatch/shared";
import type { EntityFiles } from "./entity-files.js";
import { ReservedProjectError } from "./entity-id.js";
import type { KeyedMutex } from "./fsq.js";
import type { StorePaths } from "./paths.js";

export class ConfigEntities {
  /** `facade` is the Store's own readers, so that one replaced there is used by the lists too. */
  constructor(
    private readonly paths: StorePaths,
    private readonly files: EntityFiles,
    private readonly mutex: KeyedMutex,
    private readonly facade: Pick<ConfigEntities, "getProject" | "getAgent" | "getMode">,
  ) {}

  /**
   * Every project, with the reserved pseudo-project appended.
   *
   * It is in the list rather than bolted on by the HTTP route because every
   * reader of this method — the broker, the MCP spawner, `GET /api/projects` —
   * needs the record to exist for a global chat to resolve at all. The places
   * that want REAL repos filter with `realProjects`; it is last in the list so
   * nothing that takes `[0]` lands on it.
   */
  async listProjects(): Promise<Project[]> {
    const ids = await this.files.listDir(this.paths.projectsDir());
    const all = await Promise.all(ids.map((id) => this.facade.getProject(id)));
    return [...all.filter((p): p is Project => p !== null), this.globalProjectRecord()];
  }
  async getProject(id: string): Promise<Project | null> {
    if (isGlobalProject(id)) return this.globalProjectRecord();
    return this.files.readEntity(this.files.entityFile(this.paths.projectsDir(), id), ProjectSchema);
  }
  /** Synthesized, never read from disk — nothing persists the pseudo-project. */
  private globalProjectRecord(): Project {
    return globalProject(this.paths.globalProjectDir());
  }
  async saveProject(project: Project): Promise<Project> {
    // The pseudo-project grants a chat its cross-project posture. A row on disk
    // would be editable into a record pointing at a real checkout, which is a
    // project-less chat holding a repo — so there is no row, and the write that
    // would create one fails loudly rather than being silently dropped.
    if (isGlobalProject(project.id)) {
      throw new ReservedProjectError();
    }
    return this.files.writeEntity(
      `project:${project.id}`,
      this.files.entityFile(this.paths.projectsDir(), project.id),
      ProjectSchema,
      project,
    );
  }
  async deleteProject(id: string): Promise<void> {
    if (isGlobalProject(id)) throw new ReservedProjectError();
    // Resolve (and so VALIDATE) before taking the lock: `mutex.run` interns its
    // key forever, so validating inside the task would let a caller mint an
    // unbounded number of dead map entries with ids that were never legal.
    const path = this.files.entityFile(this.paths.projectsDir(), id);
    await this.mutex.run(`project:${id}`, () => rm(path, { force: true }));
  }

  async listAgents(): Promise<AgentConfig[]> {
    const ids = await this.files.listDir(this.paths.agentsDir());
    const all = await Promise.all(ids.map((id) => this.facade.getAgent(id)));
    return all.filter((a): a is AgentConfig => a !== null);
  }
  async getAgent(id: string): Promise<AgentConfig | null> {
    return this.files.readEntity(this.files.entityFile(this.paths.agentsDir(), id), AgentConfigSchema);
  }
  async saveAgent(agent: AgentConfig): Promise<AgentConfig> {
    return this.files.writeEntity(
      `agent:${agent.id}`,
      this.files.entityFile(this.paths.agentsDir(), agent.id),
      AgentConfigSchema,
      agent,
    );
  }
  async deleteAgent(id: string): Promise<void> {
    // Resolve (and so VALIDATE) before taking the lock: `mutex.run` interns its
    // key forever, so validating inside the task would let a caller mint an
    // unbounded number of dead map entries with ids that were never legal.
    const path = this.files.entityFile(this.paths.agentsDir(), id);
    await this.mutex.run(`agent:${id}`, () => rm(path, { force: true }));
  }

  async listModes(): Promise<ModeConfig[]> {
    const ids = await this.files.listDir(this.paths.modesDir());
    const all = await Promise.all(ids.map((id) => this.facade.getMode(id)));
    return all.filter((m): m is ModeConfig => m !== null);
  }
  async getMode(id: string): Promise<ModeConfig | null> {
    return this.files.readEntity(this.files.entityFile(this.paths.modesDir(), id), ModeConfigSchema);
  }
  async saveMode(mode: ModeConfig): Promise<ModeConfig> {
    return this.files.writeEntity(
      `mode:${mode.id}`,
      this.files.entityFile(this.paths.modesDir(), mode.id),
      ModeConfigSchema,
      mode,
    );
  }
  async deleteMode(id: string): Promise<void> {
    // Resolve (and so VALIDATE) before taking the lock: `mutex.run` interns its
    // key forever, so validating inside the task would let a caller mint an
    // unbounded number of dead map entries with ids that were never legal.
    const path = this.files.entityFile(this.paths.modesDir(), id);
    await this.mutex.run(`mode:${id}`, () => rm(path, { force: true }));
  }
}
