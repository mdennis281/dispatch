/**
 * Pages plugins register (`host.slots.page`), as controls.
 *
 * A page becomes a `ControlDef` like the built-in ones, and that is all: the
 * sidebar, the More sheet, the palette and the layout editor list it because
 * they list controls (lib/controls.ts), not because they know about plugins.
 * The two parts of it that run plugin code beside the host's own, the icon and
 * the count, are drawn through `PluginSlot`, so a broken one costs itself.
 */
import { isValidElement } from "react";
import { isGlobalProject, type PageDef, type PluginProjectRef, type Project } from "@dispatch/shared";
import { useShallow } from "zustand/react/shallow";
import type { ControlDef } from "../lib/controls.js";
import { useProjects } from "../stores/projects.js";
import { forgetPage, pluginView } from "../stores/view.js";
import { PluginSlot } from "./PluginSlot.js";
import { add, slotKey, useSlots, type Registered } from "./slots.js";

/** The pages that went while their plugin is being replaced. They may be back in a moment. */
let away: Registered<PageDef>["key"][] | undefined;

/**
 * Until the returned function is called, somebody on a page that goes stays there. After
 * it, they are sent away if the new version has no such page.
 */
export function replacingPages(): () => void {
  const gone: string[] = (away = []);
  return () => {
    away = undefined;
    for (const key of gone) {
      if (!useSlots.getState().pages.some((p) => p.key === key)) forgetPage(pluginView(key));
    }
  };
}

/** A page's key is its control's id, which is what a saved layout holds. */
export function registerPage(pluginId: string, def: PageDef): () => void {
  // `composerControl` and `panelTab` take an element, so this is the slip to expect, and
  // React's own error for it names neither the plugin nor the field.
  if (!def.icon || isValidElement(def.icon)) {
    throw new Error(`page "${def.id}": icon must be a component (icon: Star), not an element (icon: <Star />)`);
  }
  const entry = { key: slotKey(pluginId, def.id), pluginId, def };
  const remove = add("pages", entry);
  return () => {
    // Called twice, it must not send somebody away from a page registered since.
    if (!useSlots.getState().pages.includes(entry)) return;
    if (away) away.push(entry.key);
    else forgetPage(pluginView(entry.key));
    remove();
  };
}

const controls = new WeakMap<Registered<PageDef>, ControlDef>();

/** The same object each time: its `icon` is a component, and a new one would be a new icon in the document. */
export function pageControl(entry: Registered<PageDef>): ControlDef {
  let control = controls.get(entry);
  if (!control) controls.set(entry, (control = toControl(entry)));
  return control;
}

function toControl(entry: Registered<PageDef>): ControlDef {
  const { key, pluginId, def } = entry;
  const Icon = def.icon;
  return {
    id: key,
    label: def.label,
    icon: ({ className }) => (
      <PluginSlot pluginId={pluginId} slot={`page ${def.id} icon`} fallback="none" render={() => <Icon className={className} />} args={[]} />
    ),
    view: pluginView(key),
    needsRepo: def.needsRepo,
    page: entry,
    palette: {
      subtitle: () => def.description ?? `from the plugin ${pluginId}`,
      keywords: `${def.keywords ?? ""} ${pluginId} plugin`,
    },
  };
}

/** What a plugin gets of a project. The global chat has a directory of its own, but it is no repo. */
export function projectRefOf({ id, name, repoPath }: Pick<Project, "id" | "name" | "repoPath">): PluginProjectRef {
  return { id, name, ...(repoPath && !isGlobalProject(id) ? { repoPath } : {}) };
}

/** The active project, as the same object until something a plugin can see changes. */
export function useProjectRef(): PluginProjectRef | null {
  return useProjects(
    useShallow((s) => {
      const project = s.projects.find((p) => p.id === s.activeProjectId);
      return project ? projectRefOf(project) : null;
    }),
  );
}

/** A plugin's count, or undefined when it is not one that can be shown. */
export function shownCount(count: unknown): number | undefined {
  return Number.isSafeInteger(count) && (count as number) > 0 ? (count as number) : undefined;
}
