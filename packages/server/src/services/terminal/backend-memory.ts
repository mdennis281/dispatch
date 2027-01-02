/** What is remembered of each terminal backend once its plugin is gone. */
import type { TerminalBackendFallback } from "@dispatch/shared";
import type { StateDb } from "../../store/db.js";

/** What the registry knows about a backend it has seen registered — kept after the plugin goes. */
export interface KnownTerminalBackend {
  id: string;
  label: string;
  pluginId?: string;
  fallback: TerminalBackendFallback;
  /** When it was last registered. */
  seenAt: number;
}

/** Durable {@link KnownTerminalBackend}s. Synchronous, because the state database is. */
export interface TerminalBackendMemory {
  remember(b: KnownTerminalBackend): void;
  recall(id: string): KnownTerminalBackend | undefined;
}

/** {@link TerminalBackendMemory} over the instance's `terminal_backend` table. */
export function stateDbBackendMemory(db: StateDb): TerminalBackendMemory {
  return {
    remember: (b) => {
      db.prepare(
        "INSERT INTO terminal_backend (id, label, plugin, fallback, seen_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(id) DO UPDATE SET label = excluded.label, plugin = excluded.plugin, " +
          "fallback = excluded.fallback, seen_at = excluded.seen_at",
      ).run(b.id, b.label, b.pluginId ?? null, b.fallback, b.seenAt);
    },
    recall: (id) => {
      const r = db.prepare("SELECT * FROM terminal_backend WHERE id = ?").get(id) as
        | { id: string; label: string; plugin: string | null; fallback: string; seen_at: number }
        | undefined;
      if (!r) return undefined;
      return {
        id: r.id,
        label: r.label,
        ...(r.plugin ? { pluginId: r.plugin } : {}),
        // A value this build does not know is read as the safer one.
        fallback: r.fallback === "local" ? "local" : "refuse",
        seenAt: r.seen_at,
      };
    },
  };
}
