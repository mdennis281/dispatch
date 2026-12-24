/**
 * The wording here is what the programs print, captured from gh 2.87.3 and git with no
 * login, a rejected token and an unreachable credential helper. The tokens and hosts are
 * placeholders on purpose: CI's secret scan reads every commit.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureLogs, resetLoggingForTest, type LogCapture } from "../log.js";
import { authFault } from "./exec-auth-fault.js";
import { execBinary, setSpawnImplForTest } from "./exec-binary.js";

const NO_LOGIN =
  "To get started with GitHub CLI, please run:  gh auth login\n" +
  "Alternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.";
const BAD_TOKEN = "gh: Bad credentials (HTTP 401)";
const BAD_TOKEN_GRAPHQL =
  "HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating with:  gh auth login";

const why = (...args: Parameters<typeof authFault>) => authFault(...args)?.why;

describe("authFault", () => {
  it("names the ways gh is not logged in", () => {
    expect(why("gh", ["pr", "view"], { exitCode: 4, stderr: NO_LOGIN })).toBe("not logged in");
    expect(why("gh", ["pr", "view"], { exitCode: 4 })).toBe("not logged in");
    expect(why("gh", ["api", "user"], { exitCode: 1, stderr: BAD_TOKEN })).toMatch(/expired or been revoked/);
    expect(why("gh", ["pr", "list"], { exitCode: 1, stderr: BAD_TOKEN_GRAPHQL })).toMatch(/expired or been revoked/);
    const scopes = "error: your authentication token is missing required scopes [read:project]\nTo request it, run:  gh auth refresh -s read:project";
    expect(why("gh", ["project", "list"], { exitCode: 1, stderr: scopes })).toMatch(/lacks the access/);
  });

  it("names a git remote that refused the credentials", () => {
    for (const stderr of [
      "remote: Invalid username or token.\nfatal: Authentication failed for 'https://example.com/o/r.git/'",
      "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
    ]) {
      expect(why("git", ["fetch"], { exitCode: 128, stderr })).toBe("remote refused the credentials");
    }
  });

  it("leaves every other failure, and the question itself, alone", () => {
    expect(authFault("gh", ["pr", "view"], { exitCode: 1, stderr: 'no pull requests found for branch "x"' })).toBeUndefined();
    expect(authFault("gh", ["api", "x"], { exitCode: 1, stderr: "gh: API rate limit exceeded (HTTP 403)" })).toBeUndefined();
    expect(authFault("gh", ["api", "x"], { exitCode: 1, stderr: "gh: Not Found (HTTP 404)" })).toBeUndefined();
    expect(authFault("git", ["status"], { exitCode: 128, stderr: "fatal: not a git repository" })).toBeUndefined();
    // gh 2.87.3, logged in, in a repository on GitLab. It mentions `gh auth login`.
    const gitlab = "none of the git remotes configured for this repository point to a known GitHub host. " +
      "To tell gh about a new GitHub host, please use `gh auth login`";
    expect(authFault("gh", ["repo", "view"], { exitCode: 1, stderr: gitlab })).toBeUndefined();
    // Exit 4 means something else, or nothing, from any other program.
    expect(authFault("git", ["x"], { exitCode: 4 })).toBeUndefined();
    expect(authFault("gh", ["auth", "status"], { exitCode: 1, stderr: "To log in, run: gh auth login" })).toBeUndefined();
  });
});

describe("an authentication failure in the log", () => {
  let logs: LogCapture;
  beforeEach(() => {
    resetLoggingForTest();
    logs = captureLogs({ level: "info" });
  });
  afterEach(() => {
    logs.restore();
    resetLoggingForTest();
    setSpawnImplForTest(null);
  });

  it("is one warning per cause, however many projects poll, and never carries the arguments", async () => {
    setSpawnImplForTest(async () => ({ exitCode: 4, failed: true, stderr: NO_LOGIN }));
    for (const cwd of ["C:/a", "C:/b", "C:/c"]) {
      await execBinary("gh", ["pr", "list", "--search", "private words"], { cwd, reject: false });
    }
    expect(logs.records).toHaveLength(1);
    expect(logs.records[0]).toMatchObject({
      level: "warn",
      scope: "exec",
      msg: "not authenticated",
      cmd: "gh pr list",
      exitCode: 4,
      why: "not logged in",
      stderr: "To get started with GitHub CLI, please run:  gh auth login",
    });
    expect(JSON.stringify(logs.records)).not.toContain("private words");

    // A different cause is news, and not hidden behind the first.
    setSpawnImplForTest(async () => ({ exitCode: 1, failed: true, stderr: BAD_TOKEN }));
    await execBinary("gh", ["api", "user"], { reject: false });
    expect(logs.records).toHaveLength(2);
  });

  it("does not hide one project's refused remote behind another's", async () => {
    setSpawnImplForTest(async () => ({ exitCode: 128, failed: true, stderr: "git@example.com: Permission denied (publickey)." }));
    for (const cwd of ["C:/a", "C:/b", "C:/a"]) await execBinary("git", ["fetch"], { cwd, reject: false });
    expect(logs.records.map((r) => r.cwd)).toEqual(["C:/a", "C:/b"]);
  });

  it("still records every one at debug", async () => {
    logs.restore();
    logs = captureLogs({ level: "debug" });
    setSpawnImplForTest(async () => ({ exitCode: 4, failed: true, stderr: NO_LOGIN }));
    for (const cwd of ["C:/a", "C:/b"]) await execBinary("gh", ["pr", "list"], { cwd, reject: false });
    const at = (level: string) => logs.records.filter((r) => r.scope === "exec" && r.level === level);
    expect(at("warn")).toHaveLength(1);
    expect(at("debug").map((r) => r.cwd)).toEqual(["C:/a", "C:/b"]);
  });

  it("does not take the place of an event-loop stall", async () => {
    setSpawnImplForTest(() => {
      const until = performance.now() + 1_050;
      while (performance.now() < until) { /* a spawn that blocks */ }
      return Promise.resolve({ exitCode: 4, failed: true, stderr: NO_LOGIN });
    });
    await execBinary("gh", ["pr", "list"], { reject: false });
    expect(logs.records[0]).toMatchObject({ msg: "spawn blocked the event loop", why: "not logged in" });
  });

  it("is logged for a call that throws as well, with a token in the remote's URL scrubbed", async () => {
    setSpawnImplForTest(async () => {
      throw Object.assign(new Error("exit 128"), {
        command: "git push", exitCode: 128, failed: true,
        stderr: "fatal: Authentication failed for 'https://someone:xxxxxxxx@example.com/o/r.git/'",
      });
    });
    await expect(execBinary("git", ["push"])).rejects.toThrow();
    expect(logs.records[0]).toMatchObject({ msg: "not authenticated", why: "remote refused the credentials" });
    expect(JSON.stringify(logs.records)).not.toContain("xxxxxxxx");
  });
});
