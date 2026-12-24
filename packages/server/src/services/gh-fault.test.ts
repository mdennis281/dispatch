/**
 * GitHub failures the exec layer reports as success. Each ends in `null` for the caller, exactly
 * as before; what is asserted here is that the log can now say why.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Chat, Project } from "@dispatch/shared";
import { EventBus } from "../bus.js";
import { captureLogs, resetLoggingForTest, type LogCapture } from "../log.js";
import type { Store } from "../store/index.js";
import { GitHubService, type ExecaLike } from "./github.js";

let logs: LogCapture;
beforeEach(() => {
  resetLoggingForTest();
  logs = captureLogs();
});
afterEach(() => {
  logs.restore();
  resetLoggingForTest();
});

const answering = (...out: string[]): ExecaLike => async () => ({ stdout: out.shift() ?? "", exitCode: 0 });
const service = (exec: ExecaLike, store?: Partial<Store>) =>
  new GitHubService({ bus: new EventBus(), exec, ...(store ? { store: store as Store } : {}) });

describe("GitHub answers that are not answers", () => {
  it("logs an HTML error page once however often it is polled, without its body", async () => {
    const page = "<!DOCTYPE html><p>Unicorn! secret-looking-text</p>";
    const gh = service(async () => ({ stdout: page, exitCode: 1 }));
    for (let i = 0; i < 5; i++) expect(await gh.pollPrState("o/r", 7)).toBeNull();
    expect(logs.records).toHaveLength(1);
    expect(logs.records[0]).toMatchObject({
      level: "warn", scope: "github", msg: "gh answered with something that is not JSON", cmd: "gh api graphql",
    });
    expect(JSON.stringify(logs.records)).not.toContain("Unicorn");
  });

  it("logs the errors a GraphQL body carries, once for each PR", async () => {
    const body = JSON.stringify({ errors: [{ message: "API rate limit exceeded" }, null] });
    const gh = service(async () => ({ stdout: body, exitCode: 1 }));
    for (const n of [7, 8, 7]) expect(await gh.pollPrState("o/r", n)).toBeNull();
    expect(logs.records.map((r) => r.number)).toEqual([7, 8]);
    expect(logs.records[0]).toMatchObject({
      msg: "GitHub answered a query with errors", repo: "o/r", number: 7, errors: ["API rate limit exceeded", "unknown"],
    });
  });
});

describe("attaching a shipped PR to its chat", () => {
  const pr = {
    number: 42, url: "https://github.com/o/r/pull/42", title: "t", state: "OPEN", headRefName: "f", baseRefName: "main",
  };
  const project = { id: "p1", name: "P", repoPath: "/repo", worktreeRoot: "/wt", subApps: [], createdAt: 1, shipCmd: "pnpm ship" } as unknown as Project;

  it("still ships when the chat cannot be saved, and says the PR was not attached", async () => {
    const gh = service(answering("o/r", "", JSON.stringify([pr]), "[]", "{}"), {
      getChat: async () => ({ id: "c1", prs: [] }) as unknown as Chat,
      saveChat: async () => {
        throw new Error("EBUSY");
      },
    });
    expect((await gh.ship(project, "f", { chatId: "c1" }))?.number).toBe(42);
    expect(logs.records.filter((r) => r.msg === "PR not attached to its chat")).toMatchObject([
      { level: "warn", chatId: "c1", repo: "o/r", number: 42, err: { message: "EBUSY" } },
    ]);
  });
});
