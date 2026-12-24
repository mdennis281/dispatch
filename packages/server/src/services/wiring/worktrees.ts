/**
 * A worktree's life around the service that makes and removes them: noticing
 * the ones an agent made, removing the ones that landed, and what goes with a
 * removed one (its checkpoints, its MCP ports). Retention sits here too, because
 * most of what it deletes is what those leave behind.
 */
import { CheckpointService } from "../checkpoint.js";
import type { ServiceOverrides, Services } from "../container.js";
import { RetentionService } from "../retention.js";
import { WorktreeDetector } from "../worktree-detector.js";
import { WorktreeReaper } from "../worktree-reaper.js";

type Built = "checkpoints" | "worktreeDetector" | "worktreeReaper" | "retention";

export type WorktreeWiringDeps = Pick<Services, "store" | "bus" | "broker" | "worktrees" | "terminals" | "runner" | "artifacts"> & {
  overrides: Pick<ServiceOverrides, Built>;
  deleteChat: (chatId: string) => Promise<void>;
};

/** Also sets the four hooks `worktrees` calls when it creates or removes one. */
export function wireWorktrees(
  { store, bus, broker, worktrees, terminals, runner, artifacts, overrides, deleteChat }: WorktreeWiringDeps,
): Pick<Services, Built> {
  const checkpoints =
    overrides.checkpoints ?? new CheckpointService({ store, bus });
  // Detects worktrees the AGENT creates during a turn (`pnpm worktree` / `git
  // worktree add` via Bash) and attaches them to the owning chat — the manager
  // never creates them for the agent, so it has to discover them post-turn.
  const worktreeDetector =
    overrides.worktreeDetector ??
    new WorktreeDetector({ store, bus, worktrees });
  // Keep the detector's baseline in step with MANAGER-side removals: `remove()`
  // detaches the chat record outside the detector, so evict the path from `known`
  // or a worktree recreated at the same path would never be re-attributed.
  worktrees.onWorktreeRemoved = (path) => worktreeDetector.forget(path);
  // The other end of a worktree's life. The detector notices trees appearing;
  // this removes the ones whose branch has landed and which nothing is standing
  // in — the step of the loop that previously only ever happened when a human
  // noticed the disk filling up. Constructed with the live shell + subApp
  // registries so "a dev server is running out of that directory" is a gate
  // rather than a surprise.
  const worktreeReaper =
    overrides.worktreeReaper ??
    new WorktreeReaper({
      store,
      bus,
      worktrees,
      terminals,
      runners: runner,
      // Read per pass, not at boot: a toggle in Settings has to take effect
      // without a restart, or it reads as broken.
      policy: async () => {
        const s = await store.getSettings();
        return {
          enabled: s.worktreeCleanup?.enabled ?? true,
          deleteBranch: s.worktreeCleanup?.deleteBranch ?? true,
        };
      },
    });
  // Removing a worktree retires the checkpoints taken in it — the one removal
  // path the reaper, the UI and the `worktree` tool all share.
  worktrees.checkpoints = checkpoints;
  // What nothing else ever deletes. `deleteChat` is the route's own full path,
  // which needs the whole container, so it arrives already bound.
  const retention =
    overrides.retention ??
    new RetentionService({
      store,
      checkpoints,
      artifacts,
      deleteChat,
      isBusy: (chatId) => {
        const status = broker.getStatus(chatId);
        return (
          status === "running" ||
          status === "waiting" ||
          status === "awaiting-input" ||
          status === "queued"
        );
      },
    });
  // Removing a worktree hands its MCP ports back. Assigned here rather than
  // injected because the broker that owns the leases is built after `worktrees`.
  worktrees.mcpPorts = broker.mcpPorts;
  // …and creating one warms its MCP servers, on the port that checkout just
  // leased, so the first tool call in a fresh worktree isn't a cold boot. Taken
  // FROM the broker rather than built here, so the worktree hook and the
  // `prewarm_mcp` tool can never disagree about which port a checkout got.
  worktrees.mcpPrewarm = broker.mcpPrewarm;
  return { checkpoints, worktreeDetector, worktreeReaper, retention };
}
