import { describe, expect, it } from "vitest";
import { isWithin, redactConfigSecrets, REDACTED, viewerMayDrivePreview, viewerMaySend, viewerPathParams, viewerRefusal } from "./viewer-policy.js";

describe("viewerRefusal", () => {
  it("is default-deny for every non-safe method, allowlist aside", () => {
    expect(viewerRefusal("POST", "/api/anything/new")).not.toBeNull();
    expect(viewerRefusal("PATCH", "/api/auth/oauth/grants/x")).not.toBeNull();
    expect(viewerRefusal("POST", "/api/auth/logout")).toBeNull();
    expect(viewerRefusal("delete", "/api/auth/passkeys/abc")).toBeNull();
    expect(viewerRefusal("POST", "/api/client-errors")).toBeNull();
    // The allowlist is exact: a lookalike path or a different verb is refused.
    expect(viewerRefusal("POST", "/api/auth/logout/extra")).not.toBeNull();
    expect(viewerRefusal("DELETE", "/api/auth/users/abc")).not.toBeNull();
    expect(viewerRefusal("POST", "/api/auth/disable")).not.toBeNull();
  });

  it("allows ordinary GETs and refuses the audited exceptions", () => {
    expect(viewerRefusal("GET", "/api/chats/abc/messages")).toBeNull();
    expect(viewerRefusal("HEAD", "/api/projects")).toBeNull();
    expect(viewerRefusal("GET", "/api/plugins")).toBeNull();
    expect(viewerRefusal("GET", "/api/plugins/x/data")).not.toBeNull();
    expect(viewerRefusal("GET", "/api/fs/details")).not.toBeNull();
    expect(viewerRefusal("GET", "/api/webhooks/x/deliveries")).not.toBeNull();
  });
});

describe("viewerMaySend", () => {
  it("allows only subscription bookkeeping and the keepalive, and refuses names it has never heard of", () => {
    expect(["ping", "connection-lost", "subscribe", "unsubscribe"].every(viewerMaySend)).toBe(true);
    expect(viewerMaySend("send-message")).toBe(false);
    expect(viewerMaySend("question-activity")).toBe(false);
    expect(viewerMaySend("future-action")).toBe(false);
    expect(viewerMaySend("toString")).toBe(false);
  });
});

describe("viewerMayDrivePreview", () => {
  it("lets a viewer watch but not take control or send input", () => {
    expect(viewerMayDrivePreview({ type: "control", on: false })).toBe(true);
    expect(viewerMayDrivePreview({ type: "control", on: true })).toBe(false);
    expect(viewerMayDrivePreview({ type: "mouse" })).toBe(false);
    expect(viewerMayDrivePreview({ type: "key" })).toBe(false);
  });
});

describe("repo confinement", () => {
  it("picks out the path parameter only on the routes that trust one", () => {
    expect(viewerPathParams("/api/git/status", { repoPath: "C:/r" })).toEqual(["C:/r"]);
    expect(viewerPathParams("/api/worktrees/file", { worktreePath: "C:/w", relPath: "a" })).toEqual(["C:/w"]);
    expect(viewerPathParams("/api/worktrees", { worktreePath: "C:/w" })).toEqual([]);
    expect(viewerPathParams("/api/git/log", { repoPath: ["C:/a", "C:/b"] })).toHaveLength(1);
  });

  it("resolves `..` and compares case-insensitively on Windows", () => {
    expect(isWithin("C:\\proj", "c:\\PROJ\\sub", "win32")).toBe(true);
    expect(isWithin("C:\\proj", "C:\\proj", "win32")).toBe(true);
    expect(isWithin("C:\\proj", "C:\\proj\\..\\other", "win32")).toBe(false);
    expect(isWithin("C:\\proj", "C:\\project-two", "win32")).toBe(false);
    expect(isWithin("/srv/proj", "/srv/Proj", "linux")).toBe(false);
    expect(isWithin("/srv/proj", "/srv/proj/a/b", "linux")).toBe(true);
  });
});

describe("redactConfigSecrets", () => {
  it("blanks every env and headers value, keeping the keys", () => {
    const out = redactConfigSecrets({
      config: { mcpServers: { a: { command: "x", env: { API_KEY: "sk-live" }, headers: { Authorization: "Bearer t" } } } },
      list: [{ env: { T: "v" } }],
    });
    expect(out.config.mcpServers.a).toEqual({ command: "x", env: { API_KEY: REDACTED }, headers: { Authorization: REDACTED } });
    expect(out.list[0]!.env).toEqual({ T: REDACTED });
  });
});
