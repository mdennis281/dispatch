/** What the composed tool guard and its exemptions say and do, driven through the broker. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveWorkflow, type HarnessToolGuard } from "@dispatch/shared";
import { captureLogs } from "../../log.js";
import { EXEMPTION_ANSWERS } from "../mcp/manager-mcp.js";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

let t: ScriptedBroker;
let guard: HarnessToolGuard;
beforeEach(async () => {
  t = await scriptedBroker();
  await t.start();
  guard = t.specs[0]!.toolGuard!;
});
afterEach(() => t.dispose());

/** Put services on the broker after the start, where the guards look for them on every call. */
const provide = (services: Record<string, unknown>) => Object.assign(t.broker, services);
const notices = () => t.events.flatMap((e) => (e.type === "notice" ? [`${e.level}: ${e.text}`] : []));

/** Sit the chat on the trunk of a reviewed project. */
function onTrunk(): void {
  const live = (t.broker as unknown as { sessions: Map<string, Record<string, unknown>> }).sessions.get("c1")!;
  Object.assign(live, {
    workflow: resolveWorkflow({ workflow: { profile: "review" } }), trunk: "main", branch: "main", inWorktree: false,
  });
}

async function grant(lifetime: "once" | "session", scope: "push-to-trunk" | "all" = "push-to-trunk") {
  const verdict = t.broker.requestExemption("c1", { scope, command: "git push origin main", reason: "tool is down" });
  const answer = EXEMPTION_ANSWERS[lifetime]!;
  t.broker.answerQuestion((await t.card()).id, { answers: [{ questionIndex: 0, optionId: answer, answer }] });
  return verdict;
}

const push = { command: "git push origin main" };

describe("guard exemptions", () => {
  it("counts each use of a session grant, says so, and says so again when it is revoked", async () => {
    onTrunk();
    const verdict = await grant("session");
    expect(verdict).toEqual({
      granted: true,
      exemption: {
        id: expect.any(String), scope: "push-to-trunk", lifetime: "session", reason: "tool is down",
        command: "git push origin main", grantedAt: expect.any(Number), uses: 0,
      },
    });
    expect(await guard("Bash", push, {})).toBeNull();
    expect(await guard("Bash", push, {})).toBeNull();
    const [live] = t.broker.listExemptions("c1");
    expect(live?.uses).toBe(2);
    expect(t.broker.revokeExemption("c1", "someone-else's")).toBe(false);
    expect(t.broker.revokeExemption("nobody", live!.id)).toBe(false);
    expect(t.broker.revokeExemption("c1", live!.id)).toBe(true);
    expect(await guard("Bash", push, {})).toMatch(/request_exemption/);
    expect(notices()).toEqual([
      "warn: Guard lifted for this chat: pushing to the trunk (rest of the session).",
      "warn: Exemption used (push-to-trunk): git push origin main",
      "warn: Exemption used (push-to-trunk): git push origin main",
      "info: Guard restored: pushing to the trunk is refused again.",
    ]);
    const published = t.events.flatMap((e) => (e.type === "chat-exemptions" ? [e.exemptions.map((x) => x.uses)] : []));
    expect(published).toEqual([[0], [1], [2], []]);
  });

  it("says a one-shot is spent, and clips a long command", async () => {
    onTrunk();
    await grant("once");
    await guard("Bash", { command: `git push origin main ${"x".repeat(200)}` }, {});
    expect(notices()).toEqual([
      "warn: Guard lifted for this chat: pushing to the trunk (one command).",
      expect.stringMatching(/^warn: Exemption used \(push-to-trunk\): git push origin main x+.{0,3} — that was the one shot; the guard is back\.$/),
    ]);
    expect(notices()[1]!.length).toBeLessThan(230);
  });

  it("hands out copies, so a caller cannot drop a guard by editing the list", async () => {
    await grant("session", "all");
    t.broker.listExemptions("c1").length = 0;
    expect(t.broker.listExemptions("c1")).toHaveLength(1);
    expect(t.broker.listExemptions("nobody")).toEqual([]);
  });
});

describe("the composed guard", () => {
  it("asks the chat's own terminals where a terminal command would run", async () => {
    onTrunk();
    const [checkout, task] = ["checkout", "task"].map((n) => join(t.repo, "..", n)) as [string, string];
    for (const [dir, branch] of [[checkout, "main"], [task, "feat/x"]] as const) {
      await mkdir(join(dir, ".git"), { recursive: true });
      await writeFile(join(dir, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
    }
    let cwd = checkout;
    const asked: unknown[] = [];
    provide({
      terminals: {
        whereIs: (ident: unknown) => {
          asked.push(ident);
          return { cwd, flavour: "powershell" };
        },
      },
    });
    const live = (t.broker as unknown as { sessions: Map<string, Record<string, unknown>> }).sessions.get("c1")!;
    expect(live.startCwd).toBe(t.repo); // stamped when the session was built
    const commit = () => guard("mcp__dispatch-workspace__terminal", { name: "git", command: "git commit -m x" }, {});
    live.startCwd = checkout;
    expect(await commit()).toMatch(/guard: "commit-on-trunk"/);
    live.startCwd = cwd = task;
    expect(await commit()).toBeNull();
    expect(asked[0]).toMatchObject({ chatId: "c1", name: "git" });
  });

  it("only claims an issue for the watcher when it knows the repo is the project's", async () => {
    const issue = (repo?: string) => guard("Bash", { command: `gh issue create ${repo ? `-R ${repo} ` : ""}-t x` }, {});
    const projectConfig = { getConfig: () => ({ issues: { enabled: true } }) };
    expect(await issue()).toBeNull(); // no issue service at all
    provide({ issues: { sourceFor: async () => ({ source: { repo: "Acme/API" } }) }, projectConfig });
    expect(await issue("https://github.com/acme/api.git")).toMatch(/issue_create/);
    expect(await issue("acme/other")).toBeNull();
    for (const sourceFor of [async () => null, async () => Promise.reject(new Error("offline"))]) {
      provide({ issues: { sourceFor } });
      expect(await issue("acme/api")).toBeNull();
      expect(await issue()).toMatch(/issue_create/);
    }
  });

  it("lets the call through and logs it when a guard itself breaks", async () => {
    provide({
      issues: {},
      projectConfig: {
        getConfig: () => {
          throw new Error("bad config");
        },
      },
    });
    const logs = captureLogs();
    try {
      expect(await guard("Bash", { command: "gh issue create -t x" }, {})).toBeNull();
      expect(logs.records.map((r) => [r.level, r.scope, r.msg])).toEqual([["warn", "broker", "a tool guard threw"]]);
    } finally {
      logs.restore();
    }
  });

  it("finds a subagent by the call's own id, and warns when its directory has moved", async () => {
    const [home, other] = ["home", "other"].map((n) => join(t.repo, "..", n)) as [string, string];
    for (const wt of [home, other]) {
      await mkdir(wt);
      await writeFile(join(wt, ".git"), `gitdir: ${join(t.repo, "..", ".bare", "worktrees", "x")}`);
    }
    // The row for each call names the run that issued it; the hook names only the agent.
    for (const id of ["tu-1", "tu-2"]) {
      t.runtime().emit({ type: "tool-use", toolUseId: id, name: "Edit", input: {}, parentToolUseId: "task-1" });
    }
    await expect.poll(async () => (await t.rows("c1")).filter((r) => r.kind === "tool_use").length).toBe(2);
    const edit = (dir: string, ctx: object) =>
      guard("Edit", { file_path: join(dir, "a.ts") }, { agentId: "agent-9", cwd: dir, ...ctx });
    expect(await edit(home, { toolUseId: "tu-1" })).toBeNull();
    expect(await edit(other, { toolUseId: "tu-2" })).toContain(home);
    // An id nobody recorded is tracked under the agent's own, a thread with no history yet.
    expect(await edit(other, { toolUseId: "unseen" })).toBeNull();
    expect(notices().map((n) => n.replaceAll(home, "<home>").replaceAll(other, "<other>"))).toEqual([
      "warn: A subagent's working directory moved: it started in <home> and is now in <other>. Check which branch " +
        "its work is landing on before you commit.",
    ]);
  });
});
