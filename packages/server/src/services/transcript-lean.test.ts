import { describe, it, expect } from "vitest";
import type { ChatMessage, ToolResultRow, ToolUseRow, SystemMessageRow } from "@dispatch/shared";
import { leanRow, leanRows } from "./transcript-lean.js";

function toolUse(name: string, input: Record<string, unknown>): ToolUseRow {
  return { kind: "tool_use", id: "u1", chatId: "c1", ts: 1, toolUseId: "t1", name, input };
}

function toolResult(content: unknown): ToolResultRow {
  return { kind: "tool_result", id: "r1", chatId: "c1", ts: 2, toolUseId: "t1", ok: true, content };
}

/** A payload comfortably over every inline threshold. */
const BIG = "x".repeat(20_000);

describe("lean transcript projection — small payloads pass through", () => {
  it("leaves a small tool_use input verbatim and unflagged", () => {
    const row = toolUse("Bash", { command: "echo hi" });
    const lean = leanRow(row) as ToolUseRow;
    expect(lean).toBe(row); // identity: nothing to copy
    expect(lean.inputOmitted).toBeUndefined();
  });

  it("leaves a small tool_result content verbatim and unflagged", () => {
    const row = toolResult("hi\nthere");
    const lean = leanRow(row) as ToolResultRow;
    expect(lean).toBe(row);
    expect(lean.contentOmitted).toBeUndefined();
    expect(lean.content).toBe("hi\nthere");
  });

  it("never touches the rows that ARE their content", () => {
    const rows: ChatMessage[] = [
      { kind: "assistant", id: "a1", chatId: "c1", ts: 1, text: BIG },
      { kind: "user", id: "u1", chatId: "c1", ts: 2, text: BIG },
      { kind: "notice", id: "n1", chatId: "c1", ts: 3, level: "info", text: BIG },
    ];
    for (const r of rows) expect(leanRow(r)).toBe(r);
  });
});

describe("lean transcript projection — large payloads are clipped + flagged", () => {
  it("keeps the keys a COLLAPSED card renders and drops the bulk", () => {
    const lean = leanRow(
      toolUse("Edit", { file_path: "src/a.ts", old_string: BIG, new_string: BIG }),
    ) as ToolUseRow;
    expect(lean.inputOmitted).toBe(true);
    // The "Open" affordance resolves its file from this key — it must survive.
    expect(lean.input.file_path).toBe("src/a.ts");
    expect(lean.input.old_string).toBeUndefined();
    expect(JSON.stringify(lean).length).toBeLessThan(1_000);
  });

  it("clips a long display string rather than dropping it", () => {
    const lean = leanRow(toolUse("Bash", { command: BIG })) as ToolUseRow;
    const command = lean.input.command as string;
    expect(command.startsWith("xxx")).toBe(true);
    expect(command.length).toBeLessThan(600);
    expect(command.endsWith("…")).toBe(true);
  });

  it("clips a big tool result to a head preview and reports the real size", () => {
    const lean = leanRow(toolResult(BIG)) as ToolResultRow;
    expect(lean.contentOmitted).toBe(true);
    // Serialized size (the two JSON quotes included) — it's the wire cost the
    // card's "48 KB" label is telling the reader about.
    expect(lean.contentBytes).toBe(20_002);
    expect(String(lean.content).length).toBeLessThan(1_600);
    expect(String(lean.content).startsWith("xxx")).toBe(true);
  });

  it("carries a card payload's tail line through the clip, on its own line", () => {
    // A PR or issue card is drawn from that line. Before this, any result over
    // the inline limit lost it, and the collapsed card drew no strip at all
    // until someone opened it — the one thing the projection must keep drawable.
    const tail = `<<dispatch:issue>>${JSON.stringify({ v: 1, tool: "issue_read", n: 5 })}`;
    const lean = leanRow(toolResult([{ type: "text", text: `${BIG}\n${tail}` }])) as ToolResultRow;
    expect(lean.contentOmitted).toBe(true);
    const content = String(lean.content);
    expect(content.startsWith("xxx")).toBe(true);
    expect(content.endsWith(`\n${tail}`)).toBe(true);
    expect(content.length).toBeLessThan(1_700);
    // A payload too big to inline is dropped like any other bulk; the card
    // hydrates on open.
    const huge = `<<dispatch:issue>>${JSON.stringify({ body: BIG })}`;
    const dropped = leanRow(toolResult(`prose\n${huge}`)) as ToolResultRow;
    expect(String(dropped.content)).not.toContain("<<dispatch:");
  });

  it("previews a non-string result payload as readable JSON", () => {
    const lean = leanRow(toolResult({ files: Array.from({ length: 500 }, (_, i) => `f${i}.ts`) })) as ToolResultRow;
    expect(lean.contentOmitted).toBe(true);
    expect(String(lean.content)).toContain("f0.ts");
  });

  it("reduces a big system payload to the model the transcript shows", () => {
    const row: SystemMessageRow = {
      kind: "system",
      id: "s1",
      chatId: "c1",
      ts: 1,
      subtype: "init",
      data: { model: "claude-opus-5", tools: Array.from({ length: 400 }, (_, i) => `tool${i}`) },
    };
    const lean = leanRow(row) as SystemMessageRow;
    expect(lean.dataOmitted).toBe(true);
    expect(lean.data).toEqual({ model: "claude-opus-5" });
  });

  it("ships a big dispatch-input row verbatim — the row IS the turn Dispatch sent", () => {
    // A guard recovery quotes the blocked command; a heredoc commit takes it
    // past the inline limit, and projecting it left nothing to render.
    const row: SystemMessageRow = {
      kind: "system",
      id: "g1",
      chatId: "c1",
      ts: 1,
      subtype: "dispatch-input",
      data: { label: "Guard recovery — continue the task", text: BIG },
    };
    expect(leanRow(row)).toBe(row);
  });

  it("keeps the sent-context summary on an init row, with section bodies clipped", () => {
    // The card under "Session started" draws one line per section with its
    // size — so the size must survive the clip, and the bodies must not ship.
    const row: SystemMessageRow = {
      kind: "system",
      id: "s1",
      chatId: "c1",
      ts: 1,
      subtype: "init",
      data: {
        model: "claude-opus-5",
        tools: Array.from({ length: 400 }, (_, i) => `tool${i}`),
        sentContext: {
          sections: [{ id: "instructions:project", label: "Project instructions", text: BIG, chars: BIG.length }],
          mcpServers: [{ name: "dispatch-chat", origin: "dispatch", transport: "in-process", tools: ["chat_send"] }],
          skills: [{ name: "mcp-setup" }],
        },
      },
    };
    const lean = leanRow(row) as SystemMessageRow;
    const data = lean.data as {
      model: string;
      tools?: unknown;
      sentContext: { clipped: boolean; sections: { text: string; chars: number }[]; mcpServers: { tools?: unknown; toolCount?: number }[] };
    };
    expect(lean.dataOmitted).toBe(true);
    expect(data.tools).toBeUndefined();
    expect(data.sentContext.clipped).toBe(true);
    expect(data.sentContext.sections[0]!.chars).toBe(BIG.length);
    expect(data.sentContext.sections[0]!.text.length).toBeLessThan(300);
    // A count, not the names: the name list is what `data.tools` was dropped for.
    expect(data.sentContext.mcpServers[0]).toMatchObject({ toolCount: 1 });
    expect(data.sentContext.mcpServers[0]!.tools).toBeUndefined();
  });
});

describe("lean transcript projection — file stats survive the clip", () => {
  it("carries an edit's +n −m, computed before the bodies were dropped", () => {
    const lean = leanRow(
      toolUse("Edit", {
        file_path: "src/a.ts",
        old_string: `${BIG}\nconst b = 2;\n${BIG}`,
        new_string: `${BIG}\nconst b = 20;\nconst c = 3;\n${BIG}`,
      }),
    ) as ToolUseRow;
    expect(lean.inputOmitted).toBe(true);
    expect(lean.input.old_string).toBeUndefined();
    // The row still knows what the edit did, which is the whole point.
    expect(lean.fileStat).toEqual({ added: 2, removed: 1 });
  });

  it("carries a read's line range, taken from the numbering the preview truncates", () => {
    const numbered = Array.from({ length: 900 }, (_, i) => `${i + 1}\tline ${i + 1}`).join("\n");
    const [use, result] = leanRows([toolUse("Read", { file_path: "src/a.ts" }), toolResult(numbered)]);
    expect((use as ToolUseRow).name).toBe("Read");
    const lean = result as ToolResultRow;
    expect(lean.contentOmitted).toBe(true);
    expect(lean.fileStat).toEqual({ startLine: 1, endLine: 900, lines: 900 });
  });

  it("leaves a result unstatted when its tool_use is on another page", () => {
    // No paired tool_use ⇒ no tool name ⇒ no claim about what the content means.
    const lean = leanRow(toolResult(BIG)) as ToolResultRow;
    expect(lean.fileStat).toBeUndefined();
  });

  it("adds no stat for a tool that touches no file", () => {
    const lean = leanRow(toolUse("Bash", { command: BIG })) as ToolUseRow;
    expect(lean.fileStat).toBeUndefined();
  });
});

describe("lean transcript projection — todo tools are exempt", () => {
  // The client folds these inputs into the live Tasks strip on every render, so
  // clipping them would silently break task tracking on long chats.
  it.each(["TodoWrite", "TaskCreate", "TaskUpdate"])("keeps a huge %s input whole", (name) => {
    const todos = Array.from({ length: 400 }, (_, i) => ({
      content: `task ${i} ${"y".repeat(100)}`,
      status: "pending",
    }));
    const row = toolUse(name, { todos });
    const lean = leanRow(row) as ToolUseRow;
    expect(lean).toBe(row);
    expect(lean.inputOmitted).toBeUndefined();
    expect((lean.input.todos as unknown[]).length).toBe(400);
  });
});

describe("lean transcript projection — bulk", () => {
  it("shrinks a realistic tool-heavy page by an order of magnitude", () => {
    const page: ChatMessage[] = [];
    for (let i = 0; i < 50; i++) {
      page.push(toolUse("Bash", { command: `run ${i}`, script: BIG }));
      page.push(toolResult(BIG));
    }
    const before = JSON.stringify(page).length;
    const after = JSON.stringify(leanRows(page)).length;
    expect(after).toBeLessThan(before / 10);
    // ...and the projection is pure: the source rows are untouched.
    expect(JSON.stringify(page).length).toBe(before);
  });
});

describe("lean transcript projection — terminal results", () => {
  const TERMINAL = "mcp__dispatch-workspace__terminal";
  const text = `${"Where your terminal runs. ".repeat(200)}\n\n[mac] on garage-mac (\`remote-host/garage-mac\`) cwd=/x exit=0\nthe output`;

  it("keeps the machine and previews what was printed, when the notice is longer than the preview", () => {
    const lean = leanRow(toolResult([{ type: "text", text }]), TERMINAL) as ToolResultRow;
    expect(lean.ranOn).toEqual({ id: "remote-host/garage-mac", label: "garage-mac" });
    expect(lean.content).toBe("the output");
    expect(lean.contentOmitted).toBe(true);
  });

  it("reads nothing off another tool's result", () => {
    expect((leanRow(toolResult(text), "Bash") as ToolResultRow).ranOn).toBeUndefined();
  });
});
