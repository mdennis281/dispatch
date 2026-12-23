import { describe, expect, it } from "vitest";
import { QUESTION_NOTES_SEPARATOR } from "./human-review.js";
import { parseSshKeyAnswer, readSshKeyRequest, SSH_KEY_ANSWERS } from "./ssh-keys.js";

describe("parseSshKeyAnswer", () => {
  it("reads the two allow labels, with or without a note", () => {
    expect(parseSshKeyAnswer(SSH_KEY_ANSWERS.chat)).toEqual({ decision: "chat" });
    expect(parseSshKeyAnswer(`${SSH_KEY_ANSWERS.project}${QUESTION_NOTES_SEPARATOR}only for deploys`)).toEqual({
      decision: "project",
      note: "only for deploys",
    });
  });

  it("never infers a grant from anything else", () => {
    expect(parseSshKeyAnswer(SSH_KEY_ANSWERS.deny)).toEqual({ decision: "deny" });
    expect(parseSshKeyAnswer(undefined)).toEqual({ decision: "deny" });
    expect(parseSshKeyAnswer("yes please")).toEqual({ decision: "deny", note: "yes please" });
    expect(parseSshKeyAnswer(`${SSH_KEY_ANSWERS.chat.toLowerCase()}`).decision).toBe("deny");
  });
});

describe("readSshKeyRequest", () => {
  it("parses the payload and ignores other cards", () => {
    const sshKey = {
      keyId: "k",
      keyName: "Deploy",
      fingerprint: "SHA256:x",
      type: "ssh-ed25519",
      reason: "push",
      projectId: "p",
    };
    expect(readSshKeyRequest({ sshKey })).toEqual(sshKey);
    expect(readSshKeyRequest({ secret: {} })).toBeNull();
    expect(readSshKeyRequest({ sshKey: { ...sshKey, type: "dsa" } })).toBeNull();
  });
});
