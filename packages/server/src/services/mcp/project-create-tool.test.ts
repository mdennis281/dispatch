/**
 * `project_create` — the tool an agent uses to register a project, which before
 * this existed was a REST route no agent could reach (integration tokens are
 * fenced off it; the SPA wants a browser session). The create itself is the
 * route's `createProject`, covered by routes.test.ts; these pin the tool's
 * gating, its defaults, and the one-repo-one-project check.
 */
import { describe, it, expect, afterEach } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { MANAGER_TOOL_EXTERNAL } from "@dispatch/shared";
import { EventBus } from "../../bus.js";
import {
  createManagerTools,
  createManagerMcpServers,
  type ManagerMcpBroker,
  type ManagerMcpProjects,
  type ProjectCreateInput,
} from "./manager-mcp.js";
import { createProject, projectAtPath } from "../project-create.js";

const broker: ManagerMcpBroker = {
  has: () => false,
  getStatus: () => undefined,
  getContextUsage: async () => null,
  compact: () => {},
  markPrWatched: () => {},
  acquireSlot: async () => {},
  noteWaitingOn: () => {},
  askUser: async () => ({ status: "declined" }),
  requestHumanReview: async () => ({ status: "dismissed" }),
};

const ctx = (projects?: ManagerMcpProjects) => ({ chatId: "c1", bus: new EventBus(), broker, projects });

const text = (res: CallToolResult) => {
  const first = res.content[0];
  return first && first.type === "text" ? first.text : "";
};

/** Invoke a handler with only the keys the agent actually sent. */
const call = (handler: unknown, args: Record<string, unknown>) =>
  (handler as (a: never, extra: never) => Promise<CallToolResult>)(args as never, {} as never);

const registered = (servers: Record<string, unknown>) =>
  Object.values(servers).flatMap((s) =>
    Object.keys((s as { _registeredTools?: Record<string, unknown> })._registeredTools ?? {}),
  );

let tmp: string | undefined;
afterEach(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
  tmp = undefined;
});

describe("project_create gating", () => {
  it("is not offered when the session has no project-create binding", () => {
    expect(registered(createManagerMcpServers(ctx()))).not.toContain("project_create");
  });

  it("is served on dispatch-project when bound", () => {
    const servers = createManagerMcpServers(ctx({ create: async () => ({}) as never }));
    expect(registered(servers)).toContain("project_create");
  });

  it("is never offered to integrations — tokens are fenced off project create on purpose", () => {
    expect(MANAGER_TOOL_EXTERNAL.project_create).toBe(false);
  });
});

describe("project_create handler", () => {
  it("applies the Add project form's defaults and returns the id to spawn into", async () => {
    let got: ProjectCreateInput | undefined;
    const { projectCreate } = createManagerTools(
      ctx({
        create: async (input) => {
          got = input;
          return { id: "p_new", name: input.name, repoPath: input.repoPath, worktreeRoot: input.worktreeRoot };
        },
      }),
    );
    const res = await call(projectCreate.handler, { name: " rea ", repoPath: " C:\\p\\rea " });
    expect(res.isError).toBeFalsy();
    expect(got).toEqual({ name: "rea", repoPath: "C:\\p\\rea", worktreeRoot: ".worktrees", initRepo: true });
    expect(text(res)).toContain("id p_new");
    expect(text(res)).toContain('spawn_chat({ projectId: "p_new"');
  });

  it("passes initRepo:false and an explicit trunk through", async () => {
    let got: ProjectCreateInput | undefined;
    const { projectCreate } = createManagerTools(
      ctx({ create: async (input) => ((got = input), { id: "x", ...input }) }),
    );
    await call(projectCreate.handler, {
      name: "a",
      repoPath: "/r/a",
      initRepo: false,
      defaultBranch: "trunk",
      worktreeRoot: "../wt",
    });
    expect(got).toMatchObject({ initRepo: false, defaultBranch: "trunk", worktreeRoot: "../wt" });
  });

  it("reports a refused create as an error result, not a throw", async () => {
    const { projectCreate } = createManagerTools(
      ctx({
        create: async () => {
          throw new Error("could not create rel: repo path must be absolute");
        },
      }),
    );
    const res = await call(projectCreate.handler, { name: "a", repoPath: "rel" });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("repo path must be absolute");
  });

  it("end to end through the route's createProject: makes the folder, inits it, saves, announces", async () => {
    tmp = await mkdtemp(join(tmpdir(), "cm-project-create-"));
    const repoPath = join(tmp, "rea");
    const saved: unknown[] = [];
    const published: unknown[] = [];
    const inits: Array<[string, string | undefined]> = [];
    const scaffolded: string[] = [];
    const deps = {
      store: {
        saveProject: async (p: never) => (saved.push(p), p),
        listProjects: async () => [],
      },
      bus: { publish: (e: never) => void published.push(e) },
      git: { init: async (path: string, branch?: string) => void inits.push([path, branch]) },
      projectConfigArchive: { scaffold: async (id: string) => void scaffolded.push(id) },
    };
    const { projectCreate } = createManagerTools(
      ctx({
        create: async (input) => {
          const p = await createProject(deps as never, { ...input });
          return { id: p.id, name: p.name, repoPath: p.repoPath, worktreeRoot: p.worktreeRoot };
        },
      }),
    );
    const res = await call(projectCreate.handler, { name: "rea", repoPath });
    expect(res.isError).toBeFalsy();
    expect(existsSync(repoPath)).toBe(true);
    expect(inits).toEqual([[repoPath, "main"]]);
    expect(saved).toHaveLength(1);
    expect(published).toEqual([expect.objectContaining({ type: "project-update" })]);
    expect(scaffolded).toHaveLength(1);
  });
});

describe("projectAtPath — one repo, one project", () => {
  const projects = [{ id: "p1", name: "one", repoPath: "C:\\Users\\me\\projects\\rea" }];

  it("matches through trailing separators, case and slash direction on Windows", () => {
    expect(projectAtPath(projects, "c:/users/ME/projects/rea/", "win32")?.id).toBe("p1");
  });

  it("does NOT fold case on Linux, where /a/Foo and /a/foo are different repos", () => {
    const lin = [{ id: "p2", name: "two", repoPath: "/home/me/Rea" }];
    expect(projectAtPath(lin, "/home/me/rea", "linux")).toBeUndefined();
    expect(projectAtPath(lin, "/home/me/Rea/", "linux")?.id).toBe("p2");
  });

  it("finds nothing for a different repo", () => {
    expect(projectAtPath(projects, "C:\\Users\\me\\projects\\other", "win32")).toBeUndefined();
  });
});
