/**
 * Taking a plugin's browser half out of an open tab: everything it registered through its
 * host, undone. What it did by itself is for its `deactivate`.
 */
import type { ClientHost } from "@dispatch/shared";

export interface UnloadableHost {
  host: ClientHost;
  unload(): void;
}

/** `host`, with note kept of what is registered through it. */
export function unloadable(host: ClientHost): UnloadableHost {
  const undo = new Set<() => void>();
  let gone = false;
  const kept = <A extends unknown[]>(register: (...args: A) => () => void) => (...args: A): (() => void) => {
    // An `activate` that was still waiting for something. Let in now, it would hold the
    // name that its successor is about to ask for.
    if (gone) return () => {};
    const off = register(...args);
    const once = (): void => {
      if (undo.delete(once)) off();
    };
    undo.add(once);
    return once;
  };
  const { slots, engines, events, settings } = host;
  return {
    host: {
      ...host,
      slots: {
        composerControl: kept(slots.composerControl),
        settingsSection: kept(slots.settingsSection),
        panelTab: kept(slots.panelTab),
        chatBadge: kept(slots.chatBadge),
        ...(slots.page ? { page: kept(slots.page) } : {}),
      },
      engines: {
        dictation: { register: kept(engines.dictation.register) },
        tts: { register: kept(engines.tts.register) },
      },
      events: { on: kept(events.on) as typeof events.on, onPlugin: kept(events.onPlugin) },
      ...(settings ? { settings: { ...settings, onChange: kept(settings.onChange) } } : {}),
    },
    unload: () => {
      gone = true;
      for (const off of [...undo].reverse()) {
        try {
          off();
        } catch (err) {
          console.error(`[dispatch] plugin "${host.pluginId}": taking out something it registered failed:`, err);
        }
      }
    },
  };
}
