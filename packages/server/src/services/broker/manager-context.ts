/**
 * The context Dispatch's own MCP tools run against, bound to one session. What a
 * property is absent for, the tools behind it are not offered at all.
 */
import type { ProjectPaths } from "@dispatch/cli/core";
import {
  isGlobalProject,
  realProjects,
  type Project,
  type ResolvedReviewAgent,
  type ResolvedWorkflow,
  type SshKeyRequestPayload,
} from "@dispatch/shared";
import type { EventBus } from "../../bus.js";
import { createAuthoringEditor } from "../mcp/authoring-editor.js";
import { overrideConsentPrompt, type ManagerMcpBroker, type ManagerMcpContext } from "../mcp/manager-mcp.js";
import { createMcpConfigEditor } from "../mcp/mcp-config-editor.js";
import { createModeEditor } from "../mcp/mode-editor.js";
import { catalogFault } from "../pr-registry.js";
import type { ManagerMcpTerminals } from "../mcp/workspace-tools.js";
import { projectAtPath } from "../project-create.js";
import type { SessionBroker } from "../session-broker.js";
import type { SshKeyQuestion } from "../ssh-keys/service.js";
import type { LiveSession, RecordUse } from "./live-session.js";
import type { SessionMcp } from "./mcp-servers.js";
import type { SessionServices } from "./options.js";
import {
  freshReviewRoundCap,
  makeGithubBinding,
  makePrApprovalBinding,
  makePrCreateBinding,
  makePrRegistryBinding,
} from "./pr-bindings.js";
import type { SessionDirs } from "./repo-resolver.js";
import { BUILTIN_MODE_PERMISSION } from "./session-policy.js";
import {
  artifactsFor,
  runnerFor,
  terminalsFor,
  worktreesFor,
  type TerminalChoices,
} from "./workspace-bindings.js";

/**
 * The broker, for what a tool reaches through it. Some of the fields are only
 * there once `attach` has run, after the broker is built, so they are read off it
 * here rather than passed as values. Which of them decide what is BOUND, and are read when the
 * session is built, and which are read when a tool is CALLED differs per
 * binding; `session-setup.test.ts` tells the two apart.
 */
export type ContextBroker = ManagerMcpBroker &
  Pick<
    SessionBroker,
    | "mcpPrewarm"
    | "armPrWatch"
    | "onReviewRequested"
    | "onPrSnapshot"
    | "prRegistry"
    | "spawnChat"
    | "messenger"
    | "wakes"
    | "schedules"
    | "resources"
    | "plugins"
    | "browserPreviewStatus"
    | "requestSecret"
    | "listSecrets"
    | "deleteSecret"
    | "requestApproval"
    | "requestExemption"
    | "checkSpawnNesting"
    | "consentToSpawn"
    | "consentToSchedule"
    | "setMode"
    | "setPersona"
    | "setTerminalLocation"
  >;

/** The broker's private methods a tool needs, handed over one by one. */
export interface ContextInternals {
  recordUse: RecordUse;
  askSshKey(
    payload: SshKeyRequestPayload,
    question: SshKeyQuestion,
    signal?: AbortSignal,
  ): Promise<{ answer: string } | { answer: null; message?: string }>;
  projectForChat(chatId: string): Promise<Project | null>;
  /** Spread into a terminal result, so it adds nothing when there is no port. */
  forwardedPorts(chatId: string): Pick<Awaited<ReturnType<ManagerMcpTerminals["run"]>>, "ports">;
  ensureRegistered(chatId: string): Promise<void>;
}

export interface ManagerContextInput {
  session: LiveSession;
  project: Project | null;
  cwd: string | undefined;
  /** Where git runs for this chat, asked per call. */
  dirs: SessionDirs;
  workflow: ResolvedWorkflow;
  /** Who this session reviews as, when the project has a reviewer. */
  reviewer: { policy: ResolvedReviewAgent; reviewers: string[]; token?: string } | null | undefined;
  canApprovePr: boolean;
  canCreatePr: boolean;
  mcp: Pick<SessionMcp, "browserMcp" | "takeoverServers">;
  terminalChoices: TerminalChoices;
  /** The project's manifest dirs, or null when there is nowhere safe to write. */
  projectConfigPaths: ProjectPaths | null;
  services: SessionServices;
  bus: EventBus;
  broker: ContextBroker;
  own: ContextInternals;
  now: () => number;
}

/**
 * Register Dispatch's own in-process MCP servers on EVERY session so the
 * agent can self-pace (mcp__dispatch-session__wait,
 * mcp__dispatch-chat__wait_for_chat) and drive persistent named shells
 * (mcp__dispatch-workspace__terminal). Merged alongside any
 * project-configured MCP servers; the session's abort signal cancels any
 * in-flight wait on stop/fork.
 */
export function buildManagerContext(input: ManagerContextInput): ManagerMcpContext {
  const { session, cwd, dirs, workflow, reviewer, canCreatePr } = input;
  const { mcp, projectConfigPaths, services, broker, own } = input;
  const { projectId } = session;
  return {
    chatId: session.chatId,
    bus: input.bus,
    broker,
    // Don't just refuse what the mode denies — don't HAND IT OVER. For
    // Dispatch's own tools absence beats a veto: a veto needs the runtime
    // to report the call under a name the policy recognises, which is a
    // capability ACP cannot provide, and absence needs nothing. The guard
    // stays for the harness-native tools nothing here can unregister.
    toolPolicy: { allowedTools: session.allowedTools, disallowedTools: session.deniedTools },
    // So `run_subapp` can name the tool that opens the URL it returns.
    browserServers: Object.keys(mcp.browserMcp),
    ...(mcp.takeoverServers.length && broker.browserPreviewStatus
      ? {
          browserTakeover: {
            servers: mcp.takeoverServers,
            status: () => broker.browserPreviewStatus!(session.chatId),
          },
        }
      : {}),
    terminals: terminalsFor(input),
    worktrees: worktreesFor(input),
    // Bind the memory runner to this session's project, so remember/recall/
    // forget just name the fact (scoped to the chat's project).
    issues:
      services.issues && projectId
        ? { tracker: () => services.issues!.forProject(projectId) }
        : undefined,
    artifacts: artifactsFor(input),
    ssh:
      services.sshKeys && session.projectId
        ? services.sshKeys.bind({
            chatId: session.chatId,
            projectId: session.projectId,
            projectName: async () => (await services.store.projectOrNull(session.projectId!))?.name,
            ask: (payload, question, signal) => own.askSshKey(payload, question, signal),
          })
        : undefined,
    secrets: services.secrets
      ? {
          request: (input, signal) => broker.requestSecret(session.chatId, input, signal),
          list: () => broker.listSecrets(session.chatId),
          remove: (input) => broker.deleteSecret(session.chatId, input),
        }
      : undefined,
    memory: memoryFor(input),
    // Bind the PR watcher to this session's default cwd. The poll is one
    // GraphQL call and needs an explicit owner/name, so resolve it from cwd
    // ONCE (cached, and never cached as a failure — see makeRepoResolver).
    // The agent may still pass an explicit repo override on any call. The
    // project's reviewer list rides along so `request_review` has a default —
    // the same list `create_pr` asks on the first round.
    // The PR catalog, so every PR tool can freeze a card into its result.
    prRegistry:
      services.github && broker.prRegistry
        ? makePrRegistryBinding(
            broker.prRegistry,
            services.github,
            dirs,
            session.chatId,
            reviewer?.policy.login,
            reviewer?.policy,
          )
        : undefined,
    github: githubFor(input),
    prApproval: prApprovalFor(input),
    // The PR-CREATION surface — bound wherever change ships through a PR, so
    // the guard's refusal of a raw `gh pr create` always has a path to name.
    prCreate:
      services.github && canCreatePr
        ? makePrCreateBinding(services.github, dirs, session.chatId, {
            trunk: session.trunk ?? "main",
            reviewers: askedReviewers(input),
            draft: workflow.pr.draft,
            expectReview: workflow.reviewLoop,
            arm: broker.armPrWatch,
          })
        : undefined,
    // Bind the subApp launcher to this session's project so `run_subapp` can
    // list/start/stop apps and resolve (or create) a worktree per branch.
    // Re-warm this chat's OWN checkout — the same servers, resolved against
    // the same cwd and leased ports the session's MCPs use, so what it boots
    // is what they then adopt.
    prewarm:
      broker.mcpPrewarm && projectId && cwd
        ? {
            run: async () => {
              const proj = await own.projectForChat(session.chatId);
              return proj ? broker.mcpPrewarm!.prewarm(proj, cwd) : [];
            },
          }
        : undefined,
    runner: runnerFor(input),
    chats: chatsFor(input),
    // Bind the MCP-config editor to the project's RESOLVED config dir, NOT
    // this session's cwd: config a server is added to must land where the
    // project actually keeps it, or it vanishes with the throwaway worktree.
    // `configPathsFor` returns null when there is nowhere safe to write, and
    // an unbound editor is the right answer to that — the agent is told the
    // tool is unavailable instead of writing under the server's own cwd.
    mcpConfig: projectConfigPaths ? createMcpConfigEditor(projectConfigPaths) : undefined,
    // Authoring is offered even without a project: the `global` scope is a
    // machine-wide dir that exists regardless, and a projectless session
    // still benefits from reading what's shipped. `hasProject` is what
    // decides the default scope and refuses a project-scoped write.
    authoring: services.authored
      ? createAuthoringEditor({
          authored: services.authored,
          configPaths: projectConfigPaths,
          getConfig: () =>
            projectId && services.projectConfig?.getConfig
              ? (services.projectConfig.getConfig(projectId) ?? null)
              : null,
        })
      : undefined,
    // Modes, bound alongside the prose: a `.dispatch/modes/` file for the
    // project scope, the `.data` store for global — the same store the
    // Settings UI and `GET /api/modes` read, so a mode written here is one
    // the composer's picker can see. The built-in table rides along so
    // `mode_list` can name the ids the broker falls back to.
    modes: services.authored
      ? createModeEditor({
          store: services.store,
          configPaths: projectConfigPaths,
          builtin: BUILTIN_MODE_PERMISSION,
          // The fourth home: listed read-only, so `mode_list` names what the
          // picker offers and `mode_write` cannot be talked into "editing" one.
          pluginModes: () => broker.plugins?.modes() ?? [],
        })
      : undefined,
    // The escape hatch for a guard that has stranded this chat. Bound ONLY
    // where the guard actually refuses things (`guard: "deny"`) — on `warn`
    // or `off` nothing is blocked, so a tool for un-blocking it would be an
    // invitation to ask for permission nobody needed to give.
    exemptions:
      workflow.guard === "deny"
        ? {
            request: (input) => broker.requestExemption(session.chatId, input),
            list: () => session.exemptions,
          }
        : undefined,
    // Read-only inspection of the whole store. Deliberately NOT scoped to
    // this chat's project — the point is to reach work that happened
    // somewhere else. Only `project_info`'s default is bound to the caller,
    // so omitting `project` means "mine" rather than "all of them".
    inspect: services.inspect
      ? {
          findChats: (q) => services.inspect!.findChats(q),
          readChat: (q) => services.inspect!.readChat(q),
          projectInfo: (q) => services.inspect!.projectInfo(q, projectId),
          projectList: (instance) => services.inspect!.projectList(instance),
        }
      : undefined,
    projects: projectsFor(input),
    messaging: messagingFor(input),
    wakes: wakesFor(input),
    schedules: schedulesFor(input),
    resources: resourcesFor(input),
    signal: session.abortController?.signal,
    onSteer: (listener) => {
      session.steerListeners.add(listener);
      return () => session.steerListeners.delete(listener);
    },
    // Plugins' tools, served beside these under `dispatch-plugin-<id>`. The
    // SAME policy as Dispatch's own: a tool the mode denies is not listed.
    pluginTools: services.pluginTools?.bind({
      chatId: session.chatId,
      projectId: session.projectId,
      ...(cwd ? { cwd } : {}),
      toolPolicy: { allowedTools: session.allowedTools, disallowedTools: session.deniedTools },
      ...(session.abortController ? { signal: session.abortController.signal } : {}),
    }),
    now: input.now,
  };
}

/** The project's memory. The agent names the fact; the project is always this chat's. */
function memoryFor(input: ManagerContextInput): ManagerMcpContext["memory"] {
  const { session, services, own } = input;
  const { memory, memoryHistory } = services;
  const { projectId } = session;
  if (!memory || !projectId) return undefined;
  return {
    remember: (input) => memory.write(projectId, input),
    // Wrapped rather than passed straight through: the tool call
    // itself is already counted as a `manager` row, but that only
    // says "someone searched". What the page is asked is WHICH facts
    // keep coming back, which is only knowable from the result.
    recall: async (query, opts) => {
      const result = await memory.recall(projectId, query, opts);
      for (const m of result.matches) {
        own.recordUse({
          category: "memory",
          identifier: m.name,
          detail: "recalled",
        });
      }
      return result;
    },
    forget: (name) => memory.delete(projectId, name),
    findSimilar: (candidate, opts) =>
      memory.findSimilar(projectId, candidate, opts),
    // The curation half: inventory, exact search, and commit history.
    // Bound the same way — the agent names the fact, never the project.
    inventory: (opts) => memory.inventory(projectId, opts),
    grep: (opts) => memory.grep(projectId, opts),
    read: (name) => memory.read(projectId, name),
    history: memoryHistory
      ? (opts) => memoryHistory.forProject(projectId, opts)
      : undefined,
  };
}

/**
 * Who this project's PRs are put in front of. The resolved reviewer knows the
 * dedicated account's login; the workflow alone does not, and is only the answer
 * for a session with no project to resolve one from.
 */
function askedReviewers({ reviewer, workflow }: ManagerContextInput): string[] {
  return reviewer?.reviewers ?? workflow.pr.reviewers;
}

/** GitHub, as this session reviews and is reviewed. */
function githubFor(input: ManagerContextInput): ManagerMcpContext["github"] {
  const { session, dirs, reviewer, broker } = input;
  const { github } = input.services;
  if (!github) return undefined;
  return makeGithubBinding(
    github,
    dirs,
    session.chatId,
    askedReviewers(input),
    broker.onPrSnapshot,
    reviewer?.policy.enabled
      ? {
          post: true,
          token: reviewer.token,
          login: reviewer.policy.login,
          // Only self-review records a LOCAL request. A dedicated
          // account sits in GitHub's own reviewer queue, and a second
          // request here would give the sweep two ways to trigger one
          // review.
          requestLocal:
            reviewer.policy.identity === "self" && broker.prRegistry
              ? async (repo, n) => {
                  // The cap, recomputed from the diff THIS request is
                  // about. Under a `dynamic` policy the row's copy is
                  // only as fresh as the last sweep, and the order a
                  // growing PR arrives in — push, then request — is
                  // exactly the one that lands inside that window, so
                  // this confirms a spent cap against GitHub before
                  // letting it refuse.
                  const registry = broker.prRegistry;
                  const state = registry ? await registry.reviewAgent(repo, n).catch(catalogFault("reviewer state", { chatId: session.chatId, repo, number: n }))
                    : null;
                  // The REASON, not truthiness of the result: the
                  // registry answers with an object on every path now,
                  // so `Boolean(result)` called a spent cap a success —
                  // and a bare `.armed` would call an already-queued
                  // request a failure. Only the reason tells them apart.
                  return (
                    (await registry?.requestReviewAgent(repo, n, session.chatId, {
                      maxRounds: registry
                        ? await freshReviewRoundCap(
                            registry,
                            repo,
                            n,
                            reviewer.policy,
                            (state?.rounds ?? 0) - (state?.extraRounds ?? 0),
                            // This one ARMS a round. Worth a poll
                            // every time, in both directions.
                            { force: true },
                          )
                        : undefined,
                    })) ?? { armed: false, reason: "unknown-pr" }
                  );
                }
              : undefined,
        }
      : undefined,
    // Late-bound: the watcher is wired after this session's tools are.
    (chatId, repo, n) => broker.onReviewRequested?.(chatId, repo, n),
  );
}

/**
 * The PR-landing surface — bound ONLY when this project's workflow opted
 * into auto-merge, which is what makes `approve_pr` absent (not merely
 * discouraged) everywhere else.
 */
function prApprovalFor(input: ManagerContextInput): ManagerMcpContext["prApproval"] {
  const { session, dirs, workflow, canApprovePr, broker } = input;
  const { github } = input.services;
  if (!github || !canApprovePr) return undefined;
  return makePrApprovalBinding(
    github,
    dirs,
    session.chatId,
    workflow.mergeMethod,
    {
      // The project's declared bar, resolved once and handed over — so
      // what the human authored is exactly what gets enforced.
      requireChecks: workflow.pr.requireChecks,
      requireReview: workflow.pr.requireReview,
      reviewers: askedReviewers(input),
    },
    // An `allowNoReview`/`allowNoChecks` that actually suppresses a
    // blocker goes to the HUMAN on the ordinary permission channel.
    // Deliberately NOT routed through SELF_GATED_TOOLS: this gate is
    // conditional (almost every merge never reaches it), so the
    // generic canUseTool prompt for approve_pr must stay in place.
    (input) =>
      broker.requestApproval(session.chatId, {
        toolName: "approve_pr_override",
        ...overrideConsentPrompt(input, input.blockers),
        input: {
          number: input.number,
          title: input.title,
          url: input.url,
          overriding: input.blockers.map((b) => b.code),
        },
      }),
    broker.prRegistry
      ? (repo, n) => broker.prRegistry!.reviewAgent(repo, n)
      : undefined,
    session.projectId,
  );
}

/**
 * Spawning a sibling chat: resolve the target project, ASK THE HUMAN,
 * then create it. Bound only when the container wired `spawnChat` in.
 */
function chatsFor(input: ManagerContextInput): ManagerMcpContext["chats"] {
  const { session, services, broker } = input;
  const { projectId } = session;
  if (!broker.spawnChat) return undefined;
  return {
    resolveProject: async (id) => {
      const target = id || projectId;
      if (!target) return null;
      const proj = await services.store.projectOrNull(target);
      return proj ? { id: proj.id, name: proj.name } : null;
    },
    listProjects: async () =>
      realProjects(await services.store.listProjects()).map((p) => ({ id: p.id, name: p.name })),
    nesting: async ({ request, project: target }) =>
      broker.checkSpawnNesting(session.chatId, request, target),
    consent: async ({ request, project: target }) =>
      broker.consentToSpawn(session.chatId, request, target),
    spawn: async ({ request, project: target }) => {
      if (!broker.spawnChat) throw new Error("chat spawning is not wired in");
      return broker.spawnChat({
        request,
        project: target,
        parentChatId: session.chatId,
      });
    },
  };
}

/** Queued wakes. `from` is closed over for the reason {@link messagingFor} gives. */
function wakesFor({ session, broker }: ManagerContextInput): ManagerMcpContext["wakes"] {
  if (!broker.wakes) return undefined;
  return {
    queue: (wake) => broker.wakes!.queue({ from: session.chatId, ...wake }),
    list: () => broker.wakes!.visibleTo(session.chatId),
    cancel: (id) => broker.wakes!.cancel(id, session.chatId),
  };
}

/** The project's schedules. The global chat has no repo to keep them in. */
function schedulesFor({ session, project, broker }: ManagerContextInput): ManagerMcpContext["schedules"] {
  const { projectId } = session;
  if (!broker.schedules || !projectId || isGlobalProject(projectId)) return undefined;
  return {
    list: () => broker.schedules!.list(projectId),
    consent: (request) =>
      broker.consentToSchedule(session.chatId, request, { id: projectId, name: project?.name ?? projectId }),
    write: (schedule) => broker.schedules!.write(projectId, schedule),
    remove: (id) => broker.schedules!.remove(projectId, id),
  };
}

/** What chats use. Any chat can be read; only this one's processes can be stopped. */
function resourcesFor({ session, broker }: ManagerContextInput): ManagerMcpContext["resources"] {
  const { resources } = broker;
  if (!resources) return undefined;
  return { ...resources, projectId: session.projectId, stop: (ids) => resources.stop(ids, session.chatId) };
}

/** Registering a project. */
function projectsFor(input: ManagerContextInput): ManagerMcpContext["projects"] {
  const { services } = input;
  const { createProject } = services;
  if (!createProject) return undefined;
  return {
    create: async (input) => {
      // One repo, one project — see `projectAtPath`. The UI's form
      // steers you off a duplicate; an agent has no form.
      const dupe = projectAtPath(await services.store.listProjects(), input.repoPath);
      if (dupe) {
        throw new Error(
          `${input.repoPath} is already the project "${dupe.name}" (id ${dupe.id})`,
        );
      }
      const p = await createProject({ ...input });
      return {
        id: p.id,
        name: p.name,
        repoPath: p.repoPath,
        worktreeRoot: p.worktreeRoot,
        ...(p.defaultBranch ? { defaultBranch: p.defaultBranch } : {}),
      };
    },
  };
}

/**
 * Cross-chat messaging. `from` is CLOSED OVER rather than passed as an
 * argument, so there is no way for a tool call to send under another
 * chat's name — attribution is the thing that makes this write path safe
 * without a consent card, and an argument would make it forgeable.
 */
function messagingFor(input: ManagerContextInput): ManagerMcpContext["messaging"] {
  const { session, broker, own, services } = input;
  if (!broker.messenger) return undefined;
  return {
    send: ({ to, message, delivery }) =>
      broker.messenger!.send({ from: session.chatId, to, message, delivery }),
    ask: ({ to, question, timeoutMs, signals, onWaiting }) =>
      broker.messenger!.ask({
        from: session.chatId,
        to,
        question,
        timeoutMs,
        signals,
        onWaiting,
      }),
    reply: ({ askId, answer }) =>
      broker.messenger!.reply({ from: session.chatId, askId, answer }),
    state: (chatId) => broker.messenger!.state(chatId),
    // The posture writes go straight to the broker rather than through
    // the messenger: nothing lands in the target's transcript, so there
    // is no row to attribute and no send to rate-limit. What they share
    // with messaging is the reach — a session touching a chat that
    // isn't its own — which is why they are gated together.
    setMode: async (chatId, modeId) => {
      await own.ensureRegistered(chatId);
      return { permissionMode: await broker.setMode(chatId, modeId) };
    },
    setPersona: async (chatId, personaId) => {
      await own.ensureRegistered(chatId);
      await broker.setPersona(chatId, personaId);
    },
    ...(services.terminalBackends?.chatLocation
      ? {
          terminalLocation: async (chatId: string) => {
            if (!(await services.store.getChat(chatId))) {
              throw new Error(`No chat "${chatId}" exists. Find the right id with chat_find.`);
            }
            return services.terminalBackends!.chatLocation!({ chatId });
          },
          setTerminalLocation: async (chatId: string, location: string | null) => {
            await own.ensureRegistered(chatId);
            const self = chatId === session.chatId;
            const title = self ? undefined : (await services.store.chatOrNull(session.chatId))?.title;
            return broker.setTerminalLocation(
              chatId,
              location,
              self ? { kind: "self" } : { kind: "chat", chatId: session.chatId, ...(title ? { title } : {}) },
            );
          },
        }
      : {}),
  };
}
