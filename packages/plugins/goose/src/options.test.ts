import { describe, it, expect } from "vitest";
import { levelElsewhere, PERMISSION_LEVEL_ORDER, PERMISSION_LEVELS } from "@dispatch/shared";
import {
  toAcpMode,
  pickPermissionOption,
  toInstructionBlock,
  toEnvironmentBlock,
  toAcpEffort,
  gooseAutoCompactThreshold,
} from "./options.js";
import { resolveGooseRuntime, gooseCandidates } from "./runtime.js";

/** The four options goose 1.51.0 actually offers, captured from a live run. */
const GOOSE_OPTIONS = [
  { optionId: "allow_always", name: "allow_always", kind: "allow_always" },
  { optionId: "allow_once", name: "allow_once", kind: "allow_once" },
  { optionId: "reject_once", name: "reject_once", kind: "reject_once" },
  { optionId: "reject_always", name: "reject_always", kind: "reject_always" },
];

describe("toAcpMode", () => {
  it("maps plan onto the agent's no-tools mode", () => {
    // Stronger than Claude's plan mode: the agent refuses tools rather than
    // the model being asked not to use them.
    expect(toAcpMode("plan")).toBe("chat");
  });

  it("stops asking only for the two modes that mean that", () => {
    expect(toAcpMode("dontAsk")).toBe("auto");
    expect(toAcpMode("bypassPermissions")).toBe("auto");
  });

  it("biases toward asking for the modes ACP cannot express", () => {
    // ACP has no per-tool-kind axis, so acceptEdits cannot mean "edits pass,
    // commands prompt". Mapping it to `auto` would silently auto-approve
    // commands — a safety regression — so all three collapse onto asking.
    expect(toAcpMode("acceptEdits")).toBe("smart_approve");
    expect(toAcpMode("auto")).toBe("smart_approve");
    expect(toAcpMode("default")).toBe("smart_approve");
  });

  it("asks about EVERY call once the mode gates tools, whatever it otherwise meant", () => {
    // `session/request_permission` is this adapter's only interception point,
    // and `auto` raises none while `smart_approve` raises them only for calls
    // the AGENT thinks are sensitive. Under either, a denied tool just runs.
    // So a tool policy forces `approve`: the veto is worth more here than the
    // quiet.
    expect(toAcpMode("bypassPermissions", true)).toBe("approve");
    expect(toAcpMode("dontAsk", true)).toBe("approve");
    expect(toAcpMode("default", true)).toBe("approve");
    expect(toAcpMode("acceptEdits", true)).toBe("approve");
    // Except plan, which already calls no tools at all — "ask" would be a
    // downgrade from "cannot".
    expect(toAcpMode("plan", true)).toBe("chat");
  });
});

describe("pickPermissionOption", () => {
  it("answers with the once variants, never the standing grant", () => {
    // allow_always would outlive the decision the human made and hide every
    // following call from Dispatch's workflow guard.
    expect(pickPermissionOption(GOOSE_OPTIONS, "allow")).toBe("allow_once");
    expect(pickPermissionOption(GOOSE_OPTIONS, "deny")).toBe("reject_once");
  });

  it("matches on kind rather than on the agent's id spelling", () => {
    const odd = [
      { optionId: "x1", kind: "allow_once" },
      { optionId: "x2", kind: "reject_once" },
    ];
    expect(pickPermissionOption(odd, "allow")).toBe("x1");
    expect(pickPermissionOption(odd, "deny")).toBe("x2");
  });

  it("accepts deny as a spelling of reject", () => {
    const opts = [{ optionId: "a", kind: "allow" }, { optionId: "d", kind: "deny" }];
    expect(pickPermissionOption(opts, "deny")).toBe("d");
  });

  it("does not read 'disallow' as an allow", () => {
    // Regression: matching was a bare substring test, and "allow" is a
    // substring of "disallow" — so an ALLOW decision was answered with the
    // DENY option. goose's own four kinds never hit this, but the function
    // exists to generalise to the next ACP agent, and silently inverting a
    // permission answer is the worst possible way to discover that.
    const opts = [
      { optionId: "x1", kind: "disallow_once" },
      { optionId: "x2", kind: "allow_once" },
    ];
    expect(pickPermissionOption(opts, "allow")).toBe("x2");
    expect(pickPermissionOption(opts, "deny")).toBe("x1");
  });

  it("understands other agents' vocabularies", () => {
    const opts = [
      { optionId: "y", kind: "approve_once" },
      { optionId: "n", kind: "decline_once" },
    ];
    expect(pickPermissionOption(opts, "allow")).toBe("y");
    expect(pickPermissionOption(opts, "deny")).toBe("n");
  });

  it("falls back to an option rather than returning nothing", () => {
    // An unanswered permission request hangs the turn forever, so any answer
    // beats no answer.
    expect(pickPermissionOption([{ optionId: "only" }], "allow")).toBe("only");
    expect(pickPermissionOption([], "allow")).toBeUndefined();
  });
});

describe("toInstructionBlock", () => {
  it("joins appends with a blank line", () => {
    expect(toInstructionBlock(["a", "b"])).toBe("a\n\nb");
  });

  it("returns undefined rather than an empty block", () => {
    expect(toInstructionBlock([])).toBeUndefined();
    expect(toInstructionBlock(["", "  "])).toBeUndefined();
  });
});

describe("toEnvironmentBlock", () => {
  it("names the POSIX tools that are absent on Windows, by name", () => {
    // Not decoration. Measured on a real goose chat: asked to search this repo
    // it ran `find … | head`, then `grep` THREE times, got "'grep' is not
    // recognized as an internal or external command" every time, and abandoned
    // the task. The model has to be told before its first command, not after.
    const block = toEnvironmentBlock("win32");
    expect(block).toMatch(/Windows/);
    expect(block).toMatch(/PowerShell/);
    for (const tool of ["grep", "find", "xargs", "head", "tail", "sed", "awk"]) {
      expect(block).toContain(`\`${tool}\``);
    }
    // And says what to reach for instead — naming the absence alone leaves the
    // model to guess the replacement.
    expect(block).toMatch(/Select-String/);
    expect(block).toMatch(/Get-ChildItem/);
  });

  it("does not claim POSIX tools are missing on a POSIX box", () => {
    for (const platform of ["linux", "darwin"] as const) {
      const block = toEnvironmentBlock(platform);
      expect(block).not.toMatch(/PowerShell/);
      expect(block).not.toMatch(/NOT installed/);
    }
    expect(toEnvironmentBlock("darwin")).toMatch(/macOS/);
    expect(toEnvironmentBlock("linux")).toMatch(/Linux/);
  });

  it("names an unusual platform honestly instead of calling it Linux", () => {
    // The block exists to stop the agent being told false things about its
    // box, so a confident wrong "Linux" on a BSD would be the exact bug it is
    // meant to prevent — and worse than vague, because it is specific.
    for (const platform of ["freebsd", "openbsd", "sunos", "aix"] as const) {
      const block = toEnvironmentBlock(platform);
      expect(block).toMatch(new RegExp(`Operating system: ${platform}\\.`));
      expect(block).not.toMatch(/Linux/);
    }
  });

  it("carries the working directory when there is one, and omits the line when not", () => {
    expect(toEnvironmentBlock("linux", "/srv/repo")).toMatch(/Working directory: \/srv\/repo/);
    expect(toEnvironmentBlock("linux")).not.toMatch(/Working directory/);
  });

  it("stays small — it is spending a local model's context window", () => {
    // A 32k window is normal for the models this provider exists to drive, and
    // this is prepended to every session. Cheap guard against it growing into
    // a platform essay.
    expect(toEnvironmentBlock("win32", "C:\\repo").length).toBeLessThan(800);
  });

  it("is a single delimited block, so it reads as context and not as the task", () => {
    const block = toEnvironmentBlock("win32");
    expect(block.startsWith("<environment>")).toBe(true);
    expect(block.trimEnd().endsWith("</environment>")).toBe(true);
  });
});

describe("toAcpEffort", () => {
  it("drops effort because ACP has no field for it", () => {
    expect(toAcpEffort("max")).toBeUndefined();
  });
});

describe("resolveGooseRuntime", () => {
  it("takes an explicit override verbatim", () => {
    const rt = resolveGooseRuntime(
      { DISPATCH_GOOSE_PATH: "/custom/goose" },
      { versionOf: () => "1.51.0", exists: () => false, candidates: () => [] },
    );
    expect(rt).toMatchObject({ path: "/custom/goose", source: "override", available: true });
  });

  it("reports missing rather than throwing when nothing is installed", () => {
    // A greyed-out provider is recoverable; a boot crash is not.
    const rt = resolveGooseRuntime({}, { exists: () => false, candidates: () => ["/nope"] });
    expect(rt).toMatchObject({ kind: "goose", source: "missing", available: false });
    expect(rt.path).toBeUndefined();
  });

  it("skips a candidate it cannot get a version out of", () => {
    // Spawning an unidentifiable binary turns "not installed" into a hang.
    const rt = resolveGooseRuntime(
      {},
      {
        exists: () => true,
        candidates: () => ["/bad", "/good"],
        versionOf: (p) => (p === "/good" ? "1.51.0" : undefined),
      },
    );
    expect(rt).toMatchObject({ path: "/good", version: "1.51.0", source: "installed" });
  });
});

describe("gooseCandidates", () => {
  it("never offers a Downloads path", () => {
    // A stale unzip in Downloads must not silently become the agent runtime.
    const all = gooseCandidates({
      HOME: "/home/u",
      USERPROFILE: "C:\\Users\\u",
      LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
      PATH: "",
    });
    expect(all.some((p) => /downloads/i.test(p))).toBe(false);
    expect(all.length).toBeGreaterThan(0);
  });
});

describe("gooseAutoCompactThreshold", () => {
  it("expresses the token limit as goose's ratio of the window", () => {
    expect(gooseAutoCompactThreshold(16_384, 32_768)).toBe("0.5");
  });

  it("rounds DOWN, so goose fires at the limit and never just past it", () => {
    // 20000 / 32768 = 0.61035…; rounding up would let goose run 2 tokens long.
    expect(gooseAutoCompactThreshold(20_000, 32_768)).toBe("0.6103");
  });

  it("adds nothing when the limit is at or past the window", () => {
    // goose's default 0.8 already compacts before the window fills, and a
    // ratio of 1 or more is goose's spelling of "off".
    expect(gooseAutoCompactThreshold(32_768, 32_768)).toBeUndefined();
    expect(gooseAutoCompactThreshold(64_000, 32_768)).toBeUndefined();
  });

  it("says nothing without a window — a ratio of an unknown is a guess", () => {
    expect(gooseAutoCompactThreshold(16_000, undefined)).toBeUndefined();
    expect(gooseAutoCompactThreshold(undefined, 32_768)).toBeUndefined();
  });

  it("turns goose's own trigger off when auto-compact is off", () => {
    // `0` is goose's off; its reactive compaction on a context-length error
    // still runs, which is what keeps the chat alive.
    expect(gooseAutoCompactThreshold(16_384, 32_768, false)).toBe("0");
    expect(gooseAutoCompactThreshold(undefined, undefined, false)).toBe("0");
  });
});

// As in the Codex plugin: the Permissions page's words, held to this mapping.
it("does what the Permissions page says each level does on goose", () => {
  const says = (level: keyof typeof PERMISSION_LEVELS) => PERMISSION_LEVELS[level].elsewhere.goose;
  for (const level of ["default", "acceptEdits", "auto"] as const) {
    expect(says(level)).toMatch(/judges sensitive/);
    expect(toAcpMode(level)).toBe("smart_approve");
  }
  expect(says("plan")).toMatch(/only chat/);
  expect(toAcpMode("plan")).toBe("chat");
  // The one level that means the reverse of what it does on Claude.
  expect(says("dontAsk")).toMatch(/opposite: it runs everything without asking/);
  expect(says("bypassPermissions")).toBeUndefined();
  for (const level of ["dontAsk", "bypassPermissions"] as const) expect(toAcpMode(level)).toBe("auto");
});

it("asks about every call in a mode that limits tools, as the Permissions page says", () => {
  for (const level of PERMISSION_LEVEL_ORDER) for (const lists of [{ allowedTools: [] }, { disallowedTools: ["Bash"] }]) {
    expect([level, /every call/.test(levelElsewhere(level, lists).goose ?? "")]).toEqual([level, toAcpMode(level, true) === "approve"]);
  }
  expect(levelElsewhere("default", { disallowedTools: [] })).toEqual(PERMISSION_LEVELS.default.elsewhere);
});
