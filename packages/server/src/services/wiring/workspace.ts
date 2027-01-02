/**
 * What a chat works ON: its repository and worktrees, the PRs, CI and issues
 * around them, the pages it publishes, and the dev servers it runs. All of it is
 * built before the broker, whose tools reach for these.
 */
import type { OwnerEnvFor } from "../owner-tags.js";
import { expandSecretsOnly, latestArtifactVersion, resolveRetention, summarizeArtifactMeta, type ArtifactMeta } from "@dispatch/shared";
import { logger } from "../../log.js";
import { ArtifactService } from "../artifacts.js";
import { CheckpointService } from "../checkpoint.js";
import { CiService } from "../ci.js";
import { CommitMessageService, makeFakeCommitGenerator } from "../commit-message.js";
import type { ServiceOverrides, Services } from "../container.js";
import { GitService } from "../git.js";
import { GitHubService } from "../github.js";
import { GrowthService } from "../growth.js";
import { ProjectPulseService } from "../project-pulse.js";
import { IssueService } from "../issues/service.js";
import { PrRegistry } from "../pr-registry.js";
import { ProcessService } from "../processes.js";
import { RunnerService } from "../runner.js";
import { TrunkSyncService } from "../trunk-sync.js";
import { WorktreeService } from "../worktree.js";

const log = logger("services");

type Overridable =
  | "trunkSync" | "github" | "prRegistry" | "ci" | "issues" | "checkpoints" | "worktrees" | "git" | "growth" | "projectPulse"
  | "commitMessage" | "runner" | "processes";

export type WorkspaceWiringDeps =
  & Pick<Services, "store" | "bus" | "harnesses" | "projectConfig" | "secrets" | "sshKeys" | "terminals">
  & {
    overrides: Pick<ServiceOverrides, Overridable>;
    /** Built after the broker; only read when a process table is asked for. */
    processTracker: () => Services["processTracker"];
    ownerEnv: OwnerEnvFor;
  };

export type WorkspaceWiring = Pick<Services, Overridable | "artifacts">;

// Every browser preloads from this (and a pane following "latest" moves on
// it), so it carries the project — the preloader filters by project and
// must not do a chat lookup per event — and the expiry its cache honours.
export function announceArtifact(
  { store, bus }: Pick<Services, "store" | "bus">,
  chatId: string,
  meta: ArtifactMeta,
): void {
  void (async () => {
    const chat = await store.chatOrNull(chatId);
    if (!chat) return;
    const settings = await store.settingsOrNull();
    bus.publish({
      type: "artifact-updated",
      chatId,
      projectId: chat.projectId,
      artifactId: meta.id,
      version: latestArtifactVersion(meta),
      meta: summarizeArtifactMeta(meta),
      expiresAt: meta.updatedAt + resolveRetention(settings?.retention).artifactMs,
    });
  })().catch(log.swallow("artifact update not broadcast", { chatId, artifactId: meta.id }));
}

export function wireWorkspace(
  { store, bus, harnesses, projectConfig, secrets, sshKeys, terminals, overrides, ownerEnv, processTracker }: WorkspaceWiringDeps,
): WorkspaceWiring {
  // A merged PR means the trunk moved. Under the `review` profile the primary
  // checkout is never worked in, so nothing else would ever advance it — and the
  // next worktree cut from a stale base inherits the drift. Fires both for merges
  // we perform and for ones `watch_pr` observes the auto-merge job performing.
  const trunkSync =
    overrides.trunkSync ?? new TrunkSyncService({ store, bus, projectConfig });
  // GitHub control plane (PRs + Actions). Constructed before the broker so it can
  // back the session MCP's `watch_pr` checks / review-thread / merge-state polls.
  const github =
    overrides.github ??
    new GitHubService({
      bus,
      store,
      onMerged: ({ chatId }) => {
        void trunkSync.syncForChat(chatId, "merge").catch(log.swallow("trunk sync failed", { chatId }));
      },
    });
  // The PR catalog: rows for every tracked PR, fed by the one poll body. It owns
  // no timer — the sweep below and `watch_pr` both hand it what they read, which
  // is what keeps the app's picture of a PR and the agent's the same picture.
  const prRegistry =
    overrides.prRegistry ??
    new PrRegistry({
      store,
      bus,
      poll: (repo, number) => github.pollPrState(repo, number),
    });
  const ci =
    overrides.ci ?? new CiService({ resolveRepo: (project) => github.repoForProject(project) });
  const issues =
    overrides.issues ??
    new IssueService({
      getProject: (id) => store.projectOrNull(id),
      getConfig: (id) => projectConfig.getIssues(id),
    });
  const artifacts = new ArtifactService({
    dirFor: (chatId) => store.chatArtifactsDir(chatId),
    blobDirFor: (chatId) => store.chatArtifactBlobsDir(chatId),
    onWrite: (chatId, meta) => announceArtifact({ store, bus }, chatId, meta),
  });
  // Worktrees + subApp runner are constructed BEFORE the broker so the session
  // MCP's `run_subapp` tool can launch apps (and resolve/create worktrees).
  // Removing a worktree retires the checkpoints taken in it — the one removal
  // path the reaper, the UI and the `worktree` tool all share.
  const checkpoints =
    overrides.checkpoints ?? new CheckpointService({ store, bus });
  const worktrees = overrides.worktrees ?? new WorktreeService({ bus, store, checkpoints });
  // Working-copy git for the Source Control view. Stateless (every call is
  // scoped to a `repoPath` the route passes), so it needs no bus/store wiring.
  const git = overrides.git ?? new GitService();
  const growth = overrides.growth ?? new GrowthService();
  const projectPulse = overrides.projectPulse ?? new ProjectPulseService({ prs: prRegistry });
  const commitMessage =
    overrides.commitMessage ??
    new CommitMessageService({
      git,
      harnesses,
      settings: () => store.getSettings(),
      generateText: process.env.DISPATCH_FAKE_SDK === "1" ? makeFakeCommitGenerator() : undefined,
    });
  const runner =
    overrides.runner ??
    new RunnerService({
      store,
      bus,
      expandSecrets: (projectId, value) => expandSecretsOnly(value, secrets.resolverFor(projectId)),
      sshEnv: (projectId, base) => sshKeys.projectEnv(projectId, base),
      ownerEnv,
    });
  // OS-level port/pid inspector + bulk kill: reaps orphaned dev-server
  // grandchildren the runner records lost track of (server restart, half-killed
  // tree) and surfaces what's actually squatting a project's ports.
  // …and, via `terminals`, attributes a listener on ANY port to the chat whose
  // shell started it — the only way an agent's own dev server on a port nobody
  // declared is visible at all.
  const processes =
    overrides.processes ??
    new ProcessService({
      store,
      terminals,
      // Pruning a kill set reads the tracker's latest sweep: anything a
      // stale table gets wrong there is re-checked by `alive`. The tracker is
      // built later (it needs the broker) and only called after construction.
      procTable: async () => (await processTracker().read()).rows,
      // The panel's listing takes a FRESH sweep: a dev server started after
      // the last one has no edge to its shell yet and would list as an
      // orphan. The panel scans on open and on refresh, not on a timer, and
      // the sweep refreshes the tracker for every other reader too.
      listingTable: async () => (await processTracker().read(true)).rows,
    });
  return {
    trunkSync, github, prRegistry, ci, issues, artifacts, checkpoints, worktrees, git, growth, projectPulse, commitMessage,
    runner, processes,
  };
}
