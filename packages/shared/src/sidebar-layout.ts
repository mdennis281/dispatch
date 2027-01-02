/**
 * The sidebar's groups, as somebody arranged them.
 *
 * A layout is saved in the app settings, in a project's `project.yaml`, in both or
 * in neither. A project's REPLACES the app's: nothing is merged, so what one file
 * says is the whole answer. Neither means {@link BUILTIN_SIDEBAR_LAYOUT}.
 *
 * It refers to controls by id and knows nothing about them. The registry is the
 * client's (`lib/controls.ts`), it differs between projects, and plugins add to it
 * after first paint. So an id with no control behind it is kept and not drawn, and
 * a control the layout never mentions is drawn at the end of Controls. That second
 * rule is how a control from a later release reaches somebody with a saved layout.
 */
import * as z from "zod";

/** Holds the chats. Always there, and always drawn. */
export const CHATS_GROUP = "chats";
/** Holds the project's sub-apps. May be hidden. */
export const APPS_GROUP = "apps";
/** Holds the controls nobody has placed, so it is always in a layout. */
export const CONTROLS_GROUP = "controls";
/** The control of the project's overview page, the one a layout can say something about: see `landing`. */
export const HOME_CONTROL = "home";

export interface SidebarGroup {
  id: string;
  label: string;
  /** Control ids, in order. Empty for Chats and Apps, which hold rows of their own. */
  controls: string[];
  /** Apps only. */
  hidden?: true;
}

export interface SidebarLayout {
  groups: SidebarGroup[];
  /** Controls taken out of the sidebar on purpose. One in no list at all is not hidden. */
  hidden: string[];
  /** The group open on load and on switching project. Absent: the last one opened. */
  defaultOpen?: string;
  /**
   * What switching project shows. Absent: its Home page, unless that control is hidden.
   * "chat": no page, which is how it was before there was a Home.
   *
   * Apart from `defaultOpen`, because that is about the sidebar and this is about what
   * is beside it: the chat list next to the overview is what most people want to land on.
   */
  landing?: "chat";
}

const BUILTIN_LABEL: Record<string, string> = {
  [CONTROLS_GROUP]: "Controls",
  [APPS_GROUP]: "Apps",
  [CHATS_GROUP]: "Chats",
};

/** A group that every layout has, and that nobody can delete. */
export const isBuiltinSidebarGroup = (id: string): boolean => Object.hasOwn(BUILTIN_LABEL, id);
/** A group that controls can be put in. */
export const holdsControls = (id: string): boolean => id !== CHATS_GROUP && id !== APPS_GROUP;

const builtin = (id: string): SidebarGroup => ({ id, label: BUILTIN_LABEL[id]!, controls: [] });

/** What a sidebar looks like when nobody has arranged one. Never written to a file as such. */
export const BUILTIN_SIDEBAR_LAYOUT: SidebarLayout = {
  groups: [CONTROLS_GROUP, APPS_GROUP, CHATS_GROUP].map(builtin),
  hidden: [],
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** YAML reads `id: 1` as a number, and somebody who wrote that meant "1". */
const text = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");

const texts = (v: unknown): string[] => (Array.isArray(v) ? v.map(text).filter(Boolean) : []);

/**
 * A usable layout out of whatever was saved, or undefined when it is not one at all.
 *
 * Repairs rather than refuses, because both files are edited by hand and hold far
 * more than this: a duplicate id must not cost somebody the rest of their settings.
 * It never drops a control id: at worst the control turns up in Controls.
 */
export function readSidebarLayout(raw: unknown): SidebarLayout | undefined {
  if (!isRecord(raw)) return undefined;
  const landing = text(raw.landing) === "chat";
  // `{}`, or a misspelt `grops:`. Read as a layout it would be the built-in one, and
  // a project would replace the app's with that because of a typo.
  if (!Array.isArray(raw.groups) && !Array.isArray(raw.hidden) && !text(raw.defaultOpen) && !landing) return undefined;

  const hidden = [...new Set(texts(raw.hidden))];
  // Each control is in one place. Hidden wins over placed, and the first group wins over the next.
  const taken = new Set(hidden);
  const groups = new Map<string, SidebarGroup>();
  let homeGroup: "shown" | "hidden" | undefined;
  (Array.isArray(raw.groups) ? raw.groups : []).forEach((entry: unknown, i) => {
    // `- chats` is how anybody would write a group that has nothing but an id.
    const from = isRecord(entry) ? entry : { id: entry };
    const id = text(from.id) || (isRecord(entry) ? `group-${i + 1}` : "");
    if (!id) return;
    // For one release (#832) Home was a group of its own, which never held a control, and
    // the editor wrote it into every layout it saved. See below for what becomes of it.
    if (id === HOME_CONTROL && texts(from.controls).length === 0) {
      homeGroup ??= from.hidden === true ? "hidden" : "shown";
      return;
    }
    let group = groups.get(id);
    if (!group) {
      // Only Chats and Apps are named by what they hold; the others by whoever arranged them.
      const label = holdsControls(id) ? text(from.label) : "";
      group = isBuiltinSidebarGroup(id) ? builtin(id) : { id, label: id, controls: [] };
      if (label) group.label = label;
      if (id === APPS_GROUP && from.hidden === true) group.hidden = true;
      groups.set(id, group);
    }
    if (!holdsControls(id)) return;
    for (const control of texts(from.controls)) {
      if (taken.has(control)) continue;
      taken.add(control);
      group.controls.push(control);
    }
  });

  const ordered = [...groups.values()];
  if (!groups.has(CONTROLS_GROUP)) ordered.unshift(builtin(CONTROLS_GROUP));
  for (const id of [APPS_GROUP, CHATS_GROUP]) if (!groups.has(id)) ordered.push(builtin(id));
  // Hidden it meant no Home, and that must hold. Shown it was usually the first thing in
  // the sidebar, so the control is first in Controls and not at the end like a new one.
  if (homeGroup && !taken.has(HOME_CONTROL)) {
    if (homeGroup === "hidden") hidden.push(HOME_CONTROL);
    else ordered.find((g) => g.id === CONTROLS_GROUP)!.controls.unshift(HOME_CONTROL);
  }

  const defaultOpen = text(raw.defaultOpen);
  return {
    groups: ordered,
    hidden,
    ...(ordered.some((g) => g.id === defaultOpen) ? { defaultOpen } : {}),
    ...(landing ? { landing: "chat" as const } : {}),
  };
}

/**
 * The field as the settings and the manifest hold it. It cannot fail: a schema that
 * could would take the whole of `config.json` or `project.yaml` down with it.
 */
export const SidebarLayoutSchema = z.unknown().transform(readSidebarLayout);

/** One group as it is drawn, with its controls looked up. */
export interface DrawnSidebarGroup<C> {
  id: string;
  label: string;
  controls: C[];
}

/**
 * The groups to draw, in order.
 *
 * @param controls every control there is right now, in the registry's order.
 * @param hasApps false for the global project, which has no repo to run apps from.
 */
export function drawSidebarGroups<C extends { id: string }>(
  layout: SidebarLayout | undefined,
  controls: readonly C[],
  hasApps: boolean,
): DrawnSidebarGroup<C>[] {
  const { groups, hidden } = layout ?? BUILTIN_SIDEBAR_LAYOUT;
  const byId = new Map(controls.map((c) => [c.id, c]));
  const mentioned = new Set([...hidden, ...groups.flatMap((g) => g.controls)]);
  const unplaced = controls.filter((c) => !mentioned.has(c.id));
  return groups
    .filter((g) => g.id !== APPS_GROUP || (hasApps && !g.hidden))
    .map((g) => ({
      id: g.id,
      label: g.label,
      controls: [
        ...g.controls.flatMap((id) => byId.get(id) ?? []),
        ...(g.id === CONTROLS_GROUP ? unplaced : []),
      ],
    }))
    .filter((g) => !holdsControls(g.id) || g.controls.length > 0);
}

/** Whether switching to a project with this layout opens its Home page. Hiding the control is how Home is turned off. */
export const landsOnHome = (layout: SidebarLayout | undefined): boolean =>
  layout?.landing !== "chat" && !layout?.hidden.includes(HOME_CONTROL);
