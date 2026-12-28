/**
 * The trunk guard, asked about every tool that runs a command and every folder a
 * command can move to first. Real temporary repositories, because the answer is
 * read off the disk. The guard only ever READS these commands: nothing here runs.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execa } from "execa";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkflow, type WorkflowExemption, type WorkflowViolationKind } from "@dispatch/shared";
import { hostPath } from "./command-folder.js";
import { createWorkflowGuard } from "./workflow-guard.js";
import { removeTemp } from "../temp.testkit.js";

const TERMINAL = "mcp__dispatch-workspace__terminal";
const TOOLS = ["Bash", "PowerShell", TERMINAL];

let root: string;
/** The project's primary checkout, on `main`. */
let repo: string;
/** This chat's worktree, on `feat/x`. The space is deliberate: such paths have to be quoted. */
let tree: string;
/** Somebody else's repository, also on `main`. */
let other: string;

const git = (cwd: string, ...args: string[]) => execa("git", args, { cwd });

async function makeRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await git(dir, "init", "-b", "main");
  await git(dir, "config", "user.email", "t@example.com");
  await git(dir, "config", "user.name", "T");
  await writeFile(join(dir, "a.txt"), "a\n");
  await git(dir, "add", "-A");
  await git(dir, "commit", "-m", "init");
}

beforeAll(async () => {
  // Forward slashes work in all three shells, on every platform CI has.
  root = (await mkdtemp(join(tmpdir(), "workflow-guard-"))).replaceAll("\\", "/");
  repo = `${root}/repo`;
  tree = `${root}/my trees/feat-x`;
  other = `${root}/other`;
  await makeRepo(repo);
  await makeRepo(other);
  await git(repo, "worktree", "add", "-b", "feat/x", tree, "main");
  await git(repo, "remote", "add", "origin", "https://token@github.com/Acme/App.git");
  await git(repo, "branch", "feat/loose");
  await git(repo, "branch", "feat/packed");
  await git(repo, "pack-refs", "--all");
  await git(repo, "branch", "-f", "feat/loose", "main");
}, 30_000);

afterAll(() => removeTemp(root).catch(() => {}));

const review = resolveWorkflow({ workflow: { profile: "review" } });

interface Seat {
  /** Where the chat sits: the call's own folder for Bash and PowerShell. */
  cwd?: string;
  /** Where the terminal is now. Null is another machine; left out is a shell not open yet. */
  terminal?: string | null;
  /** Its last command timed out, so nobody knows where it is. */
  adrift?: boolean;
  flavour?: "powershell" | "posix";
  grants?: WorkflowExemption[];
  spent?: string[];
}

/** What the guard says about `command` typed into `tool`, by a chat that started in the primary checkout. */
async function ask(tool: string, command: string, seat: Seat = {}): Promise<string | null> {
  const cwd = seat.cwd ?? repo;
  const guard = createWorkflowGuard({
    context: () => ({ workflow: review, trunk: "main", inWorktree: cwd !== repo, branch: cwd === repo ? "main" : "feat/x", folder: cwd }),
    terminalAt: () => ({ cwd: seat.terminal, adrift: seat.adrift, flavour: seat.flavour ?? "powershell" }),
    exemptions: () => seat.grants ?? [],
    onExempted: (e, v) => seat.spent?.push(`${e.id}:${v.kind}`),
  });
  return guard(tool, { name: "main", command }, { cwd });
}

/** The kind of the refusal, or null when the command may run. */
async function verdict(tool: string, command: string, seat?: Seat): Promise<string | null> {
  const reason = await ask(tool, command, seat);
  return reason && (/guard: "([\w-]+)"/.exec(reason)?.[1] ?? reason);
}

describe("from every tool that runs a command", () => {
  it.each(TOOLS)("%s: refuses a commit, a push and a merge on main", async (tool) => {
    const cases: [string, WorkflowViolationKind][] = [
      ["git commit -m 'oops'", "commit-on-trunk"],
      ["git add -A; git commit -m 'oops'", "commit-on-trunk"],
      ["git push", "push-to-trunk"],
      ["git push origin main", "push-to-trunk"],
      ["git push origin HEAD", "push-to-trunk"],
      ["git merge feat/x", "manual-merge"],
      ["gh pr merge 4 --squash", "manual-merge"],
      ["gh pr create --fill", "pr-create-by-hand"],
    ];
    for (const [command, kind] of cases) expect(await verdict(tool, command), command).toBe(kind);
  });

  it.each(TOOLS)("%s: refuses a push aimed at main from a task branch", async (tool) => {
    const seat = { cwd: tree, terminal: tree };
    for (const command of [
      "git push origin main",
      "git push origin HEAD:main",
      "git push origin feat/x:main",
      "git push origin +feat/x:refs/heads/main",
      "git push --force-with-lease -o ci.skip origin HEAD:main",
      `git -C "${tree}" push origin HEAD:main`,
    ]) {
      expect(await verdict(tool, command, seat), command).toBe("push-to-trunk");
    }
  });

  it.each(TOOLS)("%s: lets a chat on its own branch commit and push", async (tool) => {
    const seat = { cwd: tree, terminal: tree };
    for (const command of [
      "git commit -m 'feat: x'",
      "git push",
      "git push -u origin HEAD",
      "git push -u origin feat/x",
      "git fetch origin; git merge origin/main",
    ]) {
      expect(await verdict(tool, command, seat), command).toBeNull();
    }
  });

  it("does not read tools that run no command", async () => {
    expect(await verdict("Read", "git push origin main")).toBeNull();
  });
});

describe("in the folder the command moves to", () => {
  it.each(TOOLS)("%s: commits to a worktree from a chat sitting on main", async (tool) => {
    for (const command of [
      `git -C "${tree}" commit -m 'feat: x'`,
      `git -C '${tree}' push -u origin feat/x`,
      `cd "${tree}"; git add -A; git commit -m 'feat: x'; git push`,
      `cd '${root}'; cd 'my trees/feat-x'; git commit -m 'feat: x'`,
      `cd "${root}"; git -C 'my trees' -C feat-x commit -m 'feat: x'`,
      `pushd "${tree}"; git commit -m 'feat: x'; popd`,
    ]) {
      expect(await verdict(tool, command), command).toBeNull();
    }
  });

  it.each(TOOLS)("%s: refuses a commit in the primary checkout from a chat sitting in a worktree", async (tool) => {
    const seat = { cwd: tree, terminal: tree };
    for (const [command, kind] of [
      [`git -C "${repo}" commit -m x`, "commit-on-trunk"],
      [`cd "${repo}"; git commit -m x`, "commit-on-trunk"],
      [`cd "${repo}"; git push`, "push-to-trunk"],
      [`cd "${repo}"; git merge feat/x`, "manual-merge"],
      [`pushd "${tree}"; popd; cd "${repo}"; git commit -m x`, "commit-on-trunk"],
    ] as const) {
      expect(await verdict(tool, command, seat), command).toBe(kind);
    }
  });

  it("reads the bash spellings", async () => {
    for (const command of [
      `cd "${tree}" && git commit -m 'feat: x'`,
      `cd ${tree.replace(" ", "\\ ")} && git commit -m x && git push`,
      `(cd "${tree}" && git commit -m x)`,
      `WT="${tree}" && cd "$WT" && git commit -m x`,
      `export WT="${tree}"; git -C "\${WT}" commit -m x`,
      `cd "${tree}" && GIT_EDITOR=true git commit --amend`,
      `bash -c 'cd "${tree}" && git commit -m x'`,
    ]) {
      expect(await verdict("Bash", command), command).toBeNull();
    }
    for (const command of [
      `(cd "${tree}" && git status); git commit -m x`, // a subshell's cd ends with it
      `cd "${tree}" && cd - && git commit -m x`,
      `bash -c 'cd "${repo}" && git commit -m x'`,
      `if git diff --quiet; then git commit -m x; fi`,
      `GIT_EDITOR=true git commit --amend`,
      `git add -A && time git commit -m x`,
      `bash <<'EOF'\ngit commit -m x\nEOF`,
      `echo "$(git commit -m x)"`,
    ]) {
      expect(await verdict("Bash", command), command).toBe("commit-on-trunk");
    }
  });

  it.each(["PowerShell", TERMINAL])("%s: reads the PowerShell spellings", async (tool) => {
    for (const command of [
      `Set-Location "${tree}"; git commit -m x`,
      `Set-Location -LiteralPath '${tree}'\ngit commit -m x\ngit push`,
      `sl "${tree}"; git commit -m x`,
      `Push-Location "${tree}"; git commit -m x; Pop-Location`,
      `$wt = "${tree}"; Set-Location $wt; git commit -m x`,
      `$wt = '${tree}'; git -C $wt commit -m x`,
      `git -C "${tree}" add -A; if ($?) { git -C "${tree}" commit -m x }`,
      `powershell -NoProfile -Command "cd '${tree}'; git commit -m x"`,
    ]) {
      expect(await verdict(tool, command), command).toBeNull();
    }
    for (const command of [
      `Push-Location "${tree}"; git status; Pop-Location; git commit -m x`,
      `git add -A; if ($?) { git commit -m x }`,
      `& git commit -m x`,
      `$out = git commit -m x 2>&1; $out`,
      `git.exe commit -m x | Select-Object -Last 3`,
    ]) {
      expect(await verdict(tool, command), command).toBe("commit-on-trunk");
    }
  });

  it("follows a branch switched to in the same command", async () => {
    expect(await verdict("Bash", "git checkout -b feat/y && git commit -m x")).toBeNull();
    expect(await verdict("Bash", "git switch -c feat/y && git push -u origin HEAD")).toBeNull();
    for (const tool of TOOLS) {
      expect(await verdict(tool, "git checkout -qb feat/y; git commit -m x"), tool).toBeNull();
      expect(await verdict(tool, "git checkout -qB feat/y origin/main; git commit -m x"), tool).toBeNull();
    }
    // A checkout parked on a branch, and the usual way to merge by hand.
    const parked = `${root}/parked`;
    await makeRepo(parked);
    await git(parked, "checkout", "-b", "feat/z");
    const seat = { cwd: parked };
    expect(await verdict("Bash", "git commit -m x", seat)).toBeNull();
    expect(await verdict("Bash", "git checkout main && git merge feat/z", seat)).toBe("manual-merge");
    expect(await verdict("Bash", "git switch main && git commit -m x", seat)).toBe("commit-on-trunk");
    expect(await verdict("Bash", "git checkout main -- a.txt && git commit -m x", seat)).toBeNull();
  });

  it.each(TOOLS)("%s: does not take restoring a file for leaving main", async (tool) => {
    for (const command of [
      "git checkout a.txt; git commit -am x",
      "git checkout .; git commit -am x",
      "git checkout gone.txt; git commit -am x", // deleted, which is why it is being restored
      "git checkout -- a.txt; git commit -am x",
    ]) {
      expect(await verdict(tool, command), command).toBe("commit-on-trunk");
    }
    for (const branch of ["feat/loose", "feat/packed"]) {
      expect(await verdict(tool, `git checkout ${branch}; git commit -am x`), branch).toBeNull();
    }
  });

  it("does not count a switch git turns down", async () => {
    // After a `;` the commit still runs, on the branch the switch was meant to leave.
    const own = `${root}/turned-down`;
    const held = `${root}/turned-down-tree`;
    await makeRepo(own);
    await git(own, "branch", "feat/there");
    await git(own, "worktree", "add", "-b", "feat/held", held, "main");
    const seat = { cwd: own, terminal: own };
    for (const move of [
      "checkout feat/held",
      "switch feat/held",
      "checkout -b feat/there",
      "checkout -qb feat/there",
      "switch -c feat/there",
      "switch --create feat/there",
      "checkout --orphan feat/there",
    ]) {
      // Git's own word for it, so that this is not only what the guard believes.
      await execa("git", move.split(" "), { cwd: own, reject: false });
      expect((await git(own, "branch", "--show-current")).stdout, move).toBe("main");
      for (const tool of TOOLS) {
        expect(await verdict(tool, `git ${move}; git commit -m x`, seat), `${tool}: ${move}`).toBe("commit-on-trunk");
      }
    }
    // Not asked of git above: only since 2.44 does it turn this one down too.
    for (const tool of TOOLS) {
      expect(await verdict(tool, "git checkout -B feat/held; git commit -m x", seat), tool).toBe("commit-on-trunk");
    }
    // The same the other way round: main is checked out in the primary, so a worktree cannot leave for it.
    for (const tool of TOOLS) {
      expect(await verdict(tool, "git checkout main; git commit -m x", { cwd: held, terminal: held }), tool).toBeNull();
    }
    for (const command of [
      "git switch feat/there; git commit -m x",
      "git checkout -B feat/there; git commit -m x",
      "git checkout -b feat/there; git checkout feat/there; git commit -m x",
      "git checkout --ignore-worktrees feat/held; git commit -m x",
      // Freed by the same command, which the disk does not show yet.
      "git branch -D feat/there; git checkout -b feat/there; git commit -m x",
      `git worktree remove "${held}"; git checkout feat/held; git commit -m x`,
      `git -C "${held}" checkout -b tmp; git checkout feat/held; git commit -m x`,
      'git -C "$W" checkout --detach; git checkout feat/held; git commit -m x',
    ]) {
      for (const tool of TOOLS) expect(await verdict(tool, command, seat), `${tool}: ${command}`).toBeNull();
    }
  });

  it.each(TOOLS)("%s: keeps today's answer after a switch only running the command could follow", async (tool) => {
    for (const command of [
      "git checkout -; git commit -am x",
      "git checkout --detach; git commit -am x",
      "git checkout $branch; git commit -am x",
      "git branch feat/new; git checkout feat/new; git commit -am x",
      "git fetch origin feat/new; git checkout feat/new; git commit -am x",
      "gh pr checkout 12; git commit -am x; git push",
    ]) {
      expect(await verdict(tool, command), command).toBe(tool === "Bash" ? "commit-on-trunk" : null);
    }
    // A fetch does not turn a file that is there into a branch.
    expect(await verdict(tool, "git fetch; git checkout a.txt; git commit -am x")).toBe("commit-on-trunk");
  });
});

describe("in a terminal that has its own folder", () => {
  it("judges where that terminal is, not where the chat is", async () => {
    expect(await verdict(TERMINAL, "git commit -m x", { cwd: repo, terminal: tree })).toBeNull();
    expect(await verdict(TERMINAL, "git commit -m x", { cwd: tree, terminal: repo })).toBe("commit-on-trunk");
    // Not open yet: it will start in the chat's folder.
    expect(await verdict(TERMINAL, "git commit -m x", { cwd: tree })).toBeNull();
    expect(await verdict(TERMINAL, "git commit -m x", { cwd: repo })).toBe("commit-on-trunk");
  });

  it("reads the shell that terminal speaks", async () => {
    const seat = { flavour: "posix" as const };
    expect(await verdict(TERMINAL, `cd ${tree.replace(" ", "\\ ")} && git commit -m x`, seat)).toBeNull();
    expect(await verdict(TERMINAL, "(git commit -m x)", seat)).toBe("commit-on-trunk");
  });

  it("judges a folder written out in full when nobody knows where the terminal is", async () => {
    const seat = { cwd: repo, adrift: true };
    for (const command of [`git -C "${repo}" commit -m x`, `cd "${repo}"; git commit -m x`, `cd "${root}"; cd repo; git commit -m x`]) {
      expect(await verdict(TERMINAL, command, seat), command).toBe("commit-on-trunk");
    }
    for (const command of ["git commit -m x", "cd ../repo; git commit -m x", `git -C "${tree}" commit -m x`]) {
      expect(await verdict(TERMINAL, command, seat), command).toBeNull();
    }
    expect(await verdict(TERMINAL, "git push origin main", seat)).toBe("push-to-trunk");
  });

  it("does not judge a commit on another machine by a folder on this one", async () => {
    const seat = { terminal: null };
    expect(await verdict(TERMINAL, "git commit -m x", seat)).toBeNull();
    expect(await verdict(TERMINAL, `cd "${repo}"; git commit -m x`, seat)).toBeNull();
    expect(await verdict(TERMINAL, "git push origin main", seat)).toBe("push-to-trunk");
  });
});

describe("when the command does not say where it runs", () => {
  const unclear = () => [
    'cd "$SOMEWHERE"; git commit -m x',
    `cd "${root}/not-there"; git commit -m x`,
    `cd "${root}"; git commit -m x`, // a folder in no repository
  ];

  it("falls back to the chat's own folder in Bash, as it always has", async () => {
    for (const command of unclear()) {
      expect(await verdict("Bash", command), command).toBe("commit-on-trunk");
      expect(await verdict("Bash", command, { cwd: tree }), command).toBeNull();
    }
    expect(await ask("Bash", 'cd "$SOMEWHERE" && git commit -m x')).toContain("is not written out in full, or is not a checkout yet");
  });

  it.each(["PowerShell", TERMINAL])("%s: makes no new refusal out of a guess", async (tool) => {
    for (const command of unclear()) expect(await verdict(tool, command), command).toBeNull();
    // What is aimed at main says so itself, wherever it runs.
    expect(await verdict(tool, 'cd "$SOMEWHERE"; git push origin HEAD:main')).toBe("push-to-trunk");
  });
});

describe("bringing main up to date", () => {
  it("is refused by Bash as before, and left alone by the other two", async () => {
    for (const command of ["git merge origin/main", "git merge -q --ff-only origin/main"]) {
      expect(await verdict("Bash", command), command).toBe("manual-merge");
      expect(await verdict("PowerShell", command), command).toBeNull();
      expect(await verdict(TERMINAL, command), command).toBeNull();
    }
    for (const tool of TOOLS) {
      expect(await verdict(tool, "git pull --ff-only"), tool).toBeNull();
      expect(await verdict(tool, "git merge --abort"), tool).toBeNull();
      expect(await verdict(tool, "git push origin --tags"), tool).toBeNull();
      expect(await verdict(tool, "git merge origin/feat/x"), tool).toBe("manual-merge");
    }
  });
});

describe("a branch switched to somewhere else", () => {
  it("does not put the chat's own checkout on main", async () => {
    // How an agent sets up a scratch repository to try something in.
    for (const command of [
      'd=$(mktemp -d); cd "$d" && git init -q && git checkout -q -b main && git commit --allow-empty -qm i',
      `mkdir "${root}/new"; cd "${root}/new" && git init -q && git checkout -q -b main && git commit --allow-empty -qm i`,
      `cd "${other}" && git checkout main && git commit -am x`,
    ]) {
      for (const tool of TOOLS) {
        expect(await verdict(tool, command, { cwd: tree, terminal: tree }), `${tool}: ${command}`).toBeNull();
      }
    }
  });

  it("does not take it off main either", async () => {
    for (const command of [
      `git -C "${other}" checkout -b tmp; git commit -m x`,
      'git -C "$W" checkout -b tmp; git commit -m x',
      `git -C "${tree}" checkout -b tmp; git commit -m x`,
    ]) {
      for (const tool of TOOLS) expect(await verdict(tool, command), `${tool}: ${command}`).toBe("commit-on-trunk");
    }
  });
});

describe("a project registered through a link", () => {
  it("is the same repository as its worktrees, which git records by the real path", async () => {
    const link = `${root}/link`;
    await symlink(repo, link, "junction");
    for (const tool of TOOLS) {
      const seat = { cwd: link };
      expect(await verdict(tool, `git -C "${tree}" push origin HEAD:main`, seat), tool).toBe("push-to-trunk");
      expect(await verdict(tool, `git -C "${tree}" commit -m x`, seat), tool).toBeNull();
      expect(await verdict(tool, `cd "${link}"; git commit -m x`, { cwd: tree, terminal: tree }), tool).toBe("commit-on-trunk");
    }
  });
});

describe("a runtime whose Bash is PowerShell", () => {
  it("is read as PowerShell when it says so", async () => {
    // goose on Windows. Read as bash, `C:\\x\\y` loses its backslashes and names nothing.
    const guard = createWorkflowGuard({
      context: () => ({ workflow: review, trunk: "main", inWorktree: false, branch: "main", folder: repo }),
    });
    const command = `$wt = '${tree}'; Set-Location $wt; git commit -m x`;
    expect(await guard("Bash", { command }, { shell: "powershell" })).toBeNull();
    expect(await guard("Bash", { command }, {})).toMatch(/protected trunk/);
    expect(await guard("Bash", { command: "git commit -m x" }, { shell: "powershell" })).toMatch(/protected trunk/);
  });
});

describe("in a different repository", () => {
  it("keeps today's answer: Bash refuses its main, the other two leave it alone", async () => {
    for (const command of [`git -C "${other}" commit -m x`, `cd "${other}"; git push origin main`]) {
      expect(await verdict("Bash", command), command).not.toBeNull();
      expect(await verdict("PowerShell", command), command).toBeNull();
      expect(await verdict(TERMINAL, command), command).toBeNull();
    }
    expect(await verdict(TERMINAL, "git commit -m x", { terminal: other })).toBeNull();
    // From a worktree, Bash let this through too.
    expect(await verdict("Bash", `git -C "${other}" commit -m x`, { cwd: tree })).toBeNull();
  });

  it("leaves a PR in another repository alone, and only there", async () => {
    for (const [command, kind] of [
      ["gh pr create --fill -R", "pr-create-by-hand"],
      ["gh pr merge 4 --squash --repo", "manual-merge"],
    ] as const) {
      for (const theirs of ["upstream/project", "github.com/acme/app-two"]) {
        expect(await verdict("Bash", `${command} ${theirs}`), theirs).toBe(kind);
        expect(await verdict(TERMINAL, `${command} ${theirs}`), theirs).toBeNull();
      }
      for (const ours of ["acme/app", "Acme/App", "github.com/acme/app"]) {
        for (const tool of TOOLS) expect(await verdict(tool, `${command} ${ours}`), `${tool} ${ours}`).toBe(kind);
      }
    }
    expect(await verdict(TERMINAL, "gh pr merge 4 --repo=acme/app")).toBe("manual-merge");
    expect(await verdict(TERMINAL, "gh pr merge https://github.com/acme/app/pull/4")).toBe("manual-merge");
    expect(await verdict(TERMINAL, "gh pr merge https://github.com/upstream/project/pull/4")).toBeNull();
  });

  it("knows its own repository when the git config has worktree settings", async () => {
    // `git sparse-checkout` turns this on; `checkout-files.ts` then answers "cannot tell".
    const sparse = `${root}/sparse`;
    await makeRepo(sparse);
    await git(sparse, "remote", "add", "origin", "git@github.com:acme/sparse.git");
    await git(sparse, "config", "extensions.worktreeConfig", "true");
    expect(await verdict(TERMINAL, "gh pr merge 4 --repo acme/sparse", { cwd: sparse })).toBe("manual-merge");
    expect(await verdict(TERMINAL, "gh pr merge 4 --repo acme/app", { cwd: sparse })).toBeNull();
  });
});

describe("text that only mentions a command", () => {
  it("is not one, in bash", async () => {
    for (const command of [
      `cd "${tree}" && git commit -m "docs: never
git push origin main
by hand; git merge x"`,
      `cd "${tree}" && git commit -m "$(cat <<'EOF'
fix: it's "quoted"

git push origin main
EOF
)" && git push`,
      "cat > notes.md <<'EOF'\ngit commit -m x\nEOF",
      "echo hi # and then; git commit -m x",
      "grep -rn 'x; git push origin main' docs",
    ]) {
      expect(await verdict("Bash", command), command).toBeNull();
    }
    // …and the line after the text is read again.
    expect(await verdict("Bash", "cat > n.md <<'EOF'\nit's\nEOF\ngit commit -m x")).toBe("commit-on-trunk");
  });

  it("is not one, in PowerShell", async () => {
    for (const command of [
      "@'\nit's\ngit commit -m x\n'@ | Set-Content run.ps1",
      "Write-Output 'don''t; git push origin main'",
      "<# git push origin main\ngit commit -m x #> Get-Date",
    ]) {
      expect(await verdict("PowerShell", command), command).toBeNull();
    }
    expect(await verdict("PowerShell", "$t = @'\nit's\n'@\ngit commit -m x")).toBe("commit-on-trunk");
  });

  it("is still split the old way when the quotes do not close", async () => {
    expect(await verdict("Bash", `echo "oops; git commit -m x`)).toBe("commit-on-trunk");
  });
});

describe("what the refusal says", () => {
  it("names the folder it judged and what to do instead", async () => {
    const commit = await ask("PowerShell", `cd "${repo}"; git commit -m x`, { cwd: tree });
    expect(commit).toContain(repo);
    expect(commit).toContain("git -C <worktree> commit");
    expect(await ask("Bash", "git push")).toContain("open a PR");
    expect(await ask("Bash", "git merge origin/main")).toContain("git pull --ff-only");
  });
});

describe("a human-approved exemption", () => {
  const grant = (scope: WorkflowExemption["scope"]): WorkflowExemption => ({
    id: scope, scope, lifetime: "once", reason: "create_pr is down", grantedAt: 0, uses: 0,
  });

  it.each(TOOLS)("%s: lifts the guard it names", async (tool) => {
    const spent: string[] = [];
    expect(await verdict(tool, "git commit -m x", { grants: [grant("commit-on-trunk")], spent })).toBeNull();
    expect(spent).toEqual(["commit-on-trunk:commit-on-trunk"]);
  });

  it("does not carry a second violation through with it, nor get spent on the attempt", async () => {
    const both = "git commit -m x && git push origin main";
    const spent: string[] = [];
    expect(await verdict("Bash", both, { grants: [grant("commit-on-trunk")], spent })).toBe("push-to-trunk");
    expect(spent).toEqual([]);
    // `all` covers the whole command, and counts it once.
    expect(await verdict("Bash", both, { grants: [grant("all")], spent })).toBeNull();
    expect(spent).toEqual(["all:commit-on-trunk"]);
  });
});

describe("hostPath", () => {
  it("turns Git Bash's drive paths into Windows ones, and nothing else", () => {
    expect(hostPath("/c/Users/x", "win32")).toBe("C:/Users/x");
    expect(hostPath("/c", "win32")).toBe("C:/");
    expect(hostPath("C:\\Users\\x", "win32")).toBe("C:\\Users\\x");
    expect(hostPath("../x", "win32")).toBe("../x");
    // `/tmp` is wherever Git Bash mounts it, which nothing here can see.
    expect(hostPath("/tmp/x", "win32")).toBeNull();
    expect(hostPath("/c/Users/x", "linux")).toBe("/c/Users/x");
  });
});
