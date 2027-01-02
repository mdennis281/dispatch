import { describe, it, expect } from "vitest";
import {
  LEGACY_MANAGER_SERVER,
  LEGACY_MANAGER_SERVER_ENTRY,
  LEGACY_MANAGER_TOOL_PREFIX,
  MANAGER_CATEGORIES,
  MANAGER_SERVER_NAMES,
  MANAGER_TOOL_CATEGORY,
  MANAGER_TOOL_EXTERNAL,
  MANAGER_TOOL_NAMES,
  externalManagerTools,
  findLegacyManagerMentions,
  isManagerServer,
  isManagerServerOrLegacy,
  isManagerToolName,
  managerServerName,
  managerToolQualifiedName,
  managerToolsInCategory,
  mentionsLegacyManagerServer,
  migrateManagerToolName,
  migrateToolList,
  parseMcpToolName,
} from "./manager-tools.js";

/** A tool name as it was recorded before the split. Composed, not spelled, so
 *  `tools/verify/no-stale-tool-names.mjs` can stay exemption-free. */
const legacy = (tool: string) => `${LEGACY_MANAGER_TOOL_PREFIX}${tool}`;

describe("the registry", () => {
  it("partitions every tool into exactly one category", () => {
    const counted = MANAGER_CATEGORIES.flatMap(managerToolsInCategory);
    expect(counted.sort()).toEqual([...MANAGER_TOOL_NAMES].sort());
    expect(new Set(counted).size).toBe(counted.length);
  });

  it("leaves no category empty", () => {
    // An empty category is a server that would be registered advertising nothing
    // — or, with the broker's skip, a name in the registry nothing ever serves.
    for (const category of MANAGER_CATEGORIES) {
      expect(managerToolsInCategory(category).length, category).toBeGreaterThan(0);
    }
  });

  it("namespaces every server so a project's own can never be shadowed", () => {
    // The manager servers are merged LAST and win every collision. Bare category
    // names would mean a project that configured `github` — the conventional name
    // for GitHub's own MCP server — silently lost its tools, with no error.
    for (const name of MANAGER_SERVER_NAMES) expect(name.startsWith("dispatch-")).toBe(true);
    expect(isManagerServer("github")).toBe(false);
    expect(isManagerServer("memory")).toBe(false);
    expect(isManagerServer("dispatch-github")).toBe(true);
  });

  it("does not recognise the retired server as one of its own", () => {
    expect(isManagerServer(LEGACY_MANAGER_SERVER)).toBe(false);
  });

  it("DOES recognise it on read paths, so history keeps rendering", () => {
    // Transcripts are re-rendered from stored rows forever. A renderer keyed on
    // the strict predicate drops every pre-split call to generic MCP formatting
    // — no shell card, no PR grouping — and nothing errors to say so.
    expect(isManagerServerOrLegacy(LEGACY_MANAGER_SERVER)).toBe(true);
    expect(isManagerServerOrLegacy("dispatch-github")).toBe(true);
    expect(isManagerServerOrLegacy("playwright")).toBe(false);
    expect(isManagerServerOrLegacy("my-manager")).toBe(false);
  });

  it("builds a qualified name that round-trips through the parser", () => {
    for (const tool of MANAGER_TOOL_NAMES) {
      const qualified = managerToolQualifiedName(tool);
      const parsed = parseMcpToolName(qualified)!;
      expect(parsed.tool).toBe(tool);
      expect(parsed.server).toBe(managerServerName(MANAGER_TOOL_CATEGORY[tool]));
      expect(isManagerServer(parsed.server)).toBe(true);
    }
  });
});

describe("parseMcpToolName", () => {
  it("returns undefined for a built-in tool", () => {
    expect(parseMcpToolName("Bash")).toBeUndefined();
  });

  it("keeps a server name that itself contains underscores whole", () => {
    expect(parseMcpToolName("mcp__ssh_hass_hub__run-command")).toEqual({
      server: "ssh_hass_hub",
      tool: "run-command",
    });
  });

  it("treats a malformed name as an MCP call rather than a built-in", () => {
    expect(parseMcpToolName("mcp__lonely")).toEqual({ server: "lonely", tool: "lonely" });
  });
});

describe("migrating an allowlist", () => {
  it("rewrites a stale entry to its category server", () => {
    expect(migrateManagerToolName(legacy("terminal"))).toBe("mcp__dispatch-workspace__terminal");
    expect(migrateManagerToolName(legacy("create_pr"))).toBe("mcp__dispatch-github__create_pr");
  });

  it("leaves a current entry alone", () => {
    expect(migrateManagerToolName("mcp__dispatch-workspace__terminal")).toBeNull();
    expect(migrateManagerToolName("Bash")).toBeNull();
  });

  it("is idempotent — the whole point, since it runs on every boot", () => {
    const once = migrateToolList([legacy("terminal"), "Bash"]);
    const twice = migrateToolList(once.tools);
    expect(once.tools).toEqual(["mcp__dispatch-workspace__terminal", "Bash"]);
    expect(twice.tools).toEqual(once.tools);
    expect(twice.changed).toEqual([]);
  });

  it("keeps a scoped entry scoped", () => {
    // Dropping the argument pattern would silently WIDEN a permission the human
    // deliberately narrowed — the one migration bug worse than not migrating.
    expect(migrateManagerToolName(`${legacy("terminal")}(cd *)`)).toBe(
      "mcp__dispatch-workspace__terminal(cd *)",
    );
  });

  it("expands the BARE whole-server entry — the form Claude Code actually writes", () => {
    // `mcp__<server>` means "every tool on this server". It is not a prefix of
    // itself, so a `startsWith(prefix)` test misses the likeliest real entry.
    const out = migrateToolList([LEGACY_MANAGER_SERVER_ENTRY]);
    expect(out.tools).toEqual(MANAGER_SERVER_NAMES.map((n) => `mcp__${n}`));
    expect(out.changed).toHaveLength(MANAGER_SERVER_NAMES.length);
    expect(out.unknown).toEqual([]);
  });

  it("expands a SCOPED whole-server permission, keeping the scope", () => {
    // A bare whole-server grant narrowed to one command by an argument scope.
    // Passing it through unchanged left it neither migrated nor reported.
    const out = migrateToolList([`${LEGACY_MANAGER_SERVER_ENTRY}(cd *)`]);
    expect(out.tools).toEqual(MANAGER_SERVER_NAMES.map((n) => `mcp__${n}(cd *)`));
    expect(out.unknown).toEqual([]);
  });

  it("counts a deduped expansion once, so the boot log matches reality", () => {
    // The same whole-server entry twice must not print sixteen rewrite lines
    // for eight entries.
    const out = migrateToolList([LEGACY_MANAGER_SERVER_ENTRY, LEGACY_MANAGER_SERVER_ENTRY]);
    expect(out.tools).toHaveLength(MANAGER_SERVER_NAMES.length);
    expect(out.changed).toHaveLength(MANAGER_SERVER_NAMES.length);
  });

  it("does not mistake a longer server name for the retired one", () => {
    // `mcp__managerx__foo` shares the leading characters and is somebody else's.
    const out = migrateToolList([
      `${LEGACY_MANAGER_SERVER_ENTRY}x__foo`,
      "mcp__my-manager",
      `${LEGACY_MANAGER_SERVER_ENTRY}2`,
    ]);
    expect(out.tools).toEqual([
      `${LEGACY_MANAGER_SERVER_ENTRY}x__foo`,
      "mcp__my-manager",
      `${LEGACY_MANAGER_SERVER_ENTRY}2`,
    ]);
    expect(out.changed).toEqual([]);
  });

  it("expands a whole-server wildcard across every category", () => {
    // The eight servers together are what the one server was. Collapsing the
    // wildcard to a single category would REVOKE seven eighths of a granted
    // permission — a silent narrowing nobody would connect to the upgrade.
    const out = migrateToolList([legacy("*")]);
    expect(out.tools).toEqual(MANAGER_SERVER_NAMES.map((n) => `mcp__${n}__*`));
    const bare = migrateToolList([legacy("")]);
    expect(bare.tools).toEqual(MANAGER_SERVER_NAMES.map((n) => `mcp__${n}__`));
  });

  it("leaves a legacy entry naming a tool that no longer exists untouched", () => {
    // Guessing at a dead name would invent a permission for a tool nobody has.
    const out = migrateToolList([legacy("teleport")]);
    expect(out.tools).toEqual([legacy("teleport")]);
    expect(out.unknown).toEqual([legacy("teleport")]);
    expect(out.changed).toEqual([]);
  });

  it("reports what it changed, for the log line that records it", () => {
    const out = migrateToolList([legacy("remember"), legacy("worktree")]);
    expect(out.changed).toEqual([
      { from: legacy("remember"), to: "mcp__dispatch-memory__remember" },
      { from: legacy("worktree"), to: "mcp__dispatch-workspace__worktree" },
    ]);
  });

  it("does not duplicate an entry that is already present under both names", () => {
    // A half-migrated list (someone renamed one entry by hand) must not end up
    // granting the same tool twice.
    const out = migrateToolList([legacy("terminal"), "mcp__dispatch-workspace__terminal"]);
    expect(out.tools).toEqual(["mcp__dispatch-workspace__terminal"]);
  });

  it("preserves order and non-manager entries verbatim", () => {
    const out = migrateToolList(["Read", legacy("recall"), "mcp__playwright__browser_click"]);
    expect(out.tools).toEqual([
      "Read",
      "mcp__dispatch-memory__recall",
      "mcp__playwright__browser_click",
    ]);
  });
});

describe("detecting stale config we do not own", () => {
  it("spots every spelling of the retired server, and nothing else", () => {
    expect(mentionsLegacyManagerServer(`{"allow":["${LEGACY_MANAGER_TOOL_PREFIX}terminal"]}`)).toBe(
      true,
    );
    expect(mentionsLegacyManagerServer(`{"allow":["${LEGACY_MANAGER_SERVER_ENTRY}"]}`)).toBe(true);
    expect(mentionsLegacyManagerServer('{"allow":["mcp__dispatch-workspace__terminal"]}')).toBe(
      false,
    );
    expect(mentionsLegacyManagerServer(`{"allow":["${LEGACY_MANAGER_SERVER_ENTRY}x__foo"]}`)).toBe(
      false,
    );
  });

  it("does not flag a server whose name merely STARTS with the retired one", () => {
    // `-` and `.` are legal in a server name, so a `\w`-only lookahead flagged
    // `manager-thing` and named a bare entry that was nowhere in the file.
    for (const other of ["-thing__foo", ".foo", "2", "x__foo"]) {
      const text = `{"allow":["${LEGACY_MANAGER_SERVER_ENTRY}${other}"]}`;
      expect(mentionsLegacyManagerServer(text), other).toBe(false);
      expect(findLegacyManagerMentions(text), other).toEqual([]);
    }
  });

  it("is not stateful across calls", () => {
    // A `g` regex shares `lastIndex` between `.test()` calls and alternates
    // true/false on identical input — which would make the boot warning fire on
    // every other repo scanned.
    const text = `{"allow":["${LEGACY_MANAGER_SERVER_ENTRY}"]}`;
    expect(mentionsLegacyManagerServer(text)).toBe(true);
    expect(mentionsLegacyManagerServer(text)).toBe(true);
  });

  it("lists the distinct entries so a warning can name them", () => {
    const one = legacy("terminal");
    const all = LEGACY_MANAGER_SERVER_ENTRY;
    expect(findLegacyManagerMentions(`["${one}","${all}","${one}"]`)).toEqual([one, all]);
  });
});

describe("isManagerToolName", () => {
  it("does not claim inherited Object properties as tools", () => {
    // A plain `name in MANAGER_TOOL_CATEGORY` would answer true for `toString`,
    // which would let a legacy `toString` entry migrate to nonsense.
    expect(isManagerToolName("toString")).toBe(false);
    expect(isManagerToolName("constructor")).toBe(false);
    expect(isManagerToolName("terminal")).toBe(true);
  });
});

describe("the external verdicts", () => {
  it("has a verdict for every tool and nothing else", () => {
    // The record is typed total, which catches a MISSING verdict at compile
    // time; this catches a stale one left behind after a tool is removed.
    expect(Object.keys(MANAGER_TOOL_EXTERNAL).sort()).toEqual([...MANAGER_TOOL_NAMES].sort());
  });

  it("never exports a tool that acts on the calling chat or puts a card up", () => {
    // The rule, as the tools it most obviously applies to. A regression here
    // would let a bearer token open a shell or merge a PR with no chat to answer for it.
    for (const name of [
      "wait", "context_usage", "compact_context",
      "terminal", "terminal_output", "worktree", "run_subapp", "resource_usage", "stop_processes",
      "ask_user", "request_exemption", "request_human_review", "secret_request",
      "create_pr", "approve_pr", "watch_pr", "post_review", "request_review", "resolve_thread",
      "config_write", "config_delete", "mode_write", "mode_delete", "mcp_add", "mcp_remove",
    ] as const) {
      expect(MANAGER_TOOL_EXTERNAL[name], name).toBe(false);
    }
  });

  it("exports the cross-chat reads and messaging, projects, memory and issues", () => {
    expect(externalManagerTools("chat").sort()).toEqual(
      ["attention_answer", "attention_dismiss", "attention_list", "chat_archive", "chat_ask", "chat_find", "chat_read", "chat_reply", "chat_send", "chat_state", "chat_stop", "chat_summarize", "chat_tree", "events_poll", "persona_list", "spawn_chat", "wait_for_chat"].sort(),
    );
    expect(externalManagerTools("project").sort()).toEqual(["project_info", "project_list"]);
    expect(externalManagerTools("config").sort()).toEqual(["config_list", "config_read", "mode_list"]);
    expect(externalManagerTools("memory")).toEqual(managerToolsInCategory("memory"));
    expect(externalManagerTools("issues")).toEqual(managerToolsInCategory("issues"));
    for (const category of ["github", "confirm", "workspace", "mcp", "session", "secrets"] as const) {
      expect(externalManagerTools(category), category).toEqual([]);
    }
  });
});
