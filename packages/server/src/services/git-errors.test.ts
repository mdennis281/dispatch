import { describe, expect, it } from "vitest";
import { HttpError } from "@dispatch/shared";
import { fileFault, GitCommandError, GitInputError } from "./git-errors.js";
import { serializeError } from "../log-serialize.js";

describe("GitCommandError", () => {
  const failed = new GitCommandError(["commit", "-m", "my private note"], {
    stdout: "", stderr: "error: gpg failed to sign the data\nfatal: failed to write commit object\n", exitCode: 128,
  });

  it("tells the person everything git said, as a 502", () => {
    expect(failed.status).toBe(502);
    expect(failed.message).toBe(
      "git commit -m my private note failed (exit 128): error: gpg failed to sign the data\nfatal: failed to write commit object",
    );
  });

  it("tells the log which command and git's first line, never the arguments", () => {
    const logged = serializeError(failed);
    expect(logged).toMatchObject({ name: "GitCommandError", message: "git commit failed: exit 128: error: gpg failed to sign the data" });
    expect(JSON.stringify(logged)).not.toContain("private");
  });

  it("does not take a stack trace pasted into the commit message for its own frames", () => {
    const pasted = new GitCommandError(["commit", "-m", "fix crash\n\n    at secretHandler (src/x.ts:1:1)\n    at y (z.ts:2:2)"], {
      stdout: "", stderr: "hook declined", exitCode: 1,
    });
    const { stack } = serializeError(pasted);
    expect(stack).toContain("git-errors.test");
    expect(stack).not.toContain("secretHandler");
  });
});

describe("fileFault", () => {
  const errno = (code: string) => Object.assign(new Error(`${code}: nope, open 'C:\\x'`), { code });

  it("says what the OS refused in words", () => {
    const busy = fileFault("save", "a.yaml", errno("EBUSY")) as HttpError;
    expect(busy).toMatchObject({ status: 500, message: "Could not save a.yaml: another program has it open" });
    expect((busy.cause as Error).message).toContain("EBUSY");
    expect((fileFault("read", "a.yaml", errno("EWEIRD")) as Error).message).toBe("Could not read a.yaml: EWEIRD");
    expect(fileFault("read", "src", errno("EISDIR"))).toBeInstanceOf(GitInputError);
  });

  it("hands back what is not an OS error, so a bug stays a bug", () => {
    const bug = new TypeError("x is undefined");
    expect(fileFault("read", "a", bug)).toBe(bug);
  });
});
