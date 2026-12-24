/**
 * Modes over HTTP, one definition at a time (routes/modes.ts).
 *
 * Its own module because `api.ts` is past the file-size ratchet. `update` takes
 * a patch and not a mode: an absent field is unchanged and `null` clears it, so
 * a caller can't empty a list by not knowing about it.
 */
import type { ModeCatalogEntry, ModeConfig, ModePatch } from "@dispatch/shared";
import { request } from "./api.js";

const at = (id: string, projectId?: string) =>
  `/api/modes/${encodeURIComponent(id)}${projectId ? `?project=${encodeURIComponent(projectId)}` : ""}`;

export const modesApi = {
  catalog: () => request<ModeCatalogEntry[]>("GET", "/api/mode-catalog"),
  create: (mode: Omit<ModeConfig, "id" | "scope">) =>
    request<ModeConfig>("POST", "/api/modes", { ...mode, scope: mode.projectId ? "project" : "global" }),
  update: (id: string, patch: ModePatch, projectId?: string) => request<ModeConfig>("PUT", at(id, projectId), patch),
  remove: (id: string, projectId?: string) => request<void>("DELETE", at(id, projectId)),
};
