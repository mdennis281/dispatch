import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SSH_KEY_ANSWERS, type PermissionRow, type SshKeyRequestPayload } from "@dispatch/shared";
import { SshKeyCard } from "./SshKeyCard.js";

const payload = (over: Partial<SshKeyRequestPayload> = {}): SshKeyRequestPayload => ({
  keyId: "k1",
  keyName: "ai-box (dipduo@10.0.0.77)",
  fingerprint: "SHA256:L+GQpkH1c",
  type: "ssh-ed25519",
  reason: "Replace the password ssh-mcp with key login.",
  projectId: "p1",
  projectName: "bayou-boys",
  ...over,
});

const row = (decision: PermissionRow["decision"], message?: string) =>
  ({
    kind: "permission",
    id: "r1",
    chatId: "c1",
    ts: 0,
    requestId: "q1",
    toolName: "AskUserQuestion",
    input: {},
    decision,
    ...(message ? { message } : {}),
  }) as unknown as PermissionRow;

const html = (decision: PermissionRow["decision"], sshKey: SshKeyRequestPayload, message?: string) =>
  renderToStaticMarkup(<SshKeyCard row={row(decision, message)} sshKey={sshKey} />);

describe("SshKeyCard", () => {
  it("shows an existing key's fingerprint and asks to use it", () => {
    const out = html("pending", payload());
    expect(out).toContain("wants to use");
    expect(out).toContain("SHA256:L+GQpkH1c");
    expect(out).not.toContain("a new SSH key");
  });

  // ssh_key_create: there's no key yet, so no fingerprint — and an empty one
  // must not render as a dangling "ssh-ed25519 · ".
  it("says a create card makes a new key, with no fingerprint to show", () => {
    const out = html("pending", payload({ create: true, keyId: "", fingerprint: "" }));
    expect(out).toContain("wants to create");
    expect(out).toContain("a new SSH key");
    expect(out).toContain("wants a new key");
    expect(out).toContain("generated in Dispatch if you allow it");
  });

  it("reads back a resolved create card as created, or as nothing made", () => {
    const create = payload({ create: true, keyId: "", fingerprint: "" });
    expect(html("allow", create, SSH_KEY_ANSWERS.project)).toContain("Created and granted to every chat in bayou-boys.");
    expect(html("allow", create, SSH_KEY_ANSWERS.chat)).toContain("created · chat");
    expect(html("deny", create)).toContain("Denied. No key was created.");
    expect(html("allow", payload(), SSH_KEY_ANSWERS.chat)).toContain("Granted to this chat.");
  });
});
