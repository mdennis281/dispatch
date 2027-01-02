/**
 * Applying the update of a plugin that runs: who is using it, halting the chats that
 * are at work with it, restarting it, and letting them go on.
 *
 * The plugin host restarts a plugin and knows nothing of chats; the pause halts chats
 * and knows nothing of plugins. This is the one place that knows both.
 */
import {
  pluginIdle,
  type Chat,
  type PluginApplyResult,
  type PluginInfo,
  type PluginUsage,
  type PluginUse,
  type PluginUseKind,
  type TerminalBackendInfo,
  type TerminalInfo,
} from "@dispatch/shared";
import type { PluginMcpDeclaration } from "../plugins/contributions.js";
import { PluginLifecycleError, PluginNotFound } from "../plugins/service/errors.js";
import { KeyedMutex } from "../store/fsq.js";
import { logger } from "../log.js";
import type { SessionView } from "./broker/live-session.js";

const log = logger("plugins");

/** A chat can begin work with the plugin while others are being halted. After this many looks it is left to the restart. */
const MAX_ROUNDS = 3;

export interface PluginApplyDeps {
  plugins: {
    get(id: string): PluginInfo | undefined;
    restartsWith(id: string): PluginInfo[];
    providersOf(id: string): string[];
    inUse(id: string): Promise<PluginUse[] | undefined>;
    mcpServers(): Pick<PluginMcpDeclaration, "name" | "pluginId">[];
    reload(id: string): Promise<PluginInfo>;
    readonly goingDown: boolean;
  };
  pause: {
    haltForUpdate(chatId: string, plugin: string): Promise<boolean>;
    resumeAfterUpdate(chatIds: string[], failed: boolean): Promise<string[]>;
  };
  sessions: () => Pick<SessionView, "chatId" | "projectId" | "harness" | "working" | "started" | "mcpServers">[];
  terminals: () => TerminalInfo[];
  backends: () => TerminalBackendInfo[];
  /** Chats that called one of a plugin's tools since it started. */
  toolCallers: (pluginId: string) => ReadonlySet<string>;
  chats: () => Promise<Pick<Chat, "id" | "title" | "projectId">[]>;
}

const plural = (n: number, one: string): string => (n === 1 ? `1 ${one}` : `${n} ${one}s`);

export class PluginApply {
  /** One at a time: two updates can need the same chat halted, and the first one done would let it go. */
  private readonly turn = new KeyedMutex();

  constructor(private readonly deps: PluginApplyDeps) {}

  async usage(id: string): Promise<PluginUsage> {
    const { plugins } = this.deps;
    if (!plugins.get(id)) throw new PluginNotFound(id);
    const group = plugins.restartsWith(id);
    const ids = new Set(group.map((p) => p.id));
    const uses = new Map<string, { kinds: Set<PluginUseKind>; loses: string[] }>();
    const note = (chatId: string, kind: PluginUseKind, loses?: string): void => {
      const use = uses.get(chatId) ?? { kinds: new Set(), loses: [] };
      uses.set(chatId, use);
      use.kinds.add(kind);
      if (loses) use.loses.push(loses);
    };

    // Asked first, because it takes a while. Everything below is read in one go after it,
    // so that it is how things are when this returns.
    const other: string[] = [];
    const silent: string[] = [];
    await Promise.all(group.map(async ({ id: pluginId, name }) => {
      const said = await plugins.inUse(pluginId);
      if (!said) silent.push(name);
      for (const { what, chatId } of said ?? []) {
        if (chatId) note(chatId, "other", what);
        else other.push(what);
      }
    }));
    const saved = new Map((await this.deps.chats()).map((c) => [c.id, c]));

    const sessions = this.deps.sessions();
    const providers = new Set(group.flatMap((p) => plugins.providersOf(p.id)));
    const servers = new Set(plugins.mcpServers().filter((s) => ids.has(s.pluginId)).map((s) => s.name));
    for (const s of sessions) {
      // One whose runtime is still being started is as good as on it.
      if (!s.started && !s.working) continue;
      if (s.harness && providers.has(s.harness)) note(s.chatId, "provider");
      if (s.mcpServers.some((name) => servers.has(name))) note(s.chatId, "mcp");
    }

    const backends = new Set(this.deps.backends().filter((b) => b.pluginId && ids.has(b.pluginId)).map((b) => b.id));
    const shells = new Map<string, number>();
    for (const t of this.deps.terminals()) {
      // One that fell back to a local shell keeps running whatever happens to the backend.
      if (t.status !== "live" || !t.location || t.location.state === "fallback" || !backends.has(t.location.backend)) continue;
      shells.set(t.chatId, (shells.get(t.chatId) ?? 0) + 1);
    }
    for (const [chatId, n] of shells) note(chatId, "terminal", plural(n, "open shell"));

    for (const pluginId of ids) for (const chatId of this.deps.toolCallers(pluginId)) note(chatId, "tool");

    const live = new Map(sessions.map((s) => [s.chatId, s]));
    return {
      chats: [...uses].flatMap(([chatId, { kinds, loses }]) => {
        // Made since the list was read, when it is only live. In neither, it is gone and has nothing to lose.
        const chat = saved.get(chatId) ?? live.get(chatId);
        if (!chat) return [];
        const title = "title" in chat ? chat.title : "New chat";
        return [{ id: chatId, title, projectId: chat.projectId, uses: [...kinds], working: !!live.get(chatId)?.working, loses }];
      }),
      other,
      silent: silent.sort(),
      restarts: group.filter((p) => p.id !== id).map((p) => p.name),
    };
  }

  /** Apply the update that is on disk: halt the chats at work with the plugin, restart it, let them go on. */
  apply(id: string): Promise<PluginApplyResult> {
    return this.turn.run("apply", async () => {
      // Asked again: the dialog can have been open while it was applied by itself. And
      // before anything is halted, which for a built-in plugin would be for nothing.
      const row = this.deps.plugins.get(id);
      if (!row) throw new PluginNotFound(id);
      if (!row.updateReady) throw new PluginLifecycleError(`"${id}" has no update waiting. ${row.version ? `v${row.version} is` : "It is"} the version on disk.`, 409);
      return this.halting(id);
    });
  }

  /** The same, if nobody would notice: it halts nothing. Undefined when somebody would, or there is nothing to apply. */
  whenIdle(id: string): Promise<PluginApplyResult | undefined> {
    return this.turn.run("apply", async () => {
      if (!this.deps.plugins.get(id)?.updateReady || !pluginIdle(await this.usage(id))) return undefined;
      return this.outcome(id, this.groupOf(id), await this.deps.plugins.reload(id), [], []);
    });
  }

  private groupOf(id: string): string[] {
    return this.deps.plugins.restartsWith(id).map((p) => p.id);
  }

  private async halting(id: string): Promise<PluginApplyResult> {
    const { plugins, pause } = this.deps;
    const group = this.groupOf(id);
    const halted = new Set<string>();
    let plugin: PluginInfo | undefined;
    let notResumed: string[] = [];
    try {
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const busy = (await this.usage(id)).chats.filter((c) => c.working && !halted.has(c.id));
        if (!busy.length) break;
        await Promise.all(busy.map(async (c) => {
          if (await pause.haltForUpdate(c.id, id)) halted.add(c.id);
        }));
      }
      plugin = await plugins.reload(id);
    } finally {
      // Going down with the server, they stay halted: the next start lets them go (`resumeLeftHalted`).
      if (!plugins.goingDown) {
        notResumed = await pause.resumeAfterUpdate([...halted], !plugin || !!plugin.updateError || plugin.status !== "active");
      }
    }
    for (const chatId of notResumed) log.warn("chat halted for a plugin update not resumed", { plugin: id, chatId });
    return this.outcome(id, group, plugin, [...halted], notResumed);
  }

  /** `group` is what restarted, by id. Any of them can have had an update of its own waiting. */
  private outcome(id: string, group: string[], plugin: PluginInfo, halted: string[], notResumed: string[]): PluginApplyResult {
    const why = (p: PluginInfo): string | undefined =>
      p.updateError ?? (p.status === "active" || !p.enabled ? undefined : p.error ?? "it did not start");
    const others = group.filter((other) => other !== id).flatMap((other) => {
      const row = this.deps.plugins.get(other);
      const error = row && why(row);
      return error ? [{ name: row.name, error }] : [];
    });
    const error = why(plugin);
    return { plugin, ...(error ? { error } : {}), others, halted, notResumed };
  }
}
