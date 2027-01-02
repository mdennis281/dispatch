/**
 * What a session's tools can do to its machine: terminals, worktrees, sub-apps
 * and the artifact pane, each bound to one chat so the agent only names things.
 */
import { LOCAL_TERMINAL_BACKEND } from "@dispatch/shared";
import { logger } from "../../log.js";
import type { ManagerMcpContext } from "../mcp/manager-mcp.js";
import { samePath } from "../path-key.js";
import type { LiveSession } from "./live-session.js";
import type { ManagerContextInput } from "./manager-context.js";
import type { SessionServices } from "./options.js";

const log = logger("workspace-bindings");

/** What `TerminalBackendRegistry.locations` answers for one chat. */
export type TerminalChoices = Awaited<ReturnType<typeof terminalChoicesFor>>;

/**
 * Where this chat's agent may put each terminal. Read once per session
 * build, because it decides whether the tool offers `location` at all and a
 * tool's schema cannot change mid-session — so it is decided on what the
 * CONFIG allows (`offered`), never on what is up right now (`enabled`): a
 * host asleep at session build stayed unpickable after it woke. Each pick is
 * checked against the LIVE registry and config when it is made.
 */
export async function terminalChoicesFor(
  services: Pick<SessionServices, "terminals" | "terminalBackends">,
  session: LiveSession,
) {
  return services.terminals
    ? await services.terminalBackends
        ?.locations?.({ chatId: session.chatId, projectId: session.projectId })
        .catch(() => undefined)
    : undefined;
}

/**
 * Bind the terminal runner to this session's chat + default cwd (its
 * worktree, else the repo root), so the agent just picks a name.
 */
export function terminalsFor(input: ManagerContextInput): ManagerMcpContext["terminals"] {
  const { session, cwd, terminalChoices, services, own } = input;
  const { terminals, terminalBackends } = services;
  if (!terminals) return undefined;
  return {
    ...(terminalChoices?.offered ? { locations: terminalChoices.allowed } : {}),
    run: async (a) => {
      if (a.location) {
        const ok = await terminalBackends?.checkLocation?.(
          { chatId: session.chatId, projectId: session.projectId },
          a.location,
        );
        if (ok && !ok.ok) return { output: "", exitCode: null, cwd: cwd ?? "", error: ok.error };
      }
      const res = await terminals.run({
        chatId: session.chatId,
        projectId: session.projectId,
        origin: "agent",
        cwd,
        ...a,
      });
      return { ...res, ...own.forwardedPorts(session.chatId) };
    },
    tail: async (a) => ({
      ...(await terminals.tail(session.chatId, a.name, a.lines, {
        q: a.q,
        since: a.since,
        stream: a.stream,
      })),
      ...own.forwardedPorts(session.chatId),
    }),
    list: (a) =>
      terminals.catalog({
        scope: a.scope ?? "chat",
        chatId: session.chatId,
        projectId: session.projectId,
        q: a.q,
      }),
    waitForBackground: (name, signal) => terminals.waitForBackground(session.chatId, name, signal),
    backgroundOf: (name) => terminals.backgroundOf(session.chatId, name),
  };
}

/**
 * Bind the worktree catalog to this session's chat + project. `create`
 * records THIS chat as the owner, which is the whole reason the tool
 * exists; `list` defaults to this chat and widens on request.
 */
export function worktreesFor(input: ManagerContextInput): ManagerMcpContext["worktrees"] {
  const { session, project, services } = input;
  const { worktrees, terminalBackends } = services;
  if (!worktrees || !project) return undefined;
  return {
    create: (a) =>
      worktrees.create(project, a.branch, {
        chatId: session.chatId,
        base: a.base,
        label: a.label,
        origin: "tool",
      }),
    list: async (a) => {
      const scope = a.scope ?? "chat";
      const projects =
        scope === "all" ? await services.store.listProjects() : [project];
      return worktrees.listAll(projects, {
        scope,
        projectId: project.id,
        chatId: session.chatId,
        q: a.q,
      });
    },
    remove: (a) =>
      worktrees.remove(a.path, {
        force: a.force,
        chatId: session.chatId,
      }),
    terminalsElsewhere: async (path) => {
      try {
        const at = await terminalBackends?.chatLocation?.({ chatId: session.chatId, projectId: session.projectId });
        if (!at || at.current === LOCAL_TERMINAL_BACKEND) return undefined;
        const label = at.options.find((o) => o.id === at.current)?.label ?? at.current;
        // The first one is what a backend is given to start a shell in (`wiring/terminals.ts`).
        const first = (await services.store.getChat(session.chatId))?.worktrees[0];
        return { label, ...(first ? { startsIn: samePath(first, path) ? path : first } : {}) };
      } catch (err) {
        // The worktree is there either way, and this only words the advice about it.
        log.warn("could not tell where a new worktree's terminals run", { chatId: session.chatId, err });
        return undefined;
      }
    },
  };
}

/**
 * Bound to THIS chat: an artifact is published into the pane beside the
 * conversation that made it, so there is no chat argument to get wrong.
 */
export function artifactsFor(input: ManagerContextInput): ManagerMcpContext["artifacts"] {
  const { session, project, cwd, services } = input;
  const { artifacts } = services;
  if (!artifacts) return undefined;
  return {
    create: (input) => artifacts.create(session.chatId, input),
    update: (id, change) => artifacts.update(session.chatId, id, change),
    read: (id, version) => artifacts.read(session.chatId, id, version),
    list: () => artifacts.list(session.chatId),
    ...(cwd ? { cwd } : {}),
    // Where a `path` may point: the trees this chat already works in.
    // Read per call, so a worktree created mid-session counts.
    roots: async () => {
      const chat = await services.store.chatOrNull(session.chatId);
      return [cwd, project?.repoPath, ...(chat?.worktrees ?? [])].filter(
        (p): p is string => typeof p === "string" && p.length > 0,
      );
    },
  };
}

/** Launch, list and stop the project's sub-apps, on whichever branch the agent asks for. */
export function runnerFor(input: ManagerContextInput): ManagerMcpContext["runner"] {
  const { services, own } = input;
  const { runner, worktrees } = services;
  if (!runner || !worktrees) return undefined;
  return {
    overview: async (chatId) => {
      const proj = await own.projectForChat(chatId);
      if (!proj) return { subApps: [], running: [], branches: [] };
      const all = await runner.list();
      const running = all
        .filter((r) => r.projectId === proj.id)
        .map((r) => ({
          subAppId: r.subAppId,
          status: r.status,
          url: r.url,
          branch: r.branch,
          port: r.port,
        }));
      const branches = (await worktrees.listBranches(proj)).map((b) => ({
        name: b.name,
        current: !!b.isCurrent,
        hasWorktree: !!b.worktreePath,
      }));
      return {
        subApps: (proj.subApps ?? []).map((s) => ({
          id: s.id,
          name: s.name,
          ports: s.ports,
        })),
        running,
        branches,
      };
    },
    launch: async ({ chatId, subAppId, branch }) => {
      const proj = await own.projectForChat(chatId);
      if (!proj) throw new Error("no project for this chat");
      const subApp = (proj.subApps ?? []).find((s) => s.id === subAppId);
      if (!subApp) throw new Error(`subApp "${subAppId}" not found`);
      const b = branch || proj.defaultBranch || "main";
      const path = await worktrees.resolveLaunchPath(proj, b);
      const inst = await runner.start(path, subApp, {
        projectId: proj.id,
        chatId,
        branch: b,
      });
      return {
        subAppId: inst.subAppId,
        status: inst.status,
        url: inst.url,
        branch: inst.branch,
        port: inst.port,
      };
    },
    stop: async ({ chatId, subAppId, branch }) => {
      const proj = await own.projectForChat(chatId);
      if (!proj) return false;
      const all = await runner.list();
      const match = all.find(
        (r) =>
          r.projectId === proj.id &&
          r.subAppId === subAppId &&
          (!branch || r.branch === branch) &&
          (r.status === "starting" || r.status === "running"),
      );
      if (!match) return false;
      await runner.stop(match.id);
      return true;
    },
  };
}
