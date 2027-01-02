/**
 * When you were last in each project, on this device, so that its Home page can say
 * what has happened since.
 *
 * Being away is having another project open or this window hidden. A short absence does
 * not count: it would replace "since yesterday" with "since a minute ago" on the way
 * back from a glance at something else, which is exactly when you go on reading.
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

function load(): Record<string, number> {
  try {
    const raw: unknown = JSON.parse(localStore()?.getItem(KEY) ?? "{}");
    return raw && typeof raw === "object"
      ? Object.fromEntries(Object.entries(raw).filter((e): e is [string, number] => typeof e[1] === "number"))
      : {};
  } catch {
    return {};
  }
}

let seen = load();
/** Take in what other windows wrote, which is as true as what this one knows. */
const refresh = () => void (seen = { ...seen, ...load() });

let here: { id: string; at: number } | null = null;

interface LastVisit {
  /** The start of the last absence from a project that was long enough. */
  since: Record<string, number>;
}

export const useLastVisit = create<LastVisit>(() => ({ since: {} }));

export function leave(projectId: string | null, now = Date.now()): void {
  if (!projectId || (here?.id === projectId && now - here.at < GLANCE_MS)) return;
  refresh();
  seen[projectId] = now;
  try {
    localStore()?.setItem(KEY, JSON.stringify(seen));
  } catch {
    /* quota / private mode: it is remembered for as long as the page is open */
  }
}

export function arrive(projectId: string | null, now = Date.now()): void {
  here = projectId ? { id: projectId, at: now } : null;
  refresh();
  const left = projectId ? seen[projectId] : undefined;
  if (!projectId || left === undefined || now - left < AWAY_MS) return;
  useLastVisit.setState((s) => ({ since: { ...s.since, [projectId]: left } }));
}

// From here and not from the page, which is not on screen when you leave.
useProjects.subscribe((now, before) => {
  if (now.activeProjectId === before.activeProjectId) return;
  leave(before.activeProjectId);
  arrive(now.activeProjectId);
});
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    const { activeProjectId } = useProjects.getState();
    if (document.visibilityState === "hidden") leave(activeProjectId);
    else arrive(activeProjectId);
  });
}
