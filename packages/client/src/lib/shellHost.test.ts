import { describe, expect, it } from "vitest";
import type { TerminalBackendInfo, TerminalInfo, ToolResultRow, ToolUseRow } from "@dispatch/shared";
import { hostName, hostTone, shellHostOf, shellLanguageOn, shellOutput } from "./shellHost.js";

const call = (name: string, input: Record<string, unknown>) => ({ kind: "tool_use", chatId: "c", name, input }) as ToolUseRow;
const result = (text: string, over: Partial<ToolResultRow> = {}) =>
  ({ kind: "tool_result", content: [{ type: "text", text }], ...over }) as ToolResultRow;
const terminal = call("mcp__dispatch-workspace__terminal", { name: "mac", command: "ls" });
const at = (location?: TerminalInfo["location"]) => ({ name: "mac", location }) as TerminalInfo;
const MAC = { id: "remote-host/garage-mac", label: "garage-mac" };

describe("where a shell row ran", () => {
  it("is this machine for the agent's own shell, whatever its output says", () => {
    const host = shellHostOf(call("Bash", { command: "x" }), result("[a] on m (`r/m`) cwd=/ exit=0"), undefined);
    expect(hostName(host)).toBe("local");
  });

  it("comes from the result, then from what a clipped one carries", () => {
    expect(shellHostOf(terminal, result("[mac] on garage-mac (`remote-host/garage-mac`) cwd=/ exit=0\nhi"), at())).toEqual(MAC);
    expect(shellHostOf(terminal, result("hi", { ranOn: MAC }), at())).toEqual(MAC);
    expect(shellHostOf(terminal, result("hi"), at())).toBeUndefined();
  });

  it("is not taken from what a clipped command printed", () => {
    const clipped = result("one\n[build] cwd=C:\\repo exit=0\ntwo", { ranOn: MAC, contentOmitted: true });
    expect(shellHostOf(terminal, clipped, undefined)).toEqual(MAC);
    expect(shellOutput(terminal, clipped)).toBe("one\n[build] cwd=C:\\repo exit=0\ntwo");
  });

  it("comes from the live terminal while the command runs", () => {
    expect(shellHostOf(terminal, undefined, at({ backend: MAC.id, label: MAC.label, state: "connected" } as never))).toEqual(MAC);
    expect(shellHostOf(terminal, undefined, at({ backend: MAC.id, label: MAC.label, state: "fallback" } as never)))
      .toMatchObject({ id: "local", fallbackFrom: "garage-mac" });
    expect(hostName(shellHostOf(terminal, undefined, at()))).toBe("local");
    expect(shellHostOf(terminal, undefined, undefined)).toBeUndefined();
    expect(shellHostOf(terminal, undefined, { ...at(), archived: true })).toBeUndefined();
  });
});

it("gives a machine the same colour whichever card it is in", () => {
  const two = [{ id: "r/other" }, { id: MAC.id }] as TerminalBackendInfo[];
  expect(hostTone({ id: "local", label: "this machine", fallbackFrom: "garage-mac" }, two)).toBe("accent");
  expect(hostTone(MAC, two)).toBe("agent");
  expect(hostTone({ id: "r/other", label: "other" }, two)).toBe("info");
  expect(hostTone({ id: "r/unpaired", label: "gone" }, two)).toBe("success");
  expect(hostTone(undefined, two)).toBe("muted");
});

it("labels a remote command with that machine's shell", () => {
  const ps = [{ id: MAC.id, label: "x", shell: "powershell" }] as TerminalBackendInfo[];
  expect(shellLanguageOn(MAC, "powershell", [])).toBe("bash");
  expect(shellLanguageOn(MAC, "bash", ps)).toBe("powershell");
  expect(shellLanguageOn({ id: "local", label: "this machine" }, "powershell", [])).toBe("powershell");
});

it("shows what was printed, not where the shell is", () => {
  const text = "This chat's terminals run on garage-mac.\n\n[mac] on garage-mac (`remote-host/garage-mac`) cwd=/ exit=0\nhi";
  expect(shellOutput(terminal, result(text))).toBe("hi");
  expect(shellOutput(call("Bash", {}), result("plain"))).toBe("plain");
});
