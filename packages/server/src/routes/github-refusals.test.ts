/**
 * What the CI, GitHub, PR and issue routes answer when they refuse, or when
 * `gh` does. Recorded, not written: see http/answers.testkit.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Chat } from "@dispatch/shared";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { claudeOnlyRegistry, seedDefaultProvider } from "../harness/registry.testkit.js";
import { answers, type Ask } from "../http/answers.testkit.js";
import { CiService } from "../services/ci.js";
import { GitHubService, type ExecaLike } from "../services/github.js";
import { IssueService } from "../services/issues/service.js";

let dir: string;
let app: FastifyInstance;
let store: Store;

/** What the next `gh` says, by the first of these its arguments contain. A string is a success. */
type Said = string | { exitCode?: number; stderr: string; timedOut?: true } | Error;
let gh: Record<string, Said>;

const exec: ExecaLike = async (file, args = [], options) => {
  if (file === "git") {
    // Only p1 has a remote to read issues from.
    const here = args.includes("get-url") && options?.cwd?.endsWith("p1");
    return { exitCode: here ? 0 : 2, stdout: here ? "https://github.com/acme/widgets.git" : "", stderr: "" };
  }
  const line = [file, ...args].join(" ");
  const key = Object.keys(gh).find((k) => line.includes(k));
  const said = key === undefined ? "" : gh[key]!;
  if (said instanceof Error) throw said;
  return typeof said === "string"
    ? { exitCode: 0, stdout: said, stderr: "" }
    : { stdout: "", ...said };
};
const REPO = { "repo view": "acme/widgets" };
const refuses = (stderr: string): Said => ({ exitCode: 1, stderr });
/** What the runner hands back for a program that hung, and for one that never ran: no exit code. */
const HUNG: Said = { stderr: "", timedOut: true };
const NOT_RUN: Said = { stderr: "" };
const shown = (answer: Said): string => (answer instanceof Error ? answer.message : JSON.stringify(answer));
/** Something inside failing that nobody planned for. */
const bug = () => new TypeError("Cannot read properties of undefined (reading 'secret')");

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-github-refusals-"));
  store = new Store(join(dir, "data"), join(dir, "config"));
  await store.init();
  await seedDefaultProvider(store);
  const bus = new EventBus();
  const github = new GitHubService({ bus, store, exec });
  app = await buildApp({ store, bus, config: {
    port: 0, host: "127.0.0.1", dataDir: join(dir, "data"), configDir: join(dir, "config"),
    maxActiveSessions: 1, idleSessionMinutes: 30,
  }, serviceOverrides: {
    harnesses: claudeOnlyRegistry(),
    github,
    ci: new CiService({ exec, resolveRepo: (p) => github.repoForProject(p) }),
    issues: new IssueService({ exec, getProject: (id) => store.projectOrNull(id), getConfig: () => null }),
  } });
  for (const id of ["p1", "bare"]) {
    await mkdir(join(dir, id));
    await store.saveProject({ id, name: id, repoPath: join(dir, id), worktreeRoot: "wt", subApps: [], createdAt: 1 });
  }
  await store.saveChat({
    id: "c1", projectId: "p1", title: "c1", modeId: "default", effort: "medium", harness: "claude",
    worktrees: [], prs: [], createdAt: 1,
  } as Chat);
});

beforeEach(() => {
  gh = { ...REPO };
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const ask = (asks: Ask[]) => answers(app, asks, { [dir]: "<dir>" });

describe("ci", () => {
  it("answers a request it cannot read", async () => {
    expect(await ask([
      "GET /api/projects/nope/ci",
      "GET /api/projects/..%2Fx/ci",
      "GET /api/projects/p1/ci/workflows/abc/dispatch",
      "GET /api/projects/p1/ci/workflows/0/dispatch",
      "GET /api/projects/nope/ci/workflows/abc/dispatch",
      ["POST /api/projects/p1/ci/workflows/7/dispatch"],
      ["POST /api/projects/p1/ci/workflows/7/dispatch", { ref: "" }],
      ["POST /api/projects/p1/ci/workflows/7/dispatch", { ref: "  " }],
      ["POST /api/projects/p1/ci/workflows/7/dispatch", { ref: 5 }],
      ["POST /api/projects/p1/ci/workflows/7/dispatch", { ref: "main", inputs: { a: 1 } }],
      ["POST /api/projects/p1/ci/workflows/7/dispatch", { ref: "main", inputs: null }],
      ["POST /api/projects/p1/ci/workflows/7/dispatch", { ref: "main", inputs: { "a b": "1" } }],
      ["POST /api/projects/p1/ci/workflows/abc/dispatch", { ref: "main" }],
      ["POST /api/projects/nope/ci/workflows/7/dispatch", {}],
      "GET /api/projects/p1/ci/runs?workflowId=abc",
      "GET /api/projects/p1/ci/runs?page=0",
      "GET /api/projects/p1/ci/runs?perPage=1.5",
      "GET /api/projects/nope/ci/runs?page=0",
      "GET /api/projects/p1/ci/runs/abc",
      "GET /api/projects/p1/ci/runs/abc/jobs",
      "GET /api/projects/p1/ci/runs/abc/artifacts",
      ["POST /api/projects/p1/ci/runs/abc/rerun"],
      ["POST /api/projects/p1/ci/runs/5/rerun", { failedOnly: "yes" }],
      ["POST /api/projects/p1/ci/runs/5/rerun", { failedOnly: null }],
      ["POST /api/projects/p1/ci/runs/5/rerun", [1]],
      ["POST /api/projects/p1/ci/runs/abc/cancel"],
      "GET /api/projects/p1/ci/jobs/abc/logs",
      ["POST /api/projects/p1/ci/jobs/abc/rerun"],
    ])).toMatchInlineSnapshot(`
      "404 GET /api/projects/nope/ci | project not found
      404 GET /api/projects/..%2Fx/ci | project not found
      400 GET /api/projects/p1/ci/workflows/abc/dispatch | invalid workflow id "NaN"
      400 GET /api/projects/p1/ci/workflows/0/dispatch | invalid workflow id "0"
      404 GET /api/projects/nope/ci/workflows/abc/dispatch | project not found
      400 POST /api/projects/p1/ci/workflows/7/dispatch | [ { "expected": "string", "code": "invalid_type", "path": [ "ref" ], "message": "Invalid input: expected string, received undefined" } ]
      400 POST /api/projects/p1/ci/workflows/7/dispatch {"ref":""} | [ { "origin": "string", "code": "too_small", "minimum": 1, "inclusive": true, "path": [ "ref" ], "message": "Too small: expected string to have >=1 characters" …
      502 POST /api/projects/p1/ci/workflows/7/dispatch {"ref":"  "} | dispatch: a ref is required
      400 POST /api/projects/p1/ci/workflows/7/dispatch {"ref":5} | [ { "expected": "string", "code": "invalid_type", "path": [ "ref" ], "message": "Invalid input: expected string, received number" } ]
      400 POST /api/projects/p1/ci/workflows/7/dispatch {"ref":"main","inputs":{"a":1}} | [ { "expected": "string", "code": "invalid_type", "path": [ "inputs", "a" ], "message": "Invalid input: expected string, received number" } ]
      400 POST /api/projects/p1/ci/workflows/7/dispatch {"ref":"main","inputs":null} | [ { "expected": "record", "code": "invalid_type", "path": [ "inputs" ], "message": "Invalid input: expected record, received null" } ]
      502 POST /api/projects/p1/ci/workflows/7/dispatch {"ref":"main","inputs":{"a b":"1"}} | dispatch: invalid input name "a b"
      400 POST /api/projects/p1/ci/workflows/abc/dispatch {"ref":"main"} | invalid workflow id "NaN"
      400 POST /api/projects/nope/ci/workflows/7/dispatch {} | [ { "expected": "string", "code": "invalid_type", "path": [ "ref" ], "message": "Invalid input: expected string, received undefined" } ]
      400 GET /api/projects/p1/ci/runs?workflowId=abc | workflowId, page and perPage must be positive integers
      400 GET /api/projects/p1/ci/runs?page=0 | workflowId, page and perPage must be positive integers
      400 GET /api/projects/p1/ci/runs?perPage=1.5 | workflowId, page and perPage must be positive integers
      400 GET /api/projects/nope/ci/runs?page=0 | workflowId, page and perPage must be positive integers
      400 GET /api/projects/p1/ci/runs/abc | invalid run id "NaN"
      400 GET /api/projects/p1/ci/runs/abc/jobs | invalid run id "NaN"
      400 GET /api/projects/p1/ci/runs/abc/artifacts | invalid run id "NaN"
      400 POST /api/projects/p1/ci/runs/abc/rerun | invalid run id "NaN"
      400 POST /api/projects/p1/ci/runs/5/rerun {"failedOnly":"yes"} | [ { "expected": "boolean", "code": "invalid_type", "path": [ "failedOnly" ], "message": "Invalid input: expected boolean, received string" } ]
      400 POST /api/projects/p1/ci/runs/5/rerun {"failedOnly":null} | [ { "expected": "boolean", "code": "invalid_type", "path": [ "failedOnly" ], "message": "Invalid input: expected boolean, received null" } ]
      400 POST /api/projects/p1/ci/runs/5/rerun [1] | [ { "expected": "object", "code": "invalid_type", "path": [], "message": "Invalid input: expected object, received array" } ]
      400 POST /api/projects/p1/ci/runs/abc/cancel | invalid run id "NaN"
      400 GET /api/projects/p1/ci/jobs/abc/logs | invalid job id "NaN"
      400 POST /api/projects/p1/ci/jobs/abc/rerun | invalid job id "NaN""
    `);
  });

  it("answers what the provider refuses", async () => {
    gh = { ...REPO, "/runs/5/cancel": refuses("gh: Cannot cancel a workflow run that is completed. (HTTP 409)") };
    const said = [await ask([["POST /api/projects/p1/ci/runs/5/cancel"]])];
    const reads = [
      "GET /api/projects/p1/ci",
      "GET /api/projects/p1/ci/workflows",
      "GET /api/projects/p1/ci/runs",
      "GET /api/projects/p1/ci/runs/5",
      "GET /api/projects/p1/ci/runs/5/jobs",
      "GET /api/projects/p1/ci/jobs/5/logs",
    ];
    for (const answer of [refuses("gh: Not Found (HTTP 404)"), refuses(""), "<html>", HUNG, NOT_RUN, bug()]) {
      gh = { ...REPO, "gh api": answer };
      said.push(`-- ${shown(answer)}`, await ask(reads));
    }
    expect(said.join("\n")).toMatchInlineSnapshot(`
      "502 POST /api/projects/p1/ci/runs/5/cancel | Cannot cancel a workflow run that is completed. (HTTP 409)
      -- {"exitCode":1,"stderr":"gh: Not Found (HTTP 404)"}
      200 GET /api/projects/p1/ci | ok
      404 GET /api/projects/p1/ci/workflows | gh: Not Found (HTTP 404)
      404 GET /api/projects/p1/ci/runs | gh: Not Found (HTTP 404)
      404 GET /api/projects/p1/ci/runs/5 | gh: Not Found (HTTP 404)
      404 GET /api/projects/p1/ci/runs/5/jobs | gh: Not Found (HTTP 404)
      200 GET /api/projects/p1/ci/jobs/5/logs | ok
      -- {"exitCode":1,"stderr":""}
      200 GET /api/projects/p1/ci | ok
      502 GET /api/projects/p1/ci/workflows | gh api failed (exit 1)
      502 GET /api/projects/p1/ci/runs | gh api failed (exit 1)
      502 GET /api/projects/p1/ci/runs/5 | gh api failed (exit 1)
      502 GET /api/projects/p1/ci/runs/5/jobs | gh api failed (exit 1)
      502 GET /api/projects/p1/ci/jobs/5/logs | gh api failed (exit 1)
      -- "<html>"
      200 GET /api/projects/p1/ci | ok
      502 GET /api/projects/p1/ci/workflows | gh api repos/acme/widgets/actions/workflows?per_page=100: invalid JSON (SyntaxError: Unexpected token '<', "<html>" is not valid JSON)
      502 GET /api/projects/p1/ci/runs | gh api repos/acme/widgets/actions/runs?per_page=25&page=1: invalid JSON (SyntaxError: Unexpected token '<', "<html>" is not valid JSON)
      502 GET /api/projects/p1/ci/runs/5 | gh api repos/acme/widgets/actions/runs/5: invalid JSON (SyntaxError: Unexpected token '<', "<html>" is not valid JSON)
      502 GET /api/projects/p1/ci/runs/5/jobs | gh api repos/acme/widgets/actions/runs/5/jobs?filter=latest&per_page=100: invalid JSON (SyntaxError: Unexpected token '<', "<html>" is not valid JSON)
      200 GET /api/projects/p1/ci/jobs/5/logs | ok
      -- {"stderr":"","timedOut":true}
      200 GET /api/projects/p1/ci | ok
      502 GET /api/projects/p1/ci/workflows | gh api failed (exit undefined)
      502 GET /api/projects/p1/ci/runs | gh api failed (exit undefined)
      502 GET /api/projects/p1/ci/runs/5 | gh api failed (exit undefined)
      502 GET /api/projects/p1/ci/runs/5/jobs | gh api failed (exit undefined)
      502 GET /api/projects/p1/ci/jobs/5/logs | gh api failed (exit undefined)
      -- {"stderr":""}
      200 GET /api/projects/p1/ci | ok
      502 GET /api/projects/p1/ci/workflows | gh api failed (exit undefined)
      502 GET /api/projects/p1/ci/runs | gh api failed (exit undefined)
      502 GET /api/projects/p1/ci/runs/5 | gh api failed (exit undefined)
      502 GET /api/projects/p1/ci/runs/5/jobs | gh api failed (exit undefined)
      502 GET /api/projects/p1/ci/jobs/5/logs | gh api failed (exit undefined)
      -- Cannot read properties of undefined (reading 'secret')
      200 GET /api/projects/p1/ci | ok
      502 GET /api/projects/p1/ci/workflows | Cannot read properties of undefined (reading 'secret')
      502 GET /api/projects/p1/ci/runs | Cannot read properties of undefined (reading 'secret')
      502 GET /api/projects/p1/ci/runs/5 | Cannot read properties of undefined (reading 'secret')
      502 GET /api/projects/p1/ci/runs/5/jobs | Cannot read properties of undefined (reading 'secret')
      502 GET /api/projects/p1/ci/jobs/5/logs | Cannot read properties of undefined (reading 'secret')"
    `);
  });

  it("answers a project with no repository", async () => {
    const said: string[] = [];
    for (const answer of [refuses("no git remotes found"), "not a repo", HUNG, bug()]) {
      gh = { "repo view": answer };
      said.push(await ask(["GET /api/projects/bare/ci"]));
    }
    expect(said.join("\n")).toMatchInlineSnapshot(`
      "409 GET /api/projects/bare/ci | No GitHub repository for this project (gh repo view --json nameWithOwner -q .nameWithOwner failed (exit 1): no git remotes found)
      409 GET /api/projects/bare/ci | No GitHub repository for this project (GitHubService: invalid repo "not a repo" (expected owner/repo))
      409 GET /api/projects/bare/ci | No GitHub repository for this project (gh repo view --json nameWithOwner -q .nameWithOwner failed (exit undefined): )
      409 GET /api/projects/bare/ci | No GitHub repository for this project (Cannot read properties of undefined (reading 'secret'))"
    `);
  });
});

describe("github", () => {
  it("answers a request it cannot read", async () => {
    expect(await ask([
      "GET /api/github/prs",
      "GET /api/github/prs?projectId=",
      "GET /api/github/prs?projectId=nope",
      "GET /api/github/prs?projectId=..%2Fx",
      "GET /api/github/prs?projectId=p1&state=merged",
      "GET /api/github/prs?projectId=p1&state=sideways",
      "GET /api/github/prs?projectId=p1&limit=abc",
      "GET /api/github/prs?projectId=p1&limit=-1",
      "GET /api/github/project-prs",
      "GET /api/github/pr/5",
      "GET /api/github/pr/abc?projectId=p1",
      "GET /api/github/pr/5?projectId=p1",
      "GET /api/github/pr/abc/detail?projectId=p1",
      "GET /api/github/pr/5/detail?projectId=p1",
      "GET /api/github/workflows",
      "GET /api/github/workflows/status",
      "GET /api/github/workflows/inputs",
      "GET /api/github/workflows/inputs?projectId=p1",
      "GET /api/github/workflows/inputs?projectId=p1&workflow=--help",
      "GET /api/github/runs",
      "GET /api/github/runs?projectId=p1&limit=abc",
    ])).toMatchInlineSnapshot(`
      "400 GET /api/github/prs | valid projectId required
      400 GET /api/github/prs?projectId= | valid projectId required
      400 GET /api/github/prs?projectId=nope | valid projectId required
      400 GET /api/github/prs?projectId=..%2Fx | invalid project id
      200 GET /api/github/prs?projectId=p1&state=merged | ok
      200 GET /api/github/prs?projectId=p1&state=sideways | ok
      200 GET /api/github/prs?projectId=p1&limit=abc | ok
      200 GET /api/github/prs?projectId=p1&limit=-1 | ok
      400 GET /api/github/project-prs | valid projectId required
      400 GET /api/github/pr/5 | valid projectId required
      404 GET /api/github/pr/abc?projectId=p1 | PR not found
      404 GET /api/github/pr/5?projectId=p1 | PR not found
      404 GET /api/github/pr/abc/detail?projectId=p1 | PR not found
      404 GET /api/github/pr/5/detail?projectId=p1 | PR not found
      400 GET /api/github/workflows | valid projectId required
      400 GET /api/github/workflows/status | valid projectId required
      400 GET /api/github/workflows/inputs | valid projectId required
      400 GET /api/github/workflows/inputs?projectId=p1 | workflow required
      502 GET /api/github/workflows/inputs?projectId=p1&workflow=--help | workflowInputs: invalid workflow "--help"
      400 GET /api/github/runs | valid projectId required
      200 GET /api/github/runs?projectId=p1&limit=abc | ok"
    `);
  });

  it("answers what gh refuses", async () => {
    const reads = [
      "GET /api/github/prs?projectId=p1",
      "GET /api/github/project-prs?projectId=p1",
      "GET /api/github/pr/5?projectId=p1",
      "GET /api/github/pr/5/detail?projectId=p1",
      "GET /api/github/workflows?projectId=p1",
      "GET /api/github/workflows/status?projectId=p1",
      "GET /api/github/workflows/inputs?projectId=p1&workflow=ci.yml",
      "GET /api/github/runs?projectId=p1",
    ];
    const said: string[] = [];
    for (const answer of [refuses("HTTP 502: Bad gateway"), "<html>", HUNG, NOT_RUN, bug()]) {
      gh = { ...REPO, gh: answer };
      said.push(`-- ${shown(answer)}`, await ask(reads));
    }
    expect(said.join("\n")).toMatchInlineSnapshot(`
      "-- {"exitCode":1,"stderr":"HTTP 502: Bad gateway"}
      502 GET /api/github/prs?projectId=p1 | gh pr list --repo acme/widgets --state open --json number,url,title,state,headRefName,baseRefName,isDraft,author,body,mergeable,mergeStateStatus,labels,addition…
      502 GET /api/github/project-prs?projectId=p1 | gh pr list --repo acme/widgets --state open --json number,title,headRefName,state,isDraft,statusCheckRollup,reviewDecision,comments,updatedAt,url,labels --limit…
      404 GET /api/github/pr/5?projectId=p1 | PR not found
      404 GET /api/github/pr/5/detail?projectId=p1 | PR not found
      502 GET /api/github/workflows?projectId=p1 | gh workflow list --repo acme/widgets --json id,name,path,state failed (exit 1): HTTP 502: Bad gateway
      502 GET /api/github/workflows/status?projectId=p1 | gh workflow list --repo acme/widgets --json id,name,path,state failed (exit 1): HTTP 502: Bad gateway
      200 GET /api/github/workflows/inputs?projectId=p1&workflow=ci.yml | ok
      502 GET /api/github/runs?projectId=p1 | gh run list --repo acme/widgets --json databaseId,name,workflowName,status,conclusion,event,headBranch,url,createdAt,updatedAt --limit 20 failed (exit 1): HTTP …
      -- "<html>"
      502 GET /api/github/prs?projectId=p1 | gh pr list: invalid JSON (SyntaxError: Unexpected token '<', "<html>" is not valid JSON)
      502 GET /api/github/project-prs?projectId=p1 | gh pr list: invalid JSON (SyntaxError: Unexpected token '<', "<html>" is not valid JSON)
      502 GET /api/github/pr/5?projectId=p1 | gh pr view: invalid JSON (SyntaxError: Unexpected token '<', "<html>" is not valid JSON)
      502 GET /api/github/pr/5/detail?projectId=p1 | gh pr view: invalid JSON (SyntaxError: Unexpected token '<', "<html>" is not valid JSON)
      502 GET /api/github/workflows?projectId=p1 | gh workflow list: invalid JSON (SyntaxError: Unexpected token '<', "<html>" is not valid JSON)
      502 GET /api/github/workflows/status?projectId=p1 | gh workflow list: invalid JSON (SyntaxError: Unexpected token '<', "<html>" is not valid JSON)
      200 GET /api/github/workflows/inputs?projectId=p1&workflow=ci.yml | ok
      502 GET /api/github/runs?projectId=p1 | gh run list: invalid JSON (SyntaxError: Unexpected token '<', "<html>" is not valid JSON)
      -- {"stderr":"","timedOut":true}
      502 GET /api/github/prs?projectId=p1 | gh pr list --repo acme/widgets --state open --json number,url,title,state,headRefName,baseRefName,isDraft,author,body,mergeable,mergeStateStatus,labels,addition…
      502 GET /api/github/project-prs?projectId=p1 | gh pr list --repo acme/widgets --state open --json number,title,headRefName,state,isDraft,statusCheckRollup,reviewDecision,comments,updatedAt,url,labels --limit…
      404 GET /api/github/pr/5?projectId=p1 | PR not found
      404 GET /api/github/pr/5/detail?projectId=p1 | PR not found
      502 GET /api/github/workflows?projectId=p1 | gh workflow list --repo acme/widgets --json id,name,path,state failed (exit undefined): 
      502 GET /api/github/workflows/status?projectId=p1 | gh workflow list --repo acme/widgets --json id,name,path,state failed (exit undefined): 
      200 GET /api/github/workflows/inputs?projectId=p1&workflow=ci.yml | ok
      502 GET /api/github/runs?projectId=p1 | gh run list --repo acme/widgets --json databaseId,name,workflowName,status,conclusion,event,headBranch,url,createdAt,updatedAt --limit 20 failed (exit undefined…
      -- {"stderr":""}
      502 GET /api/github/prs?projectId=p1 | gh pr list --repo acme/widgets --state open --json number,url,title,state,headRefName,baseRefName,isDraft,author,body,mergeable,mergeStateStatus,labels,addition…
      502 GET /api/github/project-prs?projectId=p1 | gh pr list --repo acme/widgets --state open --json number,title,headRefName,state,isDraft,statusCheckRollup,reviewDecision,comments,updatedAt,url,labels --limit…
      404 GET /api/github/pr/5?projectId=p1 | PR not found
      404 GET /api/github/pr/5/detail?projectId=p1 | PR not found
      502 GET /api/github/workflows?projectId=p1 | gh workflow list --repo acme/widgets --json id,name,path,state failed (exit undefined): 
      502 GET /api/github/workflows/status?projectId=p1 | gh workflow list --repo acme/widgets --json id,name,path,state failed (exit undefined): 
      200 GET /api/github/workflows/inputs?projectId=p1&workflow=ci.yml | ok
      502 GET /api/github/runs?projectId=p1 | gh run list --repo acme/widgets --json databaseId,name,workflowName,status,conclusion,event,headBranch,url,createdAt,updatedAt --limit 20 failed (exit undefined…
      -- Cannot read properties of undefined (reading 'secret')
      502 GET /api/github/prs?projectId=p1 | Cannot read properties of undefined (reading 'secret')
      502 GET /api/github/project-prs?projectId=p1 | Cannot read properties of undefined (reading 'secret')
      502 GET /api/github/pr/5?projectId=p1 | Cannot read properties of undefined (reading 'secret')
      502 GET /api/github/pr/5/detail?projectId=p1 | Cannot read properties of undefined (reading 'secret')
      502 GET /api/github/workflows?projectId=p1 | Cannot read properties of undefined (reading 'secret')
      502 GET /api/github/workflows/status?projectId=p1 | Cannot read properties of undefined (reading 'secret')
      502 GET /api/github/workflows/inputs?projectId=p1&workflow=ci.yml | Cannot read properties of undefined (reading 'secret')
      502 GET /api/github/runs?projectId=p1 | Cannot read properties of undefined (reading 'secret')"
    `);
  });

  it("answers a project with no repository", async () => {
    const said: string[] = [];
    for (const answer of [refuses("no git remotes found"), "not a repo", HUNG, bug()]) {
      gh = { "repo view": answer };
      said.push(await ask([
        "GET /api/github/prs?projectId=bare",
        ["POST /api/github/action", { op: "refresh", projectId: "bare", prNumber: 5 }],
      ]));
    }
    expect(said.join("\n")).toMatchInlineSnapshot(`
      "500 GET /api/github/prs?projectId=bare | Something went wrong inside Dispatch. The server log has the details.
      502 POST /api/github/action {"op":"refresh","projectId":"bare","prNumber":5} | gh repo view --json nameWithOwner -q .nameWithOwner failed (exit 1): no git remotes found
      500 GET /api/github/prs?projectId=bare | Something went wrong inside Dispatch. The server log has the details.
      502 POST /api/github/action {"op":"refresh","projectId":"bare","prNumber":5} | GitHubService: invalid repo "not a repo" (expected owner/repo)
      500 GET /api/github/prs?projectId=bare | Something went wrong inside Dispatch. The server log has the details.
      502 POST /api/github/action {"op":"refresh","projectId":"bare","prNumber":5} | gh repo view --json nameWithOwner -q .nameWithOwner failed (exit undefined): 
      500 GET /api/github/prs?projectId=bare | Something went wrong inside Dispatch. The server log has the details.
      502 POST /api/github/action {"op":"refresh","projectId":"bare","prNumber":5} | Cannot read properties of undefined (reading 'secret')"
    `);
  });

  it("answers an action it cannot do", async () => {
    const action = (body: Record<string, unknown>): Ask => ["POST /api/github/action", body];
    const refused = await ask([
      ["POST /api/github/action"],
      action({ op: "explode" }),
      action({ op: "merge", prNumber: "5" }),
      action({ op: "merge" }),
      action({ op: "merge", projectId: "nope", prNumber: 5 }),
      action({ op: "merge", projectId: "../x", prNumber: 5 }),
      action({ op: "merge", chatId: "nope", prNumber: 5 }),
      action({ op: "merge", projectId: "p1" }),
      action({ op: "merge", projectId: "p1", prNumber: null }),
      action({ op: "label", projectId: "p1", prNumber: 5 }),
      action({ op: "unlabel", projectId: "p1", prNumber: 5 }),
      action({ op: "resolve-thread", projectId: "p1" }),
      action({ op: "dispatch", projectId: "p1" }),
      action({ op: "dispatch", projectId: "p1", workflow: "--help" }),
      action({ op: "ship", projectId: "p1" }),
      action({ op: "ship", projectId: "p1", chatId: "nope" }),
      action({ op: "ship", chatId: "c1" }),
      action({ op: "rerun", projectId: "p1", prNumber: 5 }),
    ]);
    const said = [refused];
    for (const answer of [refuses("GraphQL: Pull request is not mergeable"), HUNG, bug()]) {
      gh = { ...REPO, gh: answer };
      said.push(`-- ${shown(answer)}`, await ask([
        action({ op: "merge", projectId: "p1", prNumber: 5 }),
        action({ op: "hold", projectId: "p1", prNumber: 5 }),
        action({ op: "label", projectId: "p1", prNumber: 5, label: "x" }),
        action({ op: "resolve-thread", projectId: "p1", threadId: "T1" }),
        action({ op: "dispatch", projectId: "p1", workflow: "ci.yml" }),
      ]));
    }
    gh = { ...REPO };
    vi.spyOn(app.services.github, "resolveThread").mockResolvedValue({
      dismissedReviews: 0, dismissalError: "HTTP 403: insufficient permission",
    });
    said.push(await ask([action({ op: "resolve-thread", projectId: "p1", threadId: "T1" })]));
    expect(said.join("\n")).toMatchInlineSnapshot(`
      "400 POST /api/github/action | [ { "code": "invalid_value", "values": [ "ship", "refresh", "merge", "hold", "unhold", "label", "unlabel", "rerun", "resolve-thread", "review", "dispatch" ], "p…
      400 POST /api/github/action {"op":"explode"} | [ { "code": "invalid_value", "values": [ "ship", "refresh", "merge", "hold", "unhold", "label", "unlabel", "rerun", "resolve-thread", "review", "dispatch" ], "p…
      400 POST /api/github/action {"op":"merge","prNumber":"5"} | [ { "expected": "number", "code": "invalid_type", "path": [ "prNumber" ], "message": "Invalid input: expected number, received string" } ]
      502 POST /api/github/action {"op":"merge"} | gh-action requires a projectId or chatId
      502 POST /api/github/action {"op":"merge","projectId":"nope","prNumber":5} | project "nope" not found
      502 POST /api/github/action {"op":"merge","projectId":"../x","prNumber":5} | invalid project id
      502 POST /api/github/action {"op":"merge","chatId":"nope","prNumber":5} | chat "nope" not found
      502 POST /api/github/action {"op":"merge","projectId":"p1"} | gh-action "merge" requires a prNumber
      400 POST /api/github/action {"op":"merge","projectId":"p1","prNumber":null} | [ { "expected": "number", "code": "invalid_type", "path": [ "prNumber" ], "message": "Invalid input: expected number, received null" } ]
      502 POST /api/github/action {"op":"label","projectId":"p1","prNumber":5} | label op requires a label
      502 POST /api/github/action {"op":"unlabel","projectId":"p1","prNumber":5} | unlabel op requires a label
      502 POST /api/github/action {"op":"resolve-thread","projectId":"p1"} | resolve-thread op requires a threadId
      502 POST /api/github/action {"op":"dispatch","projectId":"p1"} | dispatch op requires a workflow
      502 POST /api/github/action {"op":"dispatch","projectId":"p1","workflow":"--help"} | dispatch: invalid workflow "--help"
      502 POST /api/github/action {"op":"ship","projectId":"p1"} | ship requires a chat with a worktree branch
      502 POST /api/github/action {"op":"ship","projectId":"p1","chatId":"nope"} | ship requires a chat with a worktree branch
      502 POST /api/github/action {"op":"ship","chatId":"c1"} | ship requires a chat with a worktree branch
      502 POST /api/github/action {"op":"rerun","projectId":"p1","prNumber":5} | rerunFailedChecks: PR #5 not found
      -- {"exitCode":1,"stderr":"GraphQL: Pull request is not mergeable"}
      502 POST /api/github/action {"op":"merge","projectId":"p1","prNumber":5} | gh pr merge 5 --repo acme/widgets --squash --delete-branch failed (exit 1): GraphQL: Pull request is not mergeable
      502 POST /api/github/action {"op":"hold","projectId":"p1","prNumber":5} | gh pr edit 5 --repo acme/widgets --add-label hold failed (exit 1): GraphQL: Pull request is not mergeable
      502 POST /api/github/action {"op":"label","projectId":"p1","prNumber":5,"label":"x"} | gh pr edit 5 --repo acme/widgets --add-label x failed (exit 1): GraphQL: Pull request is not mergeable
      502 POST /api/github/action {"op":"resolve-thread","projectId":"p1","threadId":"T1"} | gh api graphql -f query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved pullRequest{number repository{nameWithOwner}} comments(…
      502 POST /api/github/action {"op":"dispatch","projectId":"p1","workflow":"ci.yml"} | gh workflow run ci.yml --repo acme/widgets --ref main failed (exit 1): GraphQL: Pull request is not mergeable
      -- {"stderr":"","timedOut":true}
      502 POST /api/github/action {"op":"merge","projectId":"p1","prNumber":5} | gh pr merge 5 --repo acme/widgets --squash --delete-branch failed (exit undefined): 
      502 POST /api/github/action {"op":"hold","projectId":"p1","prNumber":5} | gh pr edit 5 --repo acme/widgets --add-label hold failed (exit undefined): 
      502 POST /api/github/action {"op":"label","projectId":"p1","prNumber":5,"label":"x"} | gh pr edit 5 --repo acme/widgets --add-label x failed (exit undefined): 
      502 POST /api/github/action {"op":"resolve-thread","projectId":"p1","threadId":"T1"} | gh api graphql -f query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved pullRequest{number repository{nameWithOwner}} comments(…
      502 POST /api/github/action {"op":"dispatch","projectId":"p1","workflow":"ci.yml"} | gh workflow run ci.yml --repo acme/widgets --ref main failed (exit undefined): 
      -- Cannot read properties of undefined (reading 'secret')
      502 POST /api/github/action {"op":"merge","projectId":"p1","prNumber":5} | Cannot read properties of undefined (reading 'secret')
      502 POST /api/github/action {"op":"hold","projectId":"p1","prNumber":5} | Cannot read properties of undefined (reading 'secret')
      502 POST /api/github/action {"op":"label","projectId":"p1","prNumber":5,"label":"x"} | Cannot read properties of undefined (reading 'secret')
      502 POST /api/github/action {"op":"resolve-thread","projectId":"p1","threadId":"T1"} | Cannot read properties of undefined (reading 'secret')
      502 POST /api/github/action {"op":"dispatch","projectId":"p1","workflow":"ci.yml"} | Cannot read properties of undefined (reading 'secret')
      502 POST /api/github/action {"op":"resolve-thread","projectId":"p1","threadId":"T1"} | Review thread resolved, but Dispatch's changes-requested review could not be cleared: HTTP 403: insufficient permission"
    `);
  });
});

describe("the PR catalog", () => {
  it("answers a filter it cannot read, and a row it does not have", async () => {
    const refused = await ask([
      "GET /api/prs?scope=everything",
      "GET /api/prs?scope=chat",
      "GET /api/prs?limit=0",
      "GET /api/prs?limit=abc",
      "GET /api/prs?sort=height",
      ["POST /api/prs/refresh"],
      ["POST /api/prs/refresh", { key: "" }],
      ["POST /api/prs/refresh", { key: 5 }],
      ["POST /api/prs/refresh", { key: "acme/widgets#5" }],
    ]);
    vi.spyOn(app.services.prRegistry, "list").mockRejectedValue(bug());
    vi.spyOn(app.services.prRegistry, "refresh").mockRejectedValue(bug());
    const bugs = await ask(["GET /api/prs", ["POST /api/prs/refresh", { key: "acme/widgets#5" }]]);
    expect([refused, bugs].join("\n"))
      .toMatchInlineSnapshot(`
        "400 GET /api/prs?scope=everything | invalid query: scope Invalid option: expected one of "chat"|"project"|"all"
        200 GET /api/prs?scope=chat | ok
        400 GET /api/prs?limit=0 | invalid query: limit Too small: expected number to be >0
        200 GET /api/prs?limit=abc | ok
        400 GET /api/prs?sort=height | invalid query: sort Invalid option: expected one of "recent"|"created"|"name"
        400 POST /api/prs/refresh | key required
        400 POST /api/prs/refresh {"key":""} | key required
        404 POST /api/prs/refresh {"key":5} | PR not tracked
        404 POST /api/prs/refresh {"key":"acme/widgets#5"} | PR not tracked
        500 GET /api/prs | Cannot read properties of undefined (reading 'secret')
        502 POST /api/prs/refresh {"key":"acme/widgets#5"} | Cannot read properties of undefined (reading 'secret')"
      `);
  });
});

describe("issues", () => {
  it("answers a project it cannot read", async () => {
    expect(await ask([
      "GET /api/projects/nope/issues/source",
      "GET /api/projects/..%2Fx/issues/source",
      "GET /api/projects/nope/issues/status",
      "POST /api/projects/nope/issues/poll",
      "GET /api/projects/nope/issues/open",
      ["POST /api/projects/nope/issues/take", { numbers: [1] }],
      ["POST /api/projects/nope/issues/take", {}],
      ["PUT /api/projects/nope/config/issues", {}],
    ])).toMatchInlineSnapshot(`
      "404 GET /api/projects/nope/issues/source | project not found
      404 GET /api/projects/..%2Fx/issues/source | project not found
      404 GET /api/projects/nope/issues/status | project not found
      404 POST /api/projects/nope/issues/poll | project not found
      404 GET /api/projects/nope/issues/open | project not found
      404 POST /api/projects/nope/issues/take {"numbers":[1]} | project not found
      404 POST /api/projects/nope/issues/take {} | project not found
      404 PUT /api/projects/nope/config/issues {} | project not found"
    `);
  });

  it("answers issues it cannot hand over", async () => {
    expect(await ask([
      ["POST /api/projects/p1/issues/take"],
      ["POST /api/projects/p1/issues/take", { numbers: [] }],
      ["POST /api/projects/p1/issues/take", { numbers: [0] }],
      ["POST /api/projects/p1/issues/take", { numbers: ["1"] }],
      ["POST /api/projects/p1/issues/take", { numbers: 5 }],
      ["POST /api/projects/p1/issues/take", { numbers: null }],
      ["POST /api/projects/p1/issues/take", { numbers: Array.from({ length: 21 }, (_, i) => i + 1) }],
      ["PUT /api/projects/p1/config/issues", { source: 5 }],
    ])).toMatchInlineSnapshot(`
      "400 POST /api/projects/p1/issues/take | numbers: 1–20 issue numbers
      400 POST /api/projects/p1/issues/take {"numbers":[]} | numbers: 1–20 issue numbers
      400 POST /api/projects/p1/issues/take {"numbers":[0]} | numbers: 1–20 issue numbers
      400 POST /api/projects/p1/issues/take {"numbers":["1"]} | numbers: 1–20 issue numbers
      400 POST /api/projects/p1/issues/take {"numbers":5} | numbers: 1–20 issue numbers
      400 POST /api/projects/p1/issues/take {"numbers":null} | numbers: 1–20 issue numbers
      400 POST /api/projects/p1/issues/take {"numbers":[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21]} | numbers: 1–20 issue numbers
      400 PUT /api/projects/p1/config/issues {"source":5} | source must be an object"
    `);
  });

  it("answers a tracker it cannot read", async () => {
    const said = [await ask(["GET /api/projects/bare/issues/open"])];
    for (const answer of [refuses("gh: Not Found (HTTP 404)"), refuses(""), "<html>", HUNG, NOT_RUN, bug()]) {
      gh = { gh: answer };
      said.push(await ask(["GET /api/projects/p1/issues/open"]));
    }
    expect(said.join("\n")).toMatchInlineSnapshot(`
      "502 GET /api/projects/bare/issues/open | no issue source: set issues.source or point origin at a supported host
      502 GET /api/projects/p1/issues/open | gh: Not Found (HTTP 404)
      502 GET /api/projects/p1/issues/open | gh api failed
      502 GET /api/projects/p1/issues/open | Unexpected token '<', "<html>" is not valid JSON
      502 GET /api/projects/p1/issues/open | gh api failed
      502 GET /api/projects/p1/issues/open | gh api failed
      502 GET /api/projects/p1/issues/open | Cannot read properties of undefined (reading 'secret')"
    `);
  });
});
