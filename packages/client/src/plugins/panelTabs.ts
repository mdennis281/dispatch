/** Tabs plugins add to the right panel (`host.slots.panelTab`). RightPanel draws them. */
import type { PanelTabDef } from "@dispatch/shared";
import { forgetPanelTab } from "../stores/layout.js";
import { leaving } from "./replacing.js";
import { add, slotKey, useSlots } from "./slots.js";

export function registerPanelTab(pluginId: string, def: PanelTabDef): () => void {
  const entry = { key: slotKey(pluginId, def.id), pluginId, def };
  const remove = add("panelTabs", entry);
  return () => {
    if (!useSlots.getState().panelTabs.includes(entry)) return;
    leaving(
      () => forgetPanelTab(entry.key, def.group),
      () => useSlots.getState().panelTabs.some((t) => t.key === entry.key),
    );
    remove();
  };
}
