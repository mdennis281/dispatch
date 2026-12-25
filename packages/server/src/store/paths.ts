/**
 * Where everything in the store lives: plain functions of the two roots, and the
 * one place an id becomes a folder name. Nothing here touches the disk.
 *
 * Every id goes through `assertEntityId` on its way into a path, so these THROW on
 * one that cannot be a folder name. A caller that promises a rejection instead has
 * to be `async` (see config-entities.ts).
 */
import { join } from "node:path";
import { integrationTokensPath } from "@dispatch/cli/core";
import { assertEntityId } from "./entity-id.js";

export class StorePaths {
  constructor(
    /** STATE root: `state.db` and the chats. Per instance. */
    readonly dataDir: string,
    /** CONFIG root: settings, projects, agents, modes. May be shared between instances. */
    readonly configDir: string,
  ) {}

  projectsDir() {
    return join(this.configDir, "projects");
  }
  /**
   * Absolute path to a project's agent-memory dir — one markdown file per memory
   * plus a generated `MEMORY.md` index. Lives beside the `projects/<id>.json`
   * entity (a `<id>` DIRECTORY next to the `<id>.json` FILE; no collision, and
   * `listProjects` only reads `.json` files). Owned by the MemoryService, which
   * creates it on demand.
   */
  projectMemoryDir(projectId: string) {
    return join(this.projectsDir(), assertEntityId("project", projectId), "memory");
  }
  /**
   * Absolute path to a project's EXTERNAL config dir — the `.dispatch/` for a
   * project that keeps its config out of the repo (see
   * {@link ProjectConfigLocationSchema}). Holds the same tree a committed
   * `.dispatch/` would: `project.yaml`, `instructions/`, `skills/`, `memory/`.
   *
   * Deliberately the project's own entity dir and NOT a `dispatch/` child of it,
   * so `<dir>/memory` is exactly {@link projectMemoryDir} — the dir memories have
   * always lived in for projects without a config dir. Adopting external config
   * therefore moves no memory files and needs no migration; the loader simply
   * starts resolving `memoryDir` onto the pile that was already there.
   *
   * It follows that this is the CONFIG root, not the state root: shared between
   * the stable install and a `pnpm dev` instance, which is what keeps one set of
   * house rules and one set of memories rather than two that quietly diverge.
   */
  projectConfigDir(projectId: string) {
    return join(this.projectsDir(), assertEntityId("project", projectId));
  }
  /**
   * Sidecar ACCESS-telemetry file for a project's memories (how often each is
   * recalled/surfaced). Deliberately in the manager's own store — NEVER the
   * committable `.dispatch/memory/` dir — so it's runtime signal that can't
   * churn the repo. Owned by {@link MemoryStatsStore}; created on demand.
   */
  projectMemoryStatsFile(projectId: string) {
    return join(
      this.projectsDir(),
      assertEntityId("project", projectId),
      "memory-stats.json",
    );
  }
  agentsDir() {
    return join(this.configDir, "agents");
  }
  modesDir() {
    return join(this.configDir, "modes");
  }
  chatsDir() {
    return join(this.dataDir, "chats");
  }
  /**
   * Guarding HERE covers the whole chat namespace: `chatFile`, `messagesFile`,
   * `chatTranscriptPath` and `chatAssetsDir` are all built from this one.
   */
  chatDir(chatId: string) {
    return join(this.chatsDir(), assertEntityId("chat", chatId));
  }
  chatFile(chatId: string) {
    return join(this.chatDir(chatId), "chat.json");
  }
  messagesFile(chatId: string) {
    return join(this.chatDir(chatId), "messages.jsonl");
  }
  /**
   * Absolute path to a chat's TRANSCRIPT file, for readers that must stream it
   * rather than take it whole. `readMessages` slurps the file to window it —
   * correct for one chat, ruinous for the InspectService's sweep across every
   * transcript in the store, which streams line-by-line under a byte budget.
   */
  chatTranscriptPath(chatId: string) {
    return this.messagesFile(chatId);
  }
  /** Absolute path to a chat's asset dir (images). Created on demand. */
  chatAssetsDir(chatId: string) {
    return join(this.chatDir(chatId), "assets");
  }
  /**
   * Absolute path to a chat's artifacts dir. A SIBLING of `assets/`, never
   * inside it: the asset route serves anything under `assets/` by name, and an
   * artifact's HTML must only ever reach a browser through the sandboxed viewer.
   */
  chatArtifactsDir(chatId: string) {
    return join(this.chatDir(chatId), "artifacts");
  }
  /**
   * A chat's artifact asset bytes, one file per content hash, shared by every
   * artifact and version in the chat. Its own sibling rather than inside
   * `artifacts/`, where every directory name is read as an artifact id.
   */
  chatArtifactBlobsDir(chatId: string) {
    return join(this.chatDir(chatId), "artifact-blobs");
  }
  settingsFile() {
    return join(this.configDir, "config.json");
  }
  /** `<configDir>/config.json` — for a watcher that must see the OTHER instance's writes. */
  settingsFilePath(): string {
    return this.settingsFile();
  }
  /**
   * Root for the operator's OWN global skills + instructions — the guidance that
   * applies to every project on this machine.
   *
   * In the CONFIG root for the two reasons that dir exists: it is shared between
   * the stable and dev instances (author a skill once, both get it), and
   * install/upgrade never replace it — which is precisely the lifetime this
   * scope is for. Dispatch's OWN shipped guidance lives in the payload instead
   * and IS replaced by an upgrade; see `authored-config.ts`.
   */
  globalConfigDir() {
    return join(this.configDir, "global");
  }
  /** Stable auth identities and their provider credentials share the config root. */
  authFile() {
    return join(this.configDir, "auth.json");
  }
  /**
   * The PR reviewer's machine account and its token.
   *
   * In the CONFIG root, beside `auth.json`, for the two reasons that dir exists:
   * it is shared between the stable and dev instances (one account, set up once),
   * and install/upgrade never replace it. Emphatically NOT in the repo — the
   * project manifest is committed, so a token authored there is a published one.
   */
  reviewerFile() {
    return join(this.configDir, "reviewer.json");
  }
  /** Refresh families are high-write and must never be shared by two processes. */
  authSessionsFile() {
    return join(this.dataDir, "auth-sessions.json");
  }
  /**
   * Integration tokens — beside the sessions, per instance, so turning auth off
   * revokes them under the rule sessions already follow. Written by the server
   * AND by `dispatch token`; see `services/integration-tokens.ts` for the lock.
   */
  integrationTokensFile() {
    return integrationTokensPath(this.dataDir);
  }
  /** The global pause, if one is in force. Per-instance — see services/pause.ts. */
  pauseFile() {
    return join(this.dataDir, "pause.json");
  }
  /** Live-process marker used to make offline owner recovery fail closed. */
  authRecoveryLockFile() {
    return join(this.dataDir, "auth-recovery.lock");
  }

  /**
   * The global chat's working directory — a real directory that is NOT a git
   * repo. See `globalProject` in shared for why both halves of that matter.
   */
  globalProjectDir(): string {
    return join(this.dataDir, "global");
  }
}
