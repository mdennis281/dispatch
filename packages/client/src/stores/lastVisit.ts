/**
 * When you were last in each project, on this device, so that its Home page can say
 * what has happened since.
 *
 * Being away is having another project open or this window hidden. A short absence does
 * not count, and a reload is one: it would replace "since yesterday" with "since a minute
 * ago" on the way back from a glance at something else, which is exactly when you go on
 * reading.
 */
import { create } from "zustand";
import { localStore } from "../lib/localStore.js";
import { useProjects } from "./projects.js";

const KEY = "dispatch:project-seen";
export const AWAY_MS = 15 * 60_000;
/**
 * A project that was up for less was not visited. A reconnect passes through the one
 * another window picked last, on the way back to this window's own (stores/hydrate.ts).
 */
export const GLANCE_MS = 1000;

interface Visit {
  left: number;
  /** The start of the last absence that was long enough. */
  since?: number;
}

function load(): Record<string, Visit> {
  try {
    const raw: unknown = JSON.parse(localStore()?.getItem(KEY) ?? "{}");
    return raw && typeof raw === "object"
      ? Object.fromEntries(Object.entries(raw).filter((e): e is [string, Visit] => typeof e[1]?.left === "number"))
      : {};
  } catch {
    return {};
  }
}

let visits = load();

/** One project's, over whatever other windows wrote: that is as true as what this one knows. */
function change(projectId: string, to: (known: Visit | undefined) => Visit | undefined): Visit | undefined {
  visits = { ...visits, ...load() };
  const next = to(visits[projectId]);
  if (!next || next === visits[projectId]) return next;
  visits[projectId] = next;
  try {
    localStore()?.setItem(KEY, JSON.stringify(visits));
  } catch {
    /* quota / private mode: it is remembered for as long as the page is open */
  }
  return next;
}

interface LastVisit {
  since: Record<string, number>;
}

export const useLastVisit = create<LastVisit>(() => ({ since: {} }));

let here: { id: string; at: number } | null = null;

export function leave(projectId: string | null, now = Date.now()): void {
  if (!projectId || (here?.id === projectId && now - here.at < GLANCE_MS)) return;
  change(projectId, (known) => ({ ...known, left: now }));
}

export function arrive(projectId: string | null, now = Date.now()): void {
  here = projectId ? { id: projectId, at: now } : null;
  if (!projectId) return;
  const since = change(projectId, (known) => (known && now - known.left >= AWAY_MS ? { ...known, since: known.left } : known))?.since;
  if (since !== undefined) useLastVisit.setState((s) => ({ since: { ...s.since, [projectId]: since } }));
}

const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

// From here and not from the page, which is not on screen when you leave.
useProjects.subscribe((now, before) => {
  // Nobody is looking, so nobody switched: hiding the window was when you left.
  if (now.activeProjectId === before.activeProjectId || hidden()) return;
  leave(before.activeProjectId);
  arrive(now.activeProjectId);
});
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    const { activeProjectId } = useProjects.getState();
    if (hidden()) leave(activeProjectId);
    else arrive(activeProjectId);
  });
}
