import { describe, expect, it } from "vitest";
import { isTerminalTool, LOCAL_RUN_HOST, readTerminalResult, terminalHostText } from "./terminal-result.js";

const MAC = { id: "remote-host/garage-mac", label: "garage-mac" };

describe("readTerminalResult", () => {
  it("finds the host after a long notice, and keeps only the output in the body", () => {
    const text = `This chat's managed terminals run on garage-mac.\n- Keep git local.\n\n[mac]${terminalHostText(MAC)} cwd=/Users/d/a b exit=0\nhello\nthere`;
    expect(readTerminalResult(text)).toEqual({
      host: MAC,
      notice: "This chat's managed terminals run on garage-mac.\n- Keep git local.",
      body: "hello\nthere",
    });
  });

  it("reads a fallback, a label with brackets, a refusal and a background start", () => {
    const fell = { id: "local", label: "this machine", fallbackFrom: "garage-mac" };
    expect(readTerminalResult(`[a]${terminalHostText(fell)} cwd=C:\\x exit=1`)?.host).toEqual(fell);
    const odd = { id: "p/box", label: "box (old)" };
    expect(readTerminalResult(`[a]${terminalHostText(odd)} cwd=/ exit=-1\nx`)).toMatchObject({ host: odd, body: "x" });
    expect(readTerminalResult(`[a]${terminalHostText(MAC)} cwd=/x NOT RUN: files changed`)).toEqual({
      host: MAC, notice: "", body: "NOT RUN: files changed",
    });
    expect(readTerminalResult(`[a] started in the background${terminalHostText(MAC)} (cwd=/x). Read it`)).toEqual({
      host: MAC, notice: "", body: "Started in the background (cwd=/x). Read it",
    });
  });

  it("says this machine when nothing is named, unless it may have run nowhere", () => {
    expect(readTerminalResult("[a] cwd=C:\\x exit=0\nok")?.host).toEqual(LOCAL_RUN_HOST);
    expect(readTerminalResult("[a] cwd=C:\\x exit=n/a\n(did not start)")).toEqual({ notice: "", body: "(did not start)" });
  });

  it("takes the run's own line and not one the command printed", () => {
    const text = `[a] cwd=/x exit=0\n[b]${terminalHostText(MAC)} cwd=/y exit=0`;
    expect(readTerminalResult(text)?.host).toEqual(LOCAL_RUN_HOST);
    expect(readTerminalResult("just text")).toBeNull();
  });
});

it("knows the terminal tool from its neighbours", () => {
  expect(isTerminalTool("mcp__dispatch-workspace__terminal")).toBe(true);
  expect(isTerminalTool("mcp__dispatch-workspace__terminal_output")).toBe(false);
  expect(isTerminalTool("mcp__other__terminal")).toBe(false);
  expect(isTerminalTool("Bash")).toBe(false);
});
