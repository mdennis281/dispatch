/**
 * SSH keys, end to end: the store, the agents, the env that points a chat's
 * shells and a project's sub-apps at theirs, a plugin's `ctx.ssh`, and the
 * request → card → grant flow.
 *
 * ONE AGENT PER CONSUMER, each serving only what was granted to it:
 *   - a CHAT — its chat grants plus its project's grants. Started the first
 *     time something asks for the chat's env (a session spawning, a terminal
 *     opening), kept until the chat is deleted or the server stops.
 *   - a PROJECT'S SUB-APPS — its project grants only. One per project, shared
 *     by every sub-app it runs, started at the first launch and kept until the
 *     server stops (a sub-app outlives the chat that launched it, so it can't
 *     ride that chat's agent, and chat grants must not reach it).
 *   - a PLUGIN — its plugin grants only, optionally narrowed to one key. Kept
 *     until the plugin goes down.
 * The socket path has to be fixed before the consumer starts — env is baked
 * in then — so a grant approved later has to reach the SAME listener; see
 * agent.ts.
 *
 * WINDOWS POWERSHELL. SSH_AUTH_SOCK is a Cygwin socket (agent.ts explains
 * why), which Git's `ssh` reads and Windows' own `ssh.exe` does not ("error
 * fetching identities: invalid format"). In PowerShell `ssh` usually resolves
 * to the Windows one — System32\OpenSSH is on the default PATH, Git's usr\bin
 * is not. So the chat's PATH gets one extra directory in front holding
 * `ssh.cmd`, `scp.cmd`, `sftp.cmd` and `ssh-add.cmd`, each forwarding to Git's
 * binary. Bash never sees them (it doesn't resolve `ssh` to `ssh.cmd`), and
 * putting Git's whole usr\bin on PATH instead would shadow `find`, `sort` and
 * friends for every PowerShell command.
 */
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
  SSH_KEY_ANSWERS,
  parseSshKeyAnswer,
  type PluginSshKey,
  type SshKeyGrant,
  type SshKeyRequestPayload,
  type SshKeySummary,
} from "@dispatch/shared";
import type { KeyProtector } from "../data-key.js";
import type {
  ManagerMcpSsh,
  ManagerSshKeyCreateResult,
  ManagerSshKeyListing,
  ManagerSshKeyRequestResult,
} from "../mcp/ssh-key-tools.js";
import { AgentServer, type AgentBackend, type AgentEndpoints } from "./agent.js";
import { SshKeyNameTaken, SshKeyStore } from "./store.js";
import { logger } from "../../log.js";

const log = logger("ssh-keys");

/** For the broker, which already imports this module: see ssh-key-tool-names.ts. */
export { SSH_SELF_GATED_TOOLS } from "../mcp/ssh-key-tool-names.js";

export interface SshKeysServiceOptions {
  configDir: string;
  /** This instance's data dir: Windows agent sockets and the PowerShell shims go under it. */
  dataDir: string;
  /** Where agent sockets go; defaults per platform (see constructor). */
  runDir?: string;
  protector?: KeyProtector;
  platform?: NodeJS.Platform;
  /** Any change to keys or grants, from this instance or the other (→ the `ssh-keys-changed` WS nudge). */
  onChange?: () => void;
}

/** The question the card asks, in the shape `AskUserQuestion` takes. */
export interface SshKeyQuestion {
  header: string;
  question: string;
  multiSelect: false;
  options: Array<{ label: string; description: string }>;
}

/** Raise the card and wait: the answer text, or null when it was dismissed or the turn ended. */
export type SshKeyAsk = (
  payload: SshKeyRequestPayload,
  question: SshKeyQuestion,
  signal?: AbortSignal,
) => Promise<{ answer: string } | { answer: null; message?: string }>;

export interface SshKeyChatBinding {
  chatId: string;
  projectId?: string;
  /** Resolved only when a card goes up — the binding is built at session mount. */
  projectName?: () => Promise<string | undefined>;
  ask: SshKeyAsk;
}

/** What a plugin's `ctx.ssh` is built over — one per activation, closed when it goes down. */
export interface PluginSshBinding {
  keys(): Promise<PluginSshKey[]>;
  agent(opts?: { key?: string }): Promise<string>;
  onChange(fn: (keys: PluginSshKey[]) => void): () => void;
  /** Close its agents. Every later call rejects. */
  close(): Promise<void>;
}

/** The slice the plugin host needs — narrow so its tests can fake it. */
export interface PluginSshHost {
  forPlugin(pluginId: string): PluginSshBinding;
  /**
   * The plugin that had this id is gone: its grants go. Answers the names of the keys it had.
   * Rejects when they could not be revoked, and then it may still have them.
   */
  pluginRemoved(pluginId: string): Promise<string[]>;
}

/** Git for Windows' own client — the one that speaks Cygwin sockets. */
const GIT_SSH_TOOLS = ["ssh", "scp", "sftp", "ssh-add"] as const;

type Started = { agent: AgentServer; endpoints: AgentEndpoints };

const chatSlot = (chatId: string) => `chat:${chatId}`;
const projectSlot = (projectId: string) => `project:${projectId}`;
const pluginSlot = (pluginId: string, keyId?: string) => `plugin:${pluginId}:${keyId ?? "*"}`;

export class SshKeysService implements PluginSshHost {
  readonly store: SshKeyStore;
  private readonly runDir: string;
  private readonly dataDir: string;
  private readonly platform: NodeJS.Platform;
  /** Keyed by {@link chatSlot} / {@link projectSlot} / {@link pluginSlot}. */
  private agents = new Map<string, Promise<Started | null>>();
  /** chatId → projectId, fixed the first time the chat's agent starts. */
  private projects = new Map<string, string | undefined>();
  /** chatId → the env `envFor` resolved, for callers that can't await (terminal open). */
  private envs = new Map<string, Record<string, string>>();
  private shimDir: Promise<string | null> | null = null;
  private disposed = false;

  constructor(opts: SshKeysServiceOptions) {
    this.store = new SshKeyStore({ configDir: opts.configDir, protector: opts.protector });
    if (opts.onChange) this.store.onChange(opts.onChange);
    this.platform = opts.platform ?? process.platform;
    this.dataDir = opts.dataDir;
    // Windows: under data/ — per-instance, so start() may sweep what a crashed
    // run left. Elsewhere: the temp dir, because a unix socket path must fit
    // in ~104 bytes and `~/Library/Application Support/…/data/run/…` does not
    // reliably; each socket still gets its own 0700 directory.
    this.runDir = opts.runDir ?? (this.platform === "win32" ? join(opts.dataDir, "run", "ssh-agent") : tmpdir());
  }

  async start(): Promise<void> {
    if (this.platform === "win32") {
      // Socket files and pipes of a run that was hard-killed. Nothing else
      // writes here, and no chat of this instance is running yet.
      await rm(this.runDir, { recursive: true, force: true }).catch(() => {});
      await mkdir(this.runDir, { recursive: true });
    }
    await this.store.start({ watch: true });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const all = [...this.agents.values()];
    this.agents.clear();
    this.envs.clear();
    await Promise.all(all.map(async (p) => (await p.catch(() => null))?.agent.close()));
    await this.store.stop();
  }

  /**
   * The env overlay for a chat's runtime and shells. Never throws: a chat
   * whose agent can't start still runs, it just has no keys (logged).
   */
  async envFor(chatId: string, projectId: string | undefined): Promise<Record<string, string>> {
    const started = await this.agentFor(chatId, projectId);
    if (!started) return {};
    const env = await this.agentEnv(started.endpoints, process.env);
    if (this.agents.has(chatSlot(chatId))) this.envs.set(chatId, env);
    return env;
  }

  /**
   * The env overlay for a project's sub-app, laid over `base` — the child's
   * environment as the runner built it, whose PATH the shim dir goes in front
   * of. Same shape as a chat's: SSH_AUTH_SOCK, DISPATCH_SSH_AGENT_PIPE on
   * Windows, the PowerShell shims (which `cmd /c` — what a sub-app's `dev`
   * runs under — finds by the same PATH order). Never throws: a sub-app whose
   * agent can't start still runs, without keys.
   */
  async projectEnv(projectId: string, base: Record<string, string | undefined>): Promise<Record<string, string>> {
    const started = await this.startAgent(projectSlot(projectId), {
      identities: () => this.store.identitiesForProject(projectId),
    });
    return started ? this.agentEnv(started.endpoints, base) : {};
  }

  /** `ctx.ssh` for one activation of a plugin. */
  forPlugin(pluginId: string): PluginSshBinding {
    let closed = false;
    const slots = new Set<string>();
    const listeners = new Set<() => void>();
    const keys = (): PluginSshKey[] =>
      this.store.keysForPlugin(pluginId).map(({ id, name, type, fingerprint, publicKey }) => ({ id, name, type, fingerprint, publicKey }));
    const live = () => {
      if (closed || this.disposed) throw new Error("ctx.ssh is no longer available: the plugin was deactivated");
    };
    return {
      keys: async () => {
        live();
        await this.store.list();
        return keys();
      },
      agent: async (opts = {}) => {
        live();
        await this.store.list();
        let keyId: string | undefined;
        if (opts.key !== undefined) {
          const key = findKey(this.store.keysForPlugin(pluginId), String(opts.key));
          if (!key) throw new Error(`No SSH key "${opts.key}" is granted to this plugin. The owner grants keys in Settings → SSH keys.`);
          keyId = key.id;
        }
        // Again after the awaits: a close() that landed during them has already
        // released its slots, and one added now would outlive the plugin.
        live();
        const slot = pluginSlot(pluginId, keyId);
        slots.add(slot);
        // No Cygwin socket: the client is ssh2 in this very process, and it
        // speaks the pipe — a loopback port would be one more door for nothing.
        const started = await this.startAgent(slot, { identities: () => this.store.identitiesForPlugin(pluginId, keyId) }, { cygwin: false });
        if (!started) throw new Error("The SSH agent could not be started; see the Dispatch log.");
        // Closed while it was starting: don't hand out an endpoint that is about to vanish.
        live();
        return started.endpoints.pipe ?? started.endpoints.authSock;
      },
      onChange: (fn) => {
        live();
        // Only when what THIS plugin may use changed — the store also fires for
        // "last used" flushes and every other consumer's grants.
        let seen = JSON.stringify(keys());
        const off = this.store.onChange(() => {
          const next = keys();
          const sig = JSON.stringify(next);
          if (sig === seen || closed) return;
          seen = sig;
          fn(next);
        });
        listeners.add(off);
        return () => {
          listeners.delete(off);
          off();
        };
      },
      close: async () => {
        closed = true;
        for (const off of listeners) off();
        listeners.clear();
        await Promise.all([...slots].map((slot) => this.release(slot)));
        slots.clear();
      },
    };
  }

  pluginRemoved(pluginId: string): Promise<string[]> {
    return this.store.revokePlugin(pluginId);
  }

  /**
   * The env `envFor` already resolved for this chat, or undefined — in which
   * case the agent is started now, for the NEXT shell. A chat's session spawn
   * resolves it first, so in practice only a terminal opened from the UI
   * before the chat ever ran misses it.
   */
  cachedEnv(chatId: string, projectId: string | undefined): Record<string, string> | undefined {
    const env = this.envs.get(chatId);
    if (!env) void this.envFor(chatId, projectId);
    return env;
  }

  /** Close a chat's agent (its session ended for good). Grants are untouched. */
  async releaseChat(chatId: string): Promise<void> {
    this.projects.delete(chatId);
    this.envs.delete(chatId);
    await this.release(chatSlot(chatId));
  }

  /** A deleted chat: agent closed, chat grants removed. */
  async chatDeleted(chatId: string): Promise<void> {
    await this.releaseChat(chatId);
    await this.store.revokeChat(chatId).catch(log.swallow("could not drop SSH grants of a deleted chat", { chatId }));
  }

  /** The `dispatch-ssh` tool surface for one chat. */
  bind(binding: SshKeyChatBinding): ManagerMcpSsh {
    return {
      list: () => this.listFor(binding),
      request: (input, signal) => this.request(binding, input, signal),
      create: (input, signal) => this.create(binding, input, signal),
    };
  }

  /* ------------------------------------------------------------ internals */

  private agentFor(chatId: string, projectId: string | undefined) {
    if (!this.agents.has(chatSlot(chatId))) this.projects.set(chatId, projectId);
    return this.startAgent(chatSlot(chatId), {
      identities: () => {
        const pid = this.projects.get(chatId);
        return pid ? this.store.identitiesFor(pid, chatId) : [];
      },
    });
  }

  /** The agent in `slot`, started on first ask. Null (logged) when it can't start. */
  private startAgent(slot: string, backend: AgentBackend, opts: { cygwin?: boolean } = {}): Promise<Started | null> {
    if (this.disposed) return Promise.resolve(null);
    let p = this.agents.get(slot);
    if (!p) {
      p = AgentServer.start(backend, { runDir: this.runDir, platform: this.platform, ...opts }).catch((err) => {
        log.warn("SSH agent could not start", { slot, err });
        if (this.agents.get(slot) === p) this.agents.delete(slot);
        return null;
      });
      this.agents.set(slot, p);
    }
    return p;
  }

  private async release(slot: string): Promise<void> {
    const p = this.agents.get(slot);
    this.agents.delete(slot);
    await (await p?.catch(() => null))?.agent.close();
  }

  /** SSH_AUTH_SOCK, the pipe, and the shim dir in front of `base`'s PATH. */
  private async agentEnv(endpoints: AgentEndpoints, base: Record<string, string | undefined>): Promise<Record<string, string>> {
    const env: Record<string, string> = { SSH_AUTH_SOCK: endpoints.authSock };
    if (endpoints.pipe) env.DISPATCH_SSH_AGENT_PIPE = slashPipe(endpoints.pipe);
    const shims = await this.shims();
    if (shims) {
      // Set the key the environment ALREADY uses: Windows spells it `Path`, and
      // an overlay adding `PATH` beside it leaves two, of which a child picks
      // one arbitrarily — which is how an early probe here ran Windows' ssh.
      const key = Object.keys(base).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
      env[key] = [shims, base[key]].filter(Boolean).join(delimiter);
    }
    return env;
  }

  private async listFor(b: SshKeyChatBinding): Promise<ManagerSshKeyListing> {
    const { keys } = await this.store.list();
    const started = await this.agentFor(b.chatId, b.projectId);
    return {
      keys: keys.map((k) => ({ ...k, access: this.accessOf(k.id, b) })),
      agent: started ? { authSock: started.endpoints.authSock, ...(started.endpoints.pipe ? { pipe: slashPipe(started.endpoints.pipe) } : {}) } : null,
    };
  }

  private accessOf(keyId: string, b: SshKeyChatBinding): "chat" | "project" | "none" {
    if (!b.projectId) return "none";
    const grants = this.store.grantsFor(keyId, b.projectId, b.chatId);
    return grants.some((g) => g.scope === "project") ? "project" : grants.length ? "chat" : "none";
  }

  private async request(
    b: SshKeyChatBinding,
    input: { key: string; reason: string },
    signal?: AbortSignal,
  ): Promise<ManagerSshKeyRequestResult> {
    if (!b.projectId) {
      return { status: "unavailable", message: "This chat has no project, and SSH key grants belong to a project's chats." };
    }
    const { keys } = await this.store.list();
    const key = findKey(keys, input.key);
    if (!key) {
      return {
        status: "unavailable",
        message: keys.length
          ? `No SSH key matches "${input.key}". Stored: ${keys.map((k) => `"${k.name}"`).join(", ")}.`
          : "No SSH keys are stored. The human adds them in Settings → SSH keys.",
      };
    }
    const access = this.accessOf(key.id, b);
    if (access !== "none") return { status: "granted", scope: access, key, already: true };

    const projectName = await b.projectName?.().catch(() => undefined);
    const payload: SshKeyRequestPayload = {
      keyId: key.id,
      keyName: key.name,
      fingerprint: key.fingerprint,
      type: key.type,
      reason: input.reason,
      projectId: b.projectId,
      ...(projectName ? { projectName } : {}),
    };
    const reply = await b.ask(payload, sshKeyQuestion(payload), signal);
    if (reply.answer === null) {
      return { status: "denied", key, ...(reply.message ? { message: reply.message } : {}) };
    }
    const { decision, note } = parseSshKeyAnswer(reply.answer);
    if (decision === "deny") return { status: "denied", key, ...(note ? { message: note } : {}) };
    // The key may have been deleted while the card was up; `grant` refuses that.
    let grant: SshKeyGrant;
    try {
      grant = await this.store.grant({
        keyId: key.id,
        scope: decision,
        projectId: b.projectId,
        ...(decision === "chat" ? { chatId: b.chatId } : {}),
        via: "approval",
        reason: input.reason,
      });
    } catch (err) {
      return { status: "unavailable", message: `Approved, but the grant could not be saved: ${err instanceof Error ? err.message : err}` };
    }
    // Make sure the agent exists now, so the agent's very next `ssh` finds it.
    await this.agentFor(b.chatId, b.projectId);
    return { status: "granted", scope: grant.scope, key, already: false };
  }

  /**
   * `ssh_key_create`: one card approves making the key AND the grant. The key
   * is generated only after an allow — see `SshKeyRequestPayload.create` for
   * why not before.
   */
  private async create(
    b: SshKeyChatBinding,
    input: { name: string; comment?: string; reason: string },
    signal?: AbortSignal,
  ): Promise<ManagerSshKeyCreateResult> {
    if (!b.projectId) {
      return { status: "unavailable", message: "This chat has no project, and SSH key grants belong to a project's chats." };
    }
    const name = input.name.trim();
    const { keys } = await this.store.list();
    // Names are what the human tells keys apart by in Settings and on cards,
    // and `findKey` resolves by name — a second "ai-box" would make
    // ssh_key_request ambiguous for every later chat.
    // Checked here to spare the human a card that can only fail, and again by
    // the store under its lock (`uniqueName`) — the card can wait indefinitely.
    const clash = keys.find((k) => k.name.toLowerCase() === name.toLowerCase());
    if (clash) return nameTaken(clash.name, clash.fingerprint);

    const projectName = await b.projectName?.().catch(() => undefined);
    const payload: SshKeyRequestPayload = {
      keyId: "",
      keyName: name,
      fingerprint: "",
      type: "ssh-ed25519",
      reason: input.reason,
      projectId: b.projectId,
      ...(projectName ? { projectName } : {}),
      create: true,
    };
    const reply = await b.ask(payload, sshKeyQuestion(payload), signal);
    if (reply.answer === null) return { status: "denied", ...(reply.message ? { message: reply.message } : {}) };
    const { decision, note } = parseSshKeyAnswer(reply.answer);
    if (decision === "deny") return { status: "denied", ...(note ? { message: note } : {}) };

    let key: SshKeySummary;
    try {
      key = await this.store.create(
        { mode: "generate", name, ...(input.comment ? { comment: input.comment } : {}) },
        { uniqueName: true },
      );
    } catch (err) {
      if (err instanceof SshKeyNameTaken) return nameTaken(err.existingName, err.existingFingerprint);
      return { status: "unavailable", message: `Approved, but the key could not be created: ${err instanceof Error ? err.message : err}` };
    }
    try {
      await this.store.grant({
        keyId: key.id,
        scope: decision,
        projectId: b.projectId,
        ...(decision === "chat" ? { chatId: b.chatId } : {}),
        via: "approval",
        reason: input.reason,
      });
    } catch (err) {
      // A key nobody can use is clutter the human would have to find and
      // delete; it was made for this grant alone.
      await this.store.delete(key.id).catch(log.swallow("unused SSH key not deleted after its grant failed", { keyId: key.id }));
      return { status: "unavailable", message: `Approved, but the grant could not be saved: ${err instanceof Error ? err.message : err}` };
    }
    await this.agentFor(b.chatId, b.projectId);
    return { status: "created", scope: decision, key };
  }

  /** Windows only, and only where Git for Windows' ssh can be found. Built once. */
  private shims(): Promise<string | null> {
    if (this.platform !== "win32") return Promise.resolve(null);
    this.shimDir ??= (async () => {
      const gitBin = findGitUsrBin();
      if (!gitBin) return null;
      const dir = join(this.dataDir, "ssh-shims");
      await mkdir(dir, { recursive: true });
      for (const tool of GIT_SSH_TOOLS) {
        // `%*` passes the arguments through as PowerShell quoted them; the
        // batch's exit code is the last command's, so ssh's status survives.
        await writeFile(join(dir, `${tool}.cmd`), `@"${join(gitBin, `${tool}.exe`)}" %*\r\n`);
      }
      return dir;
    })().catch((err) => {
      log.warn("SSH PowerShell shims could not be written", { err });
      return null;
    });
    return this.shimDir;
  }
}

/**
 * The pipe as `//./pipe/…` for the env and the agent's text. Windows
 * OpenSSH's `ssh -o IdentityAgent=\\.\pipe\…` fails with
 * "ssh_get_authentication_socket: No such file" (its option parsing eats the
 * backslashes); the forward-slash form works there, and in node's
 * `net.connect` (which ssh2 uses) too. The listener keeps its native name.
 */
export function slashPipe(pipe: string): string {
  return pipe.replace(/\\/g, "/");
}

function nameTaken(name: string, fingerprint: string): ManagerSshKeyCreateResult {
  return {
    status: "unavailable",
    message: `A key named "${name}" already exists (${fingerprint}). ssh_key_request it if it's the right one, or pick a different name.`,
  };
}

/** By id, then fingerprint, then name (case-insensitive). */
function findKey(keys: SshKeySummary[], ref: string): SshKeySummary | undefined {
  const r = ref.trim();
  return (
    keys.find((k) => k.id === r) ??
    keys.find((k) => k.fingerprint === r || k.fingerprint === `SHA256:${r}`) ??
    keys.find((k) => k.name.toLowerCase() === r.toLowerCase())
  );
}

export function sshKeyQuestion(p: SshKeyRequestPayload): SshKeyQuestion {
  // The question text is what an older client (and the notifier) shows, so a
  // create card has to say "new key" there too, not only in the payload flag.
  return {
    header: "SSH key",
    question: p.create
      ? `Create a new ${p.type} SSH key "${p.keyName}" and let this chat use it? ${p.reason}`
      : `Let this chat use the SSH key "${p.keyName}"? ${p.reason}`,
    multiSelect: false,
    options: [
      { label: SSH_KEY_ANSWERS.chat, description: "Only this chat. Ends when the chat is deleted, or revoke it in Settings → SSH keys." },
      {
        label: SSH_KEY_ANSWERS.project,
        description: `Every chat and sub-app in ${p.projectName ?? "this project"}, until you revoke it in Settings → SSH keys.`,
      },
      {
        label: SSH_KEY_ANSWERS.deny,
        description: p.create ? "Don't create it. Nothing is made." : "Don't let it use this key.",
      },
    ],
  };
}

/**
 * `<Git>\usr\bin` — found from `git.exe` on PATH (`<Git>\cmd`, `<Git>\bin` or
 * `<Git>\mingw64\bin`), else the default install location.
 */
function findGitUsrBin(): string | null {
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const roots = new Set<string>();
  for (const dir of (process.env[key] ?? "").split(";").filter(Boolean)) {
    if (!existsSync(join(dir, "git.exe")) && !existsSync(join(dir, "ssh.exe"))) continue;
    roots.add(dirname(dir));
    roots.add(dirname(dirname(dir)));
  }
  for (const base of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]) if (base) roots.add(join(base, "Git"));
  for (const root of roots) {
    const bin = join(root, "usr", "bin");
    if (existsSync(join(bin, "ssh.exe")) && existsSync(join(bin, "msys-2.0.dll"))) return bin;
  }
  return null;
}
