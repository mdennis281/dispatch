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
import { PluginNotFound } from "../plugins/service.js";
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
  sessions: () => Pick<SessionView, "chatId" | "harness" | "working" | "started" | "mcpServers">[];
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

    const sessions = this.deps.sessions();
    const providers = new Set(group.flatMap((p) => plugins.providersOf(p.id)));
    const servers = new Set(plugins.mcpServers().filter((s) => ids.has(s.pluginId)).map((s) => s.name));
    for (const s of sessions) {
      if (!s.started) continue;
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

    const other: string[] = [];
    const silent: string[] = [];
    await Promise.all(group.map(async ({ id: pluginId, name }) => {
      for (const chatId of this.deps.toolCallers(pluginId)) note(chatId, "tool");
      const said = await plugins.inUse(pluginId);
      if (!said) silent.push(name);
      for (const { what, chatId } of said ?? []) {
        if (chatId) note(chatId, "other", what);
        else other.push(what);
      }
    }));

    const working = new Set(sessions.filter((s) => s.working).map((s) => s.chatId));
    const chats = uses.size ? await this.deps.chats() : [];
    return {
      // A chat that is gone has nothing left to lose.
      chats: chats.filter((c) => uses.has(c.id)).map((c) => ({
        id: c.id, title: c.title, projectId: c.projectId,
        uses: [...uses.get(c.id)!.kinds], working: working.has(c.id), loses: uses.get(c.id)!.loses,
      })),
      other,
      silent: silent.sort(),
      restarts: group.filter((p) => p.id !== id).map((p) => p.name),
    };
  }

  /** Apply the update that is on disk: halt the chats at work with the plugin, restart it, let them go on. */
  apply(id: string): Promise<PluginApplyResult> {
    return this.turn.run("apply", () => this.applyNow(id));
  }

  /** The same, if nobody would notice. Undefined when somebody would, or there is nothing to apply. */
  whenIdle(id: string): Promise<PluginApplyResult | undefined> {
    return this.turn.run("apply", async () => {
      if (!this.deps.plugins.get(id)?.updateReady || !pluginIdle(await this.usage(id))) return undefined;
      return this.applyNow(id);
    });
  }

  private async applyNow(id: string): Promise<PluginApplyResult> {
    const { plugins, pause } = this.deps;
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
    const error = plugin.updateError ?? (plugin.status === "active" ? undefined : plugin.error ?? "it did not start");
    return { plugin, ...(error ? { error } : {}), halted: [...halted], notResumed };
  }
}
