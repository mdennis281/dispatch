/** A project: its record and config, memories, worktrees, PRs and Actions runs. */
import { api } from "../../lib/api.js";
import { useProjects } from "../projects.js";
import { usePanels } from "../panels.js";
import { usePrs } from "../prs.js";
import { useMemory } from "../memory.js";
import { useConfig } from "../config.js";
import type { Handlers } from "./handlers.js";

/**
 * The right panel holds the open project's rows, and every window hears every
 * project's events. So a new row needs the open project's id. A row on screen
 * takes any update about itself: two projects can be folders of one repo.
 */
const isOpen = (projectId: string | undefined): boolean =>
  projectId !== undefined && projectId === useProjects.getState().activeProjectId;

export const projectEvents = {
  "project-update": (evt) => {
    useProjects.getState().upsertProject(evt.project);
  },

  "project-config-update": (evt) => {
    // A managed repo's `.dispatch/` config was (re)loaded. Phase 1 syncs
    // the store (a `project-update` follows when authored fields change). Feed
    // the Project config view's store so it live-updates on a watcher edit /
    // scaffold / import. Refresh the agent/mode picker lists so config-authored
    // agents/modes appear/update live after an edit to `.dispatch/` (no
    // restart, next turn picks up).
    useConfig.getState().set(evt.projectId, {
      sourceDir: evt.sourceDir,
      config: evt.config,
      errors: evt.errors,
    });
    void Promise.all([api.agents.list(), api.modes.list()])
      .then(([agents, modes]) =>
        useProjects.getState().setConfigLists({ agents, modes }),
      )
      .catch(() => {
        /* best-effort — the next hydrate/reconnect will resync the pickers */
      });
  },

  "memory-update": (evt) => {
    // A memory was created/updated (agent `remember` or a panel edit) — upsert
    // it so the Memory panel live-updates without a refetch.
    useMemory.getState().upsert(evt.memory);
  },

  "memory-deleted": (evt) => {
    useMemory.getState().remove(evt.projectId, evt.name);
  },

  "worktree-update": (evt) => {
    // A detach sends an update that names no project.
    const shown = usePanels.getState().worktrees.some((w) => w.path === evt.worktree.path);
    if (shown || isOpen(evt.worktree.projectId)) usePanels.getState().upsertWorktree(evt.worktree);
  },

  "pr-update": (evt) => {
    // By url: the store matches PRs by number, and numbers repeat across repos.
    const shown = usePanels.getState().prs.some((p) => p.url === evt.pr.url);
    if (shown || isOpen(evt.projectId)) usePanels.getState().upsertPr(evt.pr);
  },

  // The catalog's live feed. Distinct from `pr-update` above, which is a
  // chat-scoped one-shot keyed by PR NUMBER — numbers collide across repos,
  // which is why the project-wide roster could never fold that one in.
  "pr-record-update": (evt) => {
    usePrs.getState().upsert(evt.record);
  },

  "workflow-update": (evt) => {
    const shown = usePanels.getState().workflowRuns.some((r) => r.id === evt.run.id);
    if (shown || isOpen(evt.projectId)) usePanels.getState().upsertRun(evt.run);
  },
} satisfies Partial<Handlers>;
