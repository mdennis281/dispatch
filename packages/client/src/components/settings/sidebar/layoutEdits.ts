/**
 * What the layout editor does to a layout, one pure function per button.
 *
 * All of them take a layout with every control placed (see {@link placeAll}) and
 * return a new one. A control is always in one place, so moving it anywhere takes it
 * out of where it was, the hidden list included.
 */
import {
  BUILTIN_SIDEBAR_LAYOUT,
  CONTROLS_GROUP,
  type SidebarGroup,
  type SidebarLayout,
} from "@dispatch/shared";

const mapGroup = (layout: SidebarLayout, id: string, to: (g: SidebarGroup) => SidebarGroup): SidebarLayout => ({
  ...layout,
  groups: layout.groups.map((g) => (g.id === id ? to(g) : g)),
});

/** `list` with `item` moved `by` places, or `list` itself when there is no such place. */
function shift<T>(list: T[], from: number, by: number): T[] {
  const to = from + by;
  if (from < 0 || to < 0 || to >= list.length) return list;
  const next = list.filter((_, i) => i !== from);
  next.splice(to, 0, list[from]!);
  return next;
}

const without = (layout: SidebarLayout, control: string): SidebarLayout => ({
  ...layout,
  groups: layout.groups.map((g) => (g.controls.includes(control) ? { ...g, controls: g.controls.filter((c) => c !== control) } : g)),
  hidden: layout.hidden.filter((c) => c !== control),
});

/** The layout as it is drawn: what is in no group is written at the end of Controls. */
export function placeAll(layout: SidebarLayout | undefined, controls: readonly { id: string }[]): SidebarLayout {
  const from = layout ?? BUILTIN_SIDEBAR_LAYOUT;
  const mentioned = new Set([...from.hidden, ...from.groups.flatMap((g) => g.controls)]);
  const unplaced = controls.filter((c) => !mentioned.has(c.id)).map((c) => c.id);
  return mapGroup(from, CONTROLS_GROUP, (g) => ({ ...g, controls: [...g.controls, ...unplaced] }));
}

/**
 * `next`, or `saved` when they come to the same sidebar.
 *
 * Moving something there and back must leave nothing unsaved. It must not write the
 * built-in layout into a file either, which is what `saved` being undefined stands for.
 */
export function settle(
  next: SidebarLayout,
  saved: SidebarLayout | undefined,
  controls: readonly { id: string }[],
): SidebarLayout | undefined {
  return JSON.stringify(next) === JSON.stringify(placeAll(saved, controls)) ? saved : next;
}

export const moveGroup = (layout: SidebarLayout, id: string, by: number): SidebarLayout => ({
  ...layout,
  groups: shift(layout.groups, layout.groups.findIndex((g) => g.id === id), by),
});

export const addGroup = (layout: SidebarLayout, id: string, label: string): SidebarLayout => ({
  ...layout,
  groups: [...layout.groups, { id, label, controls: [] }],
});

export const renameGroup = (layout: SidebarLayout, id: string, label: string): SidebarLayout =>
  mapGroup(layout, id, (g) => ({ ...g, label }));

/** Its controls go to the end of Controls. */
export function removeGroup(layout: SidebarLayout, id: string): SidebarLayout {
  const orphans = layout.groups.find((g) => g.id === id)?.controls ?? [];
  const rest = { ...layout, groups: layout.groups.filter((g) => g.id !== id) };
  return forgetDefault(mapGroup(rest, CONTROLS_GROUP, (g) => ({ ...g, controls: [...g.controls, ...orphans] })), id);
}

/** @param id Home or Apps: see `canHideSidebarGroup`. */
export function setGroupHidden(layout: SidebarLayout, id: string, hidden: boolean): SidebarLayout {
  const next = mapGroup(layout, id, ({ hidden: _, ...g }) => (hidden ? { ...g, hidden: true } : g));
  return hidden ? forgetDefault(next, id) : next;
}

/** Put a control at the end of a group, wherever it is now. */
export const placeControl = (layout: SidebarLayout, control: string, group: string): SidebarLayout =>
  mapGroup(without(layout, control), group, (g) => ({ ...g, controls: [...g.controls, control] }));

/** Move a control within its group. */
export const moveControl = (layout: SidebarLayout, control: string, by: number): SidebarLayout => ({
  ...layout,
  groups: layout.groups.map((g) => ({ ...g, controls: shift(g.controls, g.controls.indexOf(control), by) })),
});

export function hideControl(layout: SidebarLayout, control: string): SidebarLayout {
  const next = without(layout, control);
  return { ...next, hidden: [...next.hidden, control] };
}

/** @param group undefined for the last one opened. */
export function setDefaultOpen({ defaultOpen: _, landing, ...layout }: SidebarLayout, group: string | undefined): SidebarLayout {
  // In the order they are read back in: `settle` compares the two as text.
  return { ...layout, ...(group ? { defaultOpen: group } : {}), ...(landing ? { landing } : {}) };
}

/** @param home whether switching project shows its Home page. */
export const setLanding = ({ landing: _, ...layout }: SidebarLayout, home: boolean): SidebarLayout =>
  home ? layout : { ...layout, landing: "chat" };

const forgetDefault = (layout: SidebarLayout, group: string): SidebarLayout =>
  layout.defaultOpen === group ? setDefaultOpen(layout, undefined) : layout;
