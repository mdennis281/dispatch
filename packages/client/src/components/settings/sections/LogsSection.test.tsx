import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { LogRecord } from "@dispatch/shared";
import { LogRowView } from "./LogsSection.js";

const record: LogRecord = {
  time: "2026-12-23T10:11:12.345Z",
  level: "warn",
  scope: "pr-watcher",
  msg: "PR poll failed",
  pid: 7,
  chatId: "c1",
  repo: "o/r",
  err: { name: "ExecaError", message: "gh pr view failed: exit 1: HTTP 502", stack: "    at poll (gh.js:1:1)" },
};

describe("LogRowView", () => {
  it("shows level, scope, message, fields and the error on the line, and the stack only when opened", () => {
    const html = renderToStaticMarkup(<LogRowView record={record} />);
    expect(html).toContain("warn");
    expect(html).toContain("pr-watcher");
    expect(html).toContain("PR poll failed");
    expect(html).toContain("chat=c1");
    expect(html).toContain("ExecaError: gh pr view failed: exit 1: HTTP 502");
    // The stack is in the <details> body, after the summary, and not inside the
    // pretty JSON (where its newlines would be escaped into one long line).
    const summaryEnd = html.indexOf("</summary>");
    expect(html.indexOf("at poll (gh.js:1:1)")).toBeGreaterThan(summaryEnd);
    expect(html).not.toContain("\\n");
  });
});
