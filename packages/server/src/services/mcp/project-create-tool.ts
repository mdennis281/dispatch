/**
 * `project_create` — register a project with Dispatch. The create itself is the
 * route's `createProject`; this is only the tool.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { textResult } from "./tool-result.js";
import { tool } from "./tool-kit.js";
import type { ManagerMcpContext } from "./manager-mcp.js";

/** What `project_create` passes down — the Add project form's fields. */
export interface ProjectCreateInput {
  name: string;
  repoPath: string;
  worktreeRoot: string;
  defaultBranch?: string;
  initRepo: boolean;
}

/** The project the create made, as the tool reports it back. */
export interface ProjectCreated {
  id: string;
  name: string;
  repoPath: string;
  worktreeRoot: string;
  defaultBranch?: string;
}

/**
 * Registering a new project (omitted → no `project_create`). The same
 * `createProject` the REST route runs, so an agent's create is the UI's create.
 * Throws with a message the tool hands back verbatim on a refused create.
 */
export interface ManagerMcpProjects {
  create(input: ProjectCreateInput): Promise<ProjectCreated>;
}

export function createProjectCreateTools(ctx: ManagerMcpContext) {
  const projectCreate = tool(
    "project_create",
    "Register a NEW project with Dispatch — what Add project does in the UI. Use it " +
      "when the human asks for a new project, or a repo they want to work in isn't " +
      "a project yet (check project_list first: one repo, one project). By default " +
      "it also creates the directory and runs `git init` when the path isn't already " +
      "inside a repo; an existing checkout is adopted untouched. Returns the new " +
      "project's id — pass it to spawn_chat to start work there.",
    {
      name: z.string().min(1).describe("Display name, e.g. 'rea'."),
      repoPath: z
        .string()
        .min(1)
        .describe("ABSOLUTE path to the repo root, e.g. 'C:\\Users\\me\\projects\\rea' or '/home/me/rea'."),
      initRepo: z
        .boolean()
        .optional()
        .describe(
          "Create the folder and `git init` it if it isn't already in a repo (default true). " +
            "A path already inside a repo is never touched either way.",
        ),
      worktreeRoot: z
        .string()
        .optional()
        .describe("Where task worktrees go, relative to the repo (default '.worktrees', as in the UI)."),
      defaultBranch: z
        .string()
        .optional()
        .describe(
          "The trunk branch. Omit it and an adopted repo records the branch it currently " +
            "has checked out (main for a new one) — pass it when that isn't the trunk.",
        ),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.projects) {
        return textResult("Creating projects is not available in this session.", true);
      }
      try {
        const p = await ctx.projects.create({
          name: args.name.trim(),
          repoPath: args.repoPath.trim(),
          worktreeRoot: args.worktreeRoot?.trim() || ".worktrees",
          ...(args.defaultBranch?.trim() ? { defaultBranch: args.defaultBranch.trim() } : {}),
          initRepo: args.initRepo ?? true,
        });
        return textResult(
          [
            `Created project "${p.name}" (id ${p.id}).`,
            `  repo:      ${p.repoPath}`,
            `  worktrees: ${p.worktreeRoot}`,
            `  trunk:     ${p.defaultBranch ?? "main"}`,
            `Start work in it with spawn_chat({ projectId: "${p.id}", prompt }).`,
          ].join("\n"),
        );
      } catch (err) {
        return textResult(
          `Could not create that project: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  return { projectCreate };
}
