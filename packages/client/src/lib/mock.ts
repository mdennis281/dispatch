/**
 * Mock fixture — a realistic offline dataset typed against @dispatch/shared, used to
 * seed the stores so the shell renders exactly as it will with a live backend.
 * 2b replaces this seed with REST snapshots + the WS stream; the store shapes
 * and component props do not change.
 */
import type {
  Project,
  Chat,
  ChatMessage,
  AgentConfig,
  ModeConfig,
  AttentionItem,
  RunnerInstance,
  WorktreeInfo,
  PRInfo,
  PrRecord,
  WorkflowRun,
} from "@dispatch/shared";
import { spawnedPurposeLabel } from "@dispatch/shared";

const now = Date.now();
const ago = (min: number) => now - min * 60_000;

/** A placeholder "screenshot" as an SVG data URL — renders with no asset route. */
function mockShot(label: string, width: number, height: number): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<rect width="100%" height="100%" fill="#1d1b19"/>` +
    `<rect x="24" y="24" width="${width - 48}" height="${height - 48}" rx="10" fill="#2a2724" stroke="#4a443d"/>` +
    `<rect x="48" y="52" width="${Math.round(width * 0.4)}" height="14" rx="4" fill="#e7a53c"/>` +
    `<rect x="48" y="84" width="${width - 96}" height="10" rx="4" fill="#4a443d"/>` +
    `<rect x="48" y="104" width="${Math.round((width - 96) * 0.7)}" height="10" rx="4" fill="#4a443d"/>` +
    `<text x="50%" y="58%" fill="#a89f94" font-family="sans-serif" font-size="20" text-anchor="middle">${label}</text>` +
    `</svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/* ------------------------------------------------------------------ project */

export const MOCK_PROJECT: Project = {
  id: "hivebreak",
  name: "Hivebreak",
  repoPath: "C:/Users/Michael/projects/zombie",
  worktreeRoot: "C:/Users/Michael/projects/zombie-worktrees",
  worktreeCmd: "pnpm worktree",
  shipCmd: "pnpm ship",
  defaultBranch: "main",
  createdAt: ago(60 * 24 * 9),
  subApps: [
    {
      id: "game",
      name: "game",
      path: "apps/client",
      dev: "pnpm dev",
      build: "pnpm build",
      ports: [5173],
      url: "http://localhost:{port}",
    },
    {
      id: "metrics-server",
      name: "metrics-server",
      path: "services/metrics-server",
      dev: "docker compose up",
      dockerCompose: "docker-compose.yml",
      ports: [8080, 5432],
      url: "http://localhost:{port}",
    },
    {
      id: "studio-director",
      name: "studio-director",
      path: "tools/studio-director",
      dev: "node server.mjs",
      ports: [7777],
      url: "http://localhost:{port}",
    },
  ],
};

export const MOCK_PROJECTS: Project[] = [MOCK_PROJECT];

/* --------------------------------------------------------- agents & modes */

export const MOCK_MODES: ModeConfig[] = [
  { id: "plan", name: "Plan", permissionMode: "plan", scope: "global" },
  { id: "auto", name: "Auto", permissionMode: "acceptEdits", scope: "global" },
  { id: "edit", name: "Edit", permissionMode: "default", scope: "global" },
];

export const MOCK_AGENTS: AgentConfig[] = [
  {
    id: "build",
    name: "Builder",
    instructions: "Principal engineer. Small, tested, conventional commits.",
    permissionMode: "default",
    effort: undefined,
    scope: "global",
  },
  {
    id: "reviewer",
    name: "Reviewer",
    instructions: "Adversarial code reviewer. Roast, then suggest fixes.",
    permissionMode: "plan",
    allowedTools: ["Read", "Grep", "Glob", "Bash"],
    effort: undefined,
    scope: "global",
  },
  {
    id: "sprite",
    name: "Sprite Artist",
    instructions: "Generate + iterate top-down sprites via the PIL pipeline.",
    permissionMode: "default",
    effort: undefined,
    scope: "project",
    projectId: "hivebreak",
  },
];

/* -------------------------------------------------------------------- chats */

export const CHAT_NECRO = "chat_necro";
export const CHAT_SETTINGS = "chat_settings";
export const CHAT_STEAM = "chat_steam";
export const CHAT_METRICS = "chat_metrics";
export const CHAT_SCRATCH = "chat_scratch";
/** Spawned BY {@link CHAT_STEAM} — the sidebar's second level. */
export const CHAT_SPAWN_SAVE = "chat_spawn_save";
export const CHAT_SPAWN_UI = "chat_spawn_ui";
/**
 * Spawned and never run — no `sessionId`, which is the one thing that makes a
 * child row draw the DASHED bubble instead of the filled one. It earns a place
 * in the fixture because that render is otherwise unreachable in a screenshot:
 * every other child here carries a session, and a marker nobody can see is a
 * marker that silently stops working.
 */
export const CHAT_SPAWN_AUDIO = "chat_spawn_audio";
/** Reviewers of the PR {@link CHAT_SPAWN_SAVE} opened — the sidebar's THIRD level. */
export const CHAT_REVIEW_82_R2 = "chat_review_82_r2";
export const CHAT_REVIEW_82_R1 = "chat_review_82_r1";

export const MOCK_CHATS: Chat[] = [
  {
    id: CHAT_NECRO,
    projectId: "hivebreak",
    title: "Necromancer elite — wave-10 boss",
    sessionId: "sess_8fa21c",
    agentId: "sprite",
    modeId: "edit",
    effort: "high",
    worktrees: ["C:/Users/Michael/projects/zombie-worktrees/feat-necromancer-elite"],
    prs: [{ number: 71, url: "#", branch: "feat/necromancer-elite", state: "open" }],
    status: "running",
    createdAt: ago(48),
    updatedAt: ago(0.2),
  },
  {
    id: CHAT_SETTINGS,
    projectId: "hivebreak",
    title: "Settings modal cleanup",
    sessionId: "sess_1b7d0e",
    agentId: "build",
    modeId: "plan",
    effort: "medium",
    worktrees: ["C:/Users/Michael/projects/zombie-worktrees/feat-settings-modal-cleanup"],
    prs: [],
    status: "awaiting-input",
    createdAt: ago(96),
    updatedAt: ago(3),
  },
  {
    id: CHAT_STEAM,
    projectId: "hivebreak",
    title: "Steam cloud save",
    sessionId: "sess_44aa19",
    agentId: "build",
    modeId: "auto",
    effort: "xhigh",
    worktrees: ["C:/Users/Michael/projects/zombie-worktrees/feat-steam-cloud-save"],
    prs: [],
    status: "running",
    createdAt: ago(120),
    updatedAt: ago(0.4),
  },
  {
    id: CHAT_METRICS,
    projectId: "hivebreak",
    title: "Metrics dashboard recap",
    sessionId: "sess_09f3b2",
    agentId: "build",
    modeId: "edit",
    effort: "medium",
    worktrees: [],
    prs: [{ number: 66, url: "#", branch: "feat/discord-rich-presence", state: "merged" }],
    status: "done",
    createdAt: ago(60 * 20),
    updatedAt: ago(180),
  },
  // Three levels of one branch, which is the shape the review workflow actually
  // produces and the only thing that exercises the sidebar's tree: a chat, the
  // chats it spawned, and one of THOSE chats' reviewers. Without it the fold,
  // the indents and the two child glyphs are all invisible to a screenshot.
  {
    id: CHAT_SPAWN_SAVE,
    projectId: "hivebreak",
    title: "**save**: cloud slot migration",
    sessionId: "sess_5c1102",
    agentId: "build",
    modeId: "auto",
    effort: "high",
    parentChatId: CHAT_STEAM,
    purpose: { kind: "spawned", label: spawnedPurposeLabel(CHAT_STEAM) },
    worktrees: ["C:/Users/Michael/projects/zombie-worktrees/feat-cloud-slot-migration"],
    prs: [{ number: 82, url: "#", branch: "feat/cloud-slot-migration", state: "open" }],
    status: "waiting",
    createdAt: ago(30),
    updatedAt: ago(0.6),
  },
  {
    id: CHAT_REVIEW_82_R2,
    projectId: "hivebreak",
    title: "**review**: #82 feat(save): cloud slot migration",
    sessionId: "sess_7d9a41",
    modeId: "auto",
    effort: "high",
    reviewOf: "dipduo/zombie#82",
    purpose: { kind: "pr:review", label: "Reviewing PR #82 in dipduo/zombie" },
    worktrees: [],
    prs: [],
    status: "running",
    createdAt: ago(2),
    updatedAt: ago(0.1),
  },
  {
    id: CHAT_REVIEW_82_R1,
    projectId: "hivebreak",
    title: "**review**: #82 feat(save): cloud slot migration",
    sessionId: "sess_2ef880",
    modeId: "auto",
    effort: "high",
    reviewOf: "dipduo/zombie#82",
    purpose: { kind: "pr:review", label: "Reviewing PR #82 in dipduo/zombie" },
    worktrees: [],
    prs: [],
    status: "done",
    createdAt: ago(9),
    updatedAt: ago(7),
  },
  {
    id: CHAT_SPAWN_UI,
    projectId: "hivebreak",
    title: "**ui**: save-slot picker copy",
    sessionId: "sess_b30f77",
    agentId: "build",
    modeId: "edit",
    effort: "medium",
    parentChatId: CHAT_STEAM,
    purpose: { kind: "spawned", label: spawnedPurposeLabel(CHAT_STEAM) },
    worktrees: [],
    prs: [],
    status: "awaiting-input",
    createdAt: ago(26),
    updatedAt: ago(11),
  },
  {
    id: CHAT_SPAWN_AUDIO,
    projectId: "hivebreak",
    title: "**audio**: boss cue ducking",
    // No `sessionId`: opened by its parent and never started. See the id's note.
    agentId: "build",
    modeId: "edit",
    effort: "medium",
    parentChatId: CHAT_STEAM,
    purpose: { kind: "spawned", label: spawnedPurposeLabel(CHAT_STEAM) },
    worktrees: [],
    prs: [],
    status: "idle",
    createdAt: ago(1),
    updatedAt: ago(1),
  },
  {
    id: CHAT_SCRATCH,
    projectId: "hivebreak",
    title: "Scratch — flow-field notes",
    agentId: "build",
    // No mode, effort or model on purpose: the ONE unpinned chat in the fixture,
    // so the composer's "Inherit · …" state is reachable in a screenshot. Every
    // other row pins all three, which is what a chat made before the pins
    // became optional looks like.
    worktrees: [],
    prs: [],
    status: "idle",
    createdAt: ago(60 * 30),
    updatedAt: ago(60 * 6),
  },
];

/* -------------------------------------------------- transcript (necro chat) */

const md = [
  "I'll replace the wave-10 hive boss with a **Necromancer elite** that summons a rolling minion horde instead of one health bar. Plan:",
  "",
  "1. Disable the current `hive` boss spawn at `introWave: 10`.",
  "2. Add a `necromancer` to the `recurringElites` roster — barless, `MinionBoss` tag.",
  "3. Give it a `summon` on cooldown, capped by the archetype minion budget.",
  "",
  "Here's the config shape I'm adding — husks inherit the wave HP cap so endless scaling stays intact:",
  "",
  "```ts",
  "export const necromancer: EliteDef = {",
  "  id: 'necromancer',",
  "  tag: 'MinionBoss',        // barless horde elite",
  "  introWave: 10,",
  "  hp: 2200,",
  "  abilities: [",
  "    { kind: 'summon', cooldown: 6.5, count: 4, minion: 'husk', cap: 18 },",
  "    { kind: 'blink',  cooldown: 9.0, range: 320 },",
  "  ],",
  "};",
  "```",
].join("\n");

/** The necromancer chat's worktree root — file paths resolve against it. */
const WT_NECRO = "C:/Users/Michael/projects/zombie-worktrees/feat-necromancer-elite";

/** `cat -n`-shaped output, so a Read fixture reports a real line range. */
function numbered(from: number, count: number): string {
  return Array.from({ length: count }, (_, i) => `${from + i}\tsource line ${from + i}`).join("\n");
}

/** Expand a compact file-call spec into its tool_use + tool_result pair. */
function fileRun(
  chatId: string,
  calls: Array<{
    name: string;
    input: Record<string, unknown>;
    out?: string;
    ok?: boolean;
    ms?: number;
  }>,
): ChatMessage[] {
  return calls.flatMap((call, i) => [
    {
      kind: "tool_use",
      id: `f${i}`,
      chatId,
      ts: ago(6) + i,
      turn: 0,
      toolUseId: `t_file${i}`,
      name: call.name,
      input: call.input,
    },
    {
      kind: "tool_result",
      id: `f${i}r`,
      chatId,
      ts: ago(6) + i,
      turn: 0,
      toolUseId: `t_file${i}`,
      name: call.name,
      ok: call.ok ?? true,
      isError: call.ok === false ? true : undefined,
      durationMs: call.ms,
      content: call.out ?? "Applied 1 edit.",
    },
  ]);
}

/**
 * Parallel subagent runs in every state the card has to fit: long and short
 * tasks, a long agent name, no description, live, done and failed.
 */
function subagentRows(chatId: string): ChatMessage[] {
  const specs: {
    type: string;
    description?: string;
    mins: number;
    tools: number;
    end?: "done" | "failed";
  }[] = [
    { type: "general-purpose", description: "Seat A: design the save format and its migration path from v1", mins: 6.9, tools: 11, end: "done" },
    { type: "Explore", description: "Find boss spawns", mins: 1.2, tools: 4, end: "failed" },
    { type: "pr-review-toolkit:silent-failure-hunter", description: "Seat C: scope and cost of CI", mins: 10, tools: 48 },
    { type: "general-purpose", mins: 4, tools: 0 },
  ];
  return specs.flatMap((spec, n): ChatMessage[] => {
    const id = `t_sub${n}`;
    const start = ago(spec.mins + 0.5);
    const step = (spec.mins * 60_000) / (spec.tools + 2);
    const base = { chatId, turn: 0 };
    const child = { ...base, parentToolUseId: id };
    const rows: ChatMessage[] = [
      {
        ...base,
        kind: "tool_use",
        id: `sub${n}`,
        ts: start,
        toolUseId: id,
        name: "Agent",
        input: { subagent_type: spec.type, description: spec.description, prompt: "Report back." },
      },
    ];
    if (spec.tools > 0) {
      rows.push({
        ...child,
        kind: "assistant",
        id: `sub${n}a`,
        ts: start + 1,
        model: "claude-opus-4-8",
        effort: "high",
        text: "Starting with the existing code.",
      });
    }
    for (let i = 0; i < spec.tools; i++) {
      const ts = start + step * (i + 1);
      const toolUseId = `${id}_${i}`;
      rows.push({
        ...child,
        kind: "tool_use",
        id: `sub${n}u${i}`,
        ts,
        toolUseId,
        name: "Bash",
        input: { command: `rg -n "saveVersion" packages/server/src/services/persistence/part-${i}` },
      });
      if (spec.end || i < spec.tools - 1) {
        rows.push({
          ...child,
          kind: "tool_result",
          id: `sub${n}r${i}`,
          ts: ts + 1,
          toolUseId,
          ok: true,
          isError: false,
          content: "ok",
        });
      }
    }
    if (spec.end) {
      const ok = spec.end === "done";
      rows.push({
        ...base,
        kind: "tool_result",
        id: `sub${n}end`,
        ts: start + spec.mins * 60_000,
        toolUseId: id,
        ok,
        isError: !ok,
        content: ok ? "The format is **versioned JSON**, one file per slot." : "The run hit an error.",
      });
    }
    return rows;
  });
}

export const MOCK_MESSAGES: Record<string, ChatMessage[]> = {
  [CHAT_NECRO]: [
    {
      kind: "user",
      id: "m1",
      chatId: CHAT_NECRO,
      ts: ago(11),
      turn: 0,
      text: "Replace the wave-10 hive boss with a necromancer that spawns a minion horde. Keep endless scaling intact. Here's the reference silhouette I sketched.",
      images: [
        {
          id: "img1",
          path: "sketch.png",
          mimeType: "image/png",
          alt: "necromancer silhouette sketch",
          width: 96,
          height: 96,
        },
      ],
      origin: "human",
      effort: "high",
    },
    {
      kind: "assistant",
      id: "m2",
      chatId: CHAT_NECRO,
      ts: ago(10),
      turn: 0,
      uuid: "u_2a",
      model: "claude-opus-4-8",
      thinking:
        "The hive boss is the sole phase owner via ai.ts — I must disable its spawn, not add a second mask writer. Minions should reuse the husk archetype and inherit healthScalingMax.",
      text: md,
    },
    {
      kind: "tool_use",
      id: "m3",
      chatId: CHAT_NECRO,
      ts: ago(9),
      turn: 0,
      toolUseId: "t_bash1",
      name: "Bash",
      input: {
        command: "rg -n \"introWave: 10\" packages/config/src/enemies",
        description: "Find the current wave-10 boss registration",
      },
    },
    {
      kind: "tool_result",
      id: "m4",
      chatId: CHAT_NECRO,
      ts: ago(9),
      turn: 0,
      toolUseId: "t_bash1",
      name: "Bash",
      ok: true,
      durationMs: 412,
      content:
        "packages/config/src/enemies/hive.ts:42:  introWave: 10,\npackages/config/src/enemies/index.ts:88:  hive,",
    },
    // Thinking-only turns: the SDK finalizes one message per API turn, so a
    // turn that reasons and then calls a tool is a row with NO text. Two of
    // them around a shell call is the shape a tool-heavy stretch really has.
    {
      kind: "assistant",
      id: "m4a",
      chatId: CHAT_NECRO,
      ts: ago(8.5),
      turn: 0,
      uuid: "u_4a",
      model: "claude-opus-4-8",
      text: "",
      thinking:
        "Only one registration, so the wave-10 slot is a single edit. Before touching it I want to know whether anything reads `introWave` reflectively — the wiki does, and it may cache the boss list.",
    },
    {
      kind: "tool_use",
      id: "m4b",
      chatId: CHAT_NECRO,
      ts: ago(8.4),
      turn: 0,
      toolUseId: "t_bash1b",
      name: "Bash",
      input: { command: "rg -n \"introWave\" packages/wiki/src", description: "Find reflective readers" },
    },
    {
      kind: "tool_result",
      id: "m4c",
      chatId: CHAT_NECRO,
      ts: ago(8.3),
      turn: 0,
      toolUseId: "t_bash1b",
      name: "Bash",
      ok: true,
      durationMs: 220,
      content: "packages/wiki/src/enemies.ts:17:  .sort((a, b) => a.introWave - b.introWave)",
    },
    {
      kind: "assistant",
      id: "m4d",
      chatId: CHAT_NECRO,
      ts: ago(8.2),
      turn: 0,
      uuid: "u_4d",
      model: "claude-opus-4-8",
      text: "",
      thinking:
        "The wiki sorts by introWave at render time and doesn't cache, so swapping the boss is safe. I'll confirm the page still renders before editing.",
    },
    // ToolSearch: a select: load, a keyword search, and a search that found nothing.
    {
      kind: "tool_use",
      id: "m4ts1",
      chatId: CHAT_NECRO,
      ts: ago(7),
      turn: 0,
      toolUseId: "t_toolsearch1",
      name: "ToolSearch",
      input: { query: "select:mcp__chrome__navigate,mcp__chrome__take_screenshot", max_results: 2 },
    },
    {
      kind: "tool_result",
      id: "m4ts1r",
      chatId: CHAT_NECRO,
      ts: ago(7),
      turn: 0,
      toolUseId: "t_toolsearch1",
      name: "ToolSearch",
      ok: true,
      content: [
        { type: "tool_reference", tool_name: "mcp__chrome__navigate" },
        { type: "tool_reference", tool_name: "mcp__chrome__take_screenshot" },
      ],
    },
    {
      kind: "tool_use",
      id: "m4ts2",
      chatId: CHAT_NECRO,
      ts: ago(7),
      turn: 0,
      toolUseId: "t_toolsearch2",
      name: "ToolSearch",
      input: { query: "wiki render", max_results: 5 },
    },
    {
      kind: "tool_result",
      id: "m4ts2r",
      chatId: CHAT_NECRO,
      ts: ago(7),
      turn: 0,
      toolUseId: "t_toolsearch2",
      name: "ToolSearch",
      ok: true,
      content: [{ type: "tool_reference", tool_name: "WebFetch" }],
    },
    {
      kind: "tool_use",
      id: "m4ts3",
      chatId: CHAT_NECRO,
      ts: ago(7),
      turn: 0,
      toolUseId: "t_toolsearch3",
      name: "ToolSearch",
      input: { query: "aseprite palette", max_results: 3 },
    },
    {
      kind: "tool_result",
      id: "m4ts3r",
      chatId: CHAT_NECRO,
      ts: ago(7),
      turn: 0,
      toolUseId: "t_toolsearch3",
      name: "ToolSearch",
      ok: true,
      content: "No matching deferred tools found",
    },
    {
      kind: "tool_use",
      id: "m5",
      chatId: CHAT_NECRO,
      ts: ago(7),
      turn: 0,
      toolUseId: "t_chrome1",
      name: "mcp__chrome__navigate",
      server: "chrome",
      input: {
        url: "http://localhost:5173/?wiki#/enemies/hive",
        waitUntil: "networkidle",
      },
    },
    {
      kind: "tool_result",
      id: "m6",
      chatId: CHAT_NECRO,
      ts: ago(7),
      turn: 0,
      toolUseId: "t_chrome1",
      name: "mcp__chrome__navigate",
      ok: true,
      durationMs: 1840,
      content: {
        title: "Hivebreak — Content Wiki",
        url: "http://localhost:5173/?wiki#/enemies/hive",
        status: 200,
        screenshot: "captured (1440×900)",
      },
    },
    {
      kind: "tool_use",
      id: "m6b",
      chatId: CHAT_NECRO,
      ts: ago(3),
      turn: 0,
      toolUseId: "t_todo1",
      name: "TodoWrite",
      input: {
        todos: [
          {
            content: "Disable the current hive boss spawn at introWave 10",
            activeForm: "Disabling the hive boss spawn",
            status: "completed",
          },
          {
            content: "Add necromancer to the recurringElites roster (barless, MinionBoss)",
            activeForm: "Adding the necromancer to recurringElites",
            status: "in_progress",
          },
          {
            content: "Give it a summon ability capped by the minion budget",
            activeForm: "Wiring the summon ability",
            status: "pending",
          },
          {
            content: "Verify endless HP scaling stays intact (healthScalingMax)",
            activeForm: "Verifying endless HP scaling",
            status: "pending",
          },
        ],
      },
    },
    // A run of file work — the fixture for FileRunGroup. Deliberately mixed
    // (searches, reads, repeated edits to one file, a failure) because the row
    // type earns its keep on a LONG run, not on one tidy edit.
    ...fileRun(CHAT_NECRO, [
      { name: "Grep", input: { pattern: "recurringElites", path: "packages/config/src" }, out: "Found 3 files\npackages/config/src/enemies/index.ts\npackages/config/src/waves/elites.ts\npackages/config/src/waves/schedule.ts", ms: 240 },
      { name: "Read", input: { file_path: `${WT_NECRO}/packages/config/src/waves/elites.ts` }, out: numbered(1, 96), ms: 90 },
      { name: "Read", input: { file_path: `${WT_NECRO}/packages/config/src/enemies/hive.ts`, offset: 30, limit: 40 }, out: numbered(30, 40), ms: 74 },
      { name: "Edit", input: { file_path: `${WT_NECRO}/packages/config/src/enemies/hive.ts`, old_string: "  introWave: 10,\n  boss: true,", new_string: "  introWave: null,\n  boss: false,\n  supersededBy: 'necromancer'," }, ms: 130 },
      { name: "Edit", input: { file_path: `${WT_NECRO}/packages/config/src/enemies/hive.ts`, old_string: "  healthScalingMax: 4.0,", new_string: "  healthScalingMax: 4.0,\n  // moved to the necromancer's minion budget\n  minionCap: 0," }, ms: 118 },
      { name: "Write", input: { file_path: `${WT_NECRO}/packages/config/src/enemies/necromancer.ts`, content: Array.from({ length: 64 }, (_, i) => `line ${i}`).join("\n") }, ms: 210 },
      { name: "Edit", input: { file_path: `${WT_NECRO}/packages/config/src/waves/elites.ts`, old_string: "  hive,\n  wraith,", new_string: "  necromancer,\n  wraith," }, ms: 96 },
      { name: "Edit", input: { file_path: `${WT_NECRO}/packages/game/src/systems/ai.ts`, old_string: "const owner = phaseOwner(wave);", new_string: "const owner = phaseOwner(wave, { elites: true });" }, ok: false, out: "String to replace not found in file.", ms: 61 },
      { name: "Glob", input: { glob: "packages/**/*.test.ts" }, out: "a.test.ts\nb.test.ts\nc.test.ts\nd.test.ts\ne.test.ts\nf.test.ts\ng.test.ts", ms: 55 },
    ]),
    {
      kind: "permission",
      id: "m7",
      chatId: CHAT_NECRO,
      ts: ago(1),
      turn: 0,
      requestId: "perm_write_necro",
      toolName: "Write",
      displayName: "Write",
      title: "Write file",
      description: "packages/config/src/enemies/necromancer.ts",
      decision: "pending",
      input: {
        file_path: "packages/config/src/enemies/necromancer.ts",
        content: "export const necromancer: EliteDef = { … }",
      },
    },
  ],
  [CHAT_SETTINGS]: [
    {
      kind: "user",
      id: "s1",
      chatId: CHAT_SETTINGS,
      ts: ago(30),
      text: "Clean up the settings modal — the plan/edit mode toggle is misaligned and overflows on small viewports.",
      origin: "human",
    },
    {
      kind: "assistant",
      id: "s2",
      chatId: CHAT_SETTINGS,
      ts: ago(28),
      uuid: "u_s2",
      text: "I traced it to the mode toggle using raw `80vh` under the UI-scale zoom. I have two options for the fix — which do you prefer?",
    },
    // A human review card, pending: the one row whose body is EVIDENCE (shots
    // and a preview link) rather than a question. Its screenshots are inline
    // SVG so the card renders here with no asset route behind it.
    {
      kind: "permission",
      id: "s3",
      chatId: CHAT_SETTINGS,
      ts: ago(3),
      turn: 1,
      requestId: "perm_review_settings",
      toolName: "AskUserQuestion",
      displayName: "Review",
      decision: "pending",
      input: {
        questions: [
          {
            header: "Review",
            question: "Settings modal fits small viewports",
            options: [{ label: "Approve" }, { label: "Keep iterating" }, { label: "Stop work" }],
          },
        ],
        review: {
          title: "Settings modal fits small viewports",
          summary:
            "Swapped the raw 80vh for the zoom-aware dvh clamp, so the mode toggle no longer overflows at 125% UI scale. Not sure the tighter footer spacing reads well on a phone.",
          screenshots: [
            { id: "shot_desktop", path: mockShot("Desktop · 125%", 640, 400), mimeType: "image/svg+xml", alt: "desktop-125.png" },
            { id: "shot_phone", path: mockShot("Phone · 390px", 390, 700), mimeType: "image/svg+xml", alt: "phone-390.png" },
          ],
          artifacts: [
            { id: "art_layout", version: 3, title: "Settings modal — spacing options", type: "html" },
            { id: "art_notes", version: 1, title: "Viewport test matrix", type: "markdown" },
          ],
          previewUrl: "http://localhost:5174/#settings",
          prUrl: "https://github.com/mdennis281/hivebreak/pull/231",
        },
      },
    },
  ],
  [CHAT_STEAM]: [
    ...subagentRows(CHAT_STEAM),
    {
      kind: "user",
      id: "st1",
      chatId: CHAT_STEAM,
      ts: ago(20),
      text: "Wire up Steam Cloud auto-save for the run stash. Follow the SDK docs.",
      origin: "human",
    },
    // A session start carrying its sent context — the card "show sent context"
    // hangs off the "Session started" marker. Lean-shaped (previews, `clipped`)
    // as the wire delivers it, so the shell renders exactly what a real chat does.
    {
      kind: "system",
      id: "st1-init",
      chatId: CHAT_STEAM,
      ts: ago(20),
      subtype: "init",
      dataOmitted: true,
      data: {
        model: "claude-opus-5-5[1m]",
        sentContext: {
          clipped: true,
          sections: [
            { id: "mcp-map", label: "Injected MCPs — capability map", chars: 2140, text: "# Injected MCPs\n\nThis is a capability map, not a tool reference. Prefer these MCPs over improvised shell/API equivalents…" },
            { id: "workflow", label: "Workflow profile — review", chars: 3920, text: "# How change ships here\n\nThis project is on the **`review`** workflow profile — a multi-agent repo where several agents work in parallel…" },
            { id: "house-rules", label: "House rules — global + project", chars: 1310, text: "## House rules\n_Set by the human. These ALWAYS apply, in every chat._\n\n### Everywhere\n\nAsk before upgrading stable…" },
            { id: "instructions:global", label: "Global instructions", chars: 2480, text: "## Global instructions\n_Apply to every project on this machine (Dispatch-shipped + operator-authored)._\n\n# Recording what you learn…" },
            { id: "instructions:project", label: "Project instructions", chars: 5811, text: "## Project instructions\n_Authored in `.dispatch/` — project-specific house rules for this repo._\n\n# Working on Hivebreak…" },
            { id: "memory-index", label: "Project memory catalogue", chars: 3150, text: "## Project memory\n\nDurable facts, preferences and corrections your team recorded for THIS project — a lookup catalogue…" },
          ],
          mcpServers: [
            { name: "dispatch-chat", origin: "dispatch", transport: "in-process", status: "connected", tools: ["spawn_chat", "chat_find", "chat_read", "chat_send", "chat_ask", "chat_reply", "wait_for_chat"] },
            { name: "dispatch-github", origin: "dispatch", transport: "in-process", status: "connected", tools: ["create_pr", "watch_pr", "approve_pr", "resolve_thread", "request_review"] },
            { name: "dispatch-memory", origin: "dispatch", transport: "in-process", status: "connected", tools: ["remember", "recall", "forget", "memory_search"] },
            { name: "playwright", origin: "bundled", transport: "stdio", status: "connected", tools: ["browser_navigate", "browser_snapshot", "browser_click", "browser_take_screenshot"] },
            { name: "steamworks-docs", origin: "project", transport: "http", status: "failed", tools: [] },
          ],
          skills: [
            { name: "mcp-setup", description: "Add, configure, debug, or build an MCP server for this project." },
            { name: "cut-a-release", description: "Tag, build and upload a Steam depot." },
          ],
        },
      },
    },
    {
      kind: "assistant",
      id: "st2",
      chatId: CHAT_STEAM,
      ts: ago(2),
      uuid: "u_st2",
      text: "Reading the Steamworks Remote Storage docs and mapping the stash serializer to `FileWrite`/`FileRead`. Setting up the quota check now.",
    },
    // Two peer turns, because they are the ONLY rows in the app whose whole
    // point is that they must not look like the row above them: a `user` turn
    // is the only input channel a session has, so an agent-sent message is
    // structurally identical to something the human typed and is told apart
    // purely by how it renders.
    //
    // The first carries `parts` as well, which is the case that regressed once:
    // memory surfacing appends a `context` part to ANY message, peer ones
    // included, and a peer row with parts used to fall through to the human's
    // speech bubble. Keep it here so that path stays visible in the shell.
    {
      kind: "user",
      id: "st3",
      chatId: CHAT_STEAM,
      ts: ago(1),
      text: "Heads up — I merged the save-format change on #214, so rebase before you touch the serializer.",
      origin: "peer",
      peer: { chatId: CHAT_SETTINGS, title: "Save format v3", projectId: "hivebreak" },
      parts: [
        {
          kind: "text",
          text: "Heads up — I merged the save-format change on #214, so rebase before you touch the serializer.",
        },
        {
          kind: "context",
          label: "2 project memories surfaced — 2 in full",
          text: "### save-format-v3-is-length-prefixed\nThe stash blob gained a 4-byte length prefix in #214.\n\n### steam-quota-is-per-app\nRemote Storage quota is per app id, not per file.",
        },
      ],
    },
    {
      kind: "user",
      id: "st4",
      chatId: CHAT_STEAM,
      ts: ago(1),
      text: "Is the quota check going to need its own settings toggle, or can I assume it is always on?",
      origin: "peer",
      peer: {
        chatId: CHAT_SETTINGS,
        title: "Save format v3",
        projectId: "hivebreak",
        askId: "ask_7f3a",
      },
    },
    // A memory round trip: a `remember` whose body is a markdown document, and
    // the `recall` that reads it back. The inspector should show both as
    // markdown in their own sections, not as a JSON string full of `\n`.
    {
      kind: "tool_use",
      id: "stm1",
      chatId: CHAT_STEAM,
      ts: ago(0.95),
      turn: 1,
      toolUseId: "t_remember",
      name: "mcp__dispatch-memory__remember",
      input: {
        name: "save-format-v3",
        description: "Cloud saves are length-prefixed since v3 — never read a slot without the header",
        type: "project",
        body:
          "Save slots are **length-prefixed** from format v3 on.\n\n" +
          "- read the 4-byte header first\n- `SaveSlots.max` is the slot count, not 3\n\n" +
          "**Why:** v2 readers silently truncated slots over 64KB.\n\nSee [[steam-cloud-quota]].",
      },
    },
    {
      kind: "tool_result",
      id: "stm2",
      chatId: CHAT_STEAM,
      ts: ago(0.95),
      turn: 1,
      toolUseId: "t_remember",
      name: "mcp__dispatch-memory__remember",
      ok: true,
      durationMs: 42,
      content:
        `Remembered "save-format-v3" (project). It's saved to project memory and will be injected into future sessions. Use recall to read it back.`,
    },
    {
      kind: "tool_use",
      id: "stm3",
      chatId: CHAT_STEAM,
      ts: ago(0.94),
      turn: 1,
      toolUseId: "t_recall",
      name: "mcp__dispatch-memory__recall",
      input: { query: "save format" },
    },
    {
      kind: "tool_result",
      id: "stm4",
      chatId: CHAT_STEAM,
      ts: ago(0.94),
      turn: 1,
      toolUseId: "t_recall",
      name: "mcp__dispatch-memory__recall",
      ok: true,
      durationMs: 31,
      content:
        `2 match(es) for "save format":\n\n` +
        "### save-format-v3 (project)\nCloud saves are length-prefixed since v3 — never read a slot without the header\n\n" +
        "Save slots are **length-prefixed** from format v3 on.\n\n- read the 4-byte header first\n- `SaveSlots.max` is the slot count, not 3\n\n" +
        "**Why:** v2 readers silently truncated slots over 64KB.\n\nSee [[steam-cloud-quota]]." +
        "\n\n---\n\n" +
        "### steam-cloud-quota (reference) — linked\nSteam Cloud gives each app 100MB across all slots\n\n" +
        "Quota is per app, not per slot. Docs: https://partner.steamgames.com/doc/features/cloud",
    },
    // `wait({ terminal })` in its three endings — the command finished first,
    // the time ran out first, and still sleeping — plus the wake a chat gets
    // when a background command it did NOT wait on ends. Each sleep row must
    // stay ONE line: the condition rides beside the countdown, not under it.
    {
      kind: "tool_use",
      id: "stw1",
      chatId: CHAT_STEAM,
      ts: ago(0.93),
      turn: 1,
      toolUseId: "t_wait_ended",
      name: "mcp__dispatch-session__wait",
      input: { seconds: 840, terminal: "hip-grid7", reason: "turn-span grid" },
    },
    {
      kind: "tool_result",
      id: "stw2",
      chatId: CHAT_STEAM,
      ts: ago(0.93),
      turn: 1,
      toolUseId: "t_wait_ended",
      name: "mcp__dispatch-session__wait",
      ok: true,
      durationMs: 372_000,
      content:
        "`hip-grid7` exited 0 after 6m 12s. Stopped waiting after 6m 12s.\nLast lines:\nAll 8 sets clean" +
        '\n{"terminal":"hip-grid7","ended":true,"exitCode":0,"waitedSeconds":372}',
    },
    {
      kind: "tool_use",
      id: "stw3",
      chatId: CHAT_STEAM,
      ts: ago(0.925),
      turn: 1,
      toolUseId: "t_wait_timeout",
      name: "mcp__dispatch-session__wait",
      input: { seconds: 600, terminal: "bake-psf" },
    },
    {
      kind: "tool_result",
      id: "stw4",
      chatId: CHAT_STEAM,
      ts: ago(0.925),
      turn: 1,
      toolUseId: "t_wait_timeout",
      name: "mcp__dispatch-session__wait",
      ok: true,
      durationMs: 600_000,
      content:
        "Waited 600s; 'bake-psf' is still running. You will get a message when it ends — end your turn or do other work rather than waiting again." +
        '\n{"terminal":"bake-psf","ended":false,"waitedSeconds":600}',
    },
    {
      kind: "user",
      id: "stw5",
      chatId: CHAT_STEAM,
      ts: ago(0.92),
      text: "`bake-psf` exited 1 after 22m 4s.\n\nRead more with terminal_output({ name }).",
      parts: [
        {
          kind: "brief",
          label: "Background command finished",
          text: "`bake-psf` exited 1 after 22m 4s.\n\nRead more with terminal_output({ name }).",
        },
        {
          kind: "context",
          label: "bake-psf — last lines",
          text: "`bake-psf` last lines:\n```\nplussize-female: 2 to fix\ndone in 1324s\n```",
        },
      ],
    },
    {
      kind: "user",
      id: "stw5b",
      chatId: CHAT_STEAM,
      ts: ago(0.918),
      text: "Run #16 of the scheduled chat.\n\n**Scheduled prompt**\n\nCheck the bake.\nReport only what changed.",
      parts: [
        {
          kind: "brief",
          label: "Scheduled run #16 — Bake check",
          text: "Run #16 of the scheduled chat **Bake check** (`bake-check`), started on schedule.",
        },
        { kind: "instructions", label: "Scheduled prompt", text: "Check the bake.\nReport only what changed." },
      ],
    },
    {
      kind: "tool_use",
      id: "stw6",
      chatId: CHAT_STEAM,
      ts: ago(0.915),
      turn: 1,
      toolUseId: "t_wait_running",
      name: "mcp__dispatch-session__wait",
      input: { seconds: 840, terminal: "hip-grid8", reason: "cruise-turn grid" },
    },
    // The other direction: this chat talking TO its peers. One of each shape
    // the card has to resolve — a spawn whose chat id is only in the RESULT, a
    // send and an ask that name theirs in the arguments, and a wait still in
    // flight. Every one should read as a chat title, never as an id.
    {
      kind: "tool_use",
      id: "st5",
      chatId: CHAT_STEAM,
      ts: ago(0.9),
      turn: 1,
      toolUseId: "t_spawn",
      name: "mcp__dispatch-chat__spawn_chat",
      input: {
        prompt:
          "Migrate the cloud save slots to the v3 length-prefixed format. Land it through a reviewed PR.",
        title: "**save**: cloud slot migration",
        effort: "high",
        reason: "The serializer change is a separable workstream.",
      },
    },
    {
      kind: "tool_result",
      id: "st6",
      chatId: CHAT_STEAM,
      ts: ago(0.9),
      turn: 1,
      toolUseId: "t_spawn",
      name: "mcp__dispatch-chat__spawn_chat",
      ok: true,
      durationMs: 1840,
      content:
        `Spawned chat "**save**: cloud slot migration" in Hivebreak and sent it the brief. It runs independently of this one — use wait_for_chat if you need to sequence behind it.\n` +
        JSON.stringify({ approved: true, autoApproved: true, chatId: CHAT_SPAWN_SAVE, title: "**save**: cloud slot migration", projectId: "hivebreak" }),
    },
    {
      kind: "tool_use",
      id: "st7",
      chatId: CHAT_STEAM,
      ts: ago(0.8),
      turn: 1,
      toolUseId: "t_send",
      name: "mcp__dispatch-chat__chat_send",
      input: {
        chatId: CHAT_SPAWN_UI,
        message: "The slot picker should read the slot count from `SaveSlots.max`, not the hardcoded 3 — it changes with the v3 migration.",
        delivery: "queue",
      },
    },
    {
      kind: "tool_result",
      id: "st8",
      chatId: CHAT_STEAM,
      ts: ago(0.8),
      turn: 1,
      toolUseId: "t_send",
      name: "mcp__dispatch-chat__chat_send",
      ok: true,
      durationMs: 96,
      content:
        `Sent to chat ${CHAT_SPAWN_UI}. It is mid-turn, so the message is queued and will be delivered the moment that turn ends.\n` +
        JSON.stringify({ ok: true, chatId: CHAT_SPAWN_UI, held: true, interrupted: false, woke: false }),
    },
    {
      kind: "tool_use",
      id: "st9",
      chatId: CHAT_STEAM,
      ts: ago(0.6),
      turn: 1,
      toolUseId: "t_ask",
      name: "mcp__dispatch-chat__chat_ask",
      input: {
        chatId: CHAT_SETTINGS,
        question: "Did #214 change the slot header, or only the blob body?",
        timeoutSeconds: 600,
      },
    },
    {
      kind: "tool_result",
      id: "st10",
      chatId: CHAT_STEAM,
      ts: ago(0.5),
      turn: 1,
      toolUseId: "t_ask",
      name: "mcp__dispatch-chat__chat_ask",
      ok: true,
      durationMs: 42_000,
      content:
        `Chat ${CHAT_SETTINGS} answered:\nOnly the blob body — the slot header is byte-identical to v2.\n` +
        JSON.stringify({ answered: true, chatId: CHAT_SETTINGS }),
    },
    {
      kind: "tool_use",
      id: "st11",
      chatId: CHAT_STEAM,
      ts: ago(0.4),
      turn: 1,
      toolUseId: "t_waitchat",
      name: "mcp__dispatch-chat__wait_for_chat",
      input: { chatId: CHAT_SPAWN_SAVE, timeoutSeconds: 3600 },
    },
  ],
};

/* --------------------------------------------------------- attention queue */

export const MOCK_ATTENTION: AttentionItem[] = [
  {
    id: "att_necro",
    chatId: CHAT_NECRO,
    kind: "permission",
    summary: "Necromancer elite — allow Write necromancer.ts?",
    projectId: "hivebreak",
    permissionRequestId: "perm_write_necro",
    createdAt: ago(1),
  },
  {
    id: "att_settings",
    chatId: CHAT_SETTINGS,
    kind: "question",
    summary: "Review: Settings modal fits small viewports",
    projectId: "hivebreak",
    permissionRequestId: "perm_review_settings",
    createdAt: ago(3),
  },
  {
    id: "att_metrics",
    chatId: CHAT_METRICS,
    kind: "done",
    summary: "Metrics dashboard recap — turn complete",
    projectId: "hivebreak",
    createdAt: ago(180),
  },
];

/* ---------------------------------------------------------------- runners */

export const MOCK_RUNNERS: RunnerInstance[] = [
  {
    id: "run_metrics",
    projectId: "hivebreak",
    chatId: CHAT_NECRO,
    worktreePath: "C:/Users/Michael/projects/zombie-worktrees/feat-necromancer-elite",
    subAppId: "metrics-server",
    kind: "docker",
    pid: 24188,
    port: 8180,
    ports: [8180, 5532],
    url: "http://localhost:8180",
    usedDocker: true,
    status: "running",
    startedAt: ago(6),
  },
  {
    id: "run_game",
    projectId: "hivebreak",
    chatId: CHAT_NECRO,
    worktreePath: "C:/Users/Michael/projects/zombie-worktrees/feat-necromancer-elite",
    subAppId: "game",
    kind: "process",
    pid: 30022,
    port: 5273,
    ports: [5273],
    url: "http://localhost:5273",
    status: "running",
    startedAt: ago(6),
  },
];

export const MOCK_RUNNER_LOGS: Record<string, { stream: "stdout" | "stderr"; line: string; ts: number }[]> = {
  run_metrics: [
    { stream: "stdout", line: "metrics-server  | Postgres ready on :5532", ts: ago(6) },
    { stream: "stdout", line: "metrics-server  | Fastify listening on http://0.0.0.0:8180", ts: ago(6) },
    { stream: "stdout", line: "metrics-server  | GET /api/matches 200 (14ms)", ts: ago(2) },
    { stream: "stdout", line: "metrics-server  | ingest: 1 match summary from host=necro", ts: ago(1) },
    { stream: "stderr", line: "metrics-server  | warn: game_mode NULL for match 8f21c", ts: ago(0.6) },
  ],
  run_game: [
    { stream: "stdout", line: "vite v6.4  ready in 512 ms", ts: ago(6) },
    { stream: "stdout", line: "  ➜  Local:   http://localhost:5273/", ts: ago(6) },
    { stream: "stdout", line: "hmr update /src/renderer/neonEntityRenderer.ts", ts: ago(0.5) },
  ],
};

/* ---------------------------------------------------------------- worktrees */

export const MOCK_WORKTREES: WorktreeInfo[] = [
  {
    path: "C:/Users/Michael/projects/zombie-worktrees/feat-necromancer-elite",
    branch: "feat/necromancer-elite",
    head: "a1c9f42",
    base: "main",
    isDirty: true,
    ahead: 3,
    behind: 0,
    projectId: "hivebreak",
    chatId: CHAT_NECRO,
    createdAt: ago(46),
  },
];

/** Diff-vs-main stat line for the worktree panel (mock of GET /worktrees/diff). */
export const MOCK_WORKTREE_DIFF: Record<
  string,
  { additions: number; deletions: number; files: { path: string; add: number; del: number }[] }
> = {
  "C:/Users/Michael/projects/zombie-worktrees/feat-necromancer-elite": {
    additions: 12,
    deletions: 3,
    files: [
      { path: "packages/config/src/enemies/necromancer.ts", add: 9, del: 0 },
      { path: "packages/config/src/enemies/hive.ts", add: 1, del: 2 },
      { path: "packages/config/src/enemies/index.ts", add: 2, del: 1 },
    ],
  },
};

/* ------------------------------------------------------------- PRs + actions */

export const MOCK_PRS: PRInfo[] = [
  {
    number: 71,
    url: "https://github.com/dipduo/zombie/pull/71",
    title: "feat/necromancer-elite: replace wave-10 hive boss",
    state: "open",
    branch: "feat/necromancer-elite",
    baseBranch: "main",
    isDraft: false,
    repo: "dipduo/zombie",
    author: "michael",
    labels: [],
    additions: 12,
    deletions: 3,
    mergeable: true,
    mergeStateStatus: "BLOCKED",
    checks: [
      { name: "Build · Typecheck · Lint · Test", status: "in_progress", conclusion: null },
      { name: "Movement lag-regression guard", status: "completed", conclusion: "success" },
      { name: "Copilot review", status: "completed", conclusion: "action_required" },
    ],
    reviewThreads: [
      { id: "th1", isResolved: false, isOutdated: false, path: "necromancer.ts", line: 14, author: "copilot", body: "Consider clamping `count` to the minion cap here." },
      { id: "th2", isResolved: true, isOutdated: true, path: "hive.ts", line: 42, author: "copilot" },
    ],
    createdAt: new Date(ago(44)).toISOString(),
    updatedAt: new Date(ago(1)).toISOString(),
  },
  {
    number: 66,
    url: "https://github.com/dipduo/zombie/pull/66",
    title: "feat/discord rich presence",
    state: "merged",
    branch: "feat/discord-rich-presence",
    baseBranch: "main",
    isDraft: false,
    repo: "dipduo/zombie",
    author: "michael",
    additions: 214,
    deletions: 39,
    checks: [{ name: "Build · Typecheck · Lint · Test", status: "completed", conclusion: "success" }],
    createdAt: new Date(ago(60 * 26)).toISOString(),
    updatedAt: new Date(ago(60 * 22)).toISOString(),
  },
  {
    number: 64,
    url: "https://github.com/dipduo/zombie/pull/64",
    title: "fix(client): bullet tracers stop at pierce limit",
    state: "merged",
    branch: "fix/bullet-pierce-tracer",
    baseBranch: "main",
    isDraft: false,
    repo: "dipduo/zombie",
    author: "michael",
    additions: 47,
    deletions: 12,
    checks: [{ name: "Build · Typecheck · Lint · Test", status: "completed", conclusion: "success" }],
    createdAt: new Date(ago(60 * 40)).toISOString(),
    updatedAt: new Date(ago(60 * 36)).toISOString(),
  },
];

/**
 * The PR registry rows the sidebar reads, which are NOT {@link MOCK_PRS}: that
 * list is the panel's `PRInfo`, and a reviewer chat joins its parent through
 * `reviewOf` -> `PrRecord.chatId` in this one. Seeding only the panel's copy
 * leaves every reviewer stranded at the top level — which is precisely the
 * clutter the nesting exists to clear, so the shell would show the feature
 * doing nothing.
 */
export const MOCK_PR_RECORDS: PrRecord[] = [
  {
    key: "dipduo/zombie#82",
    repo: "dipduo/zombie",
    number: 82,
    url: "https://github.com/dipduo/zombie/pull/82",
    title: "feat(save): cloud slot migration",
    branch: "feat/cloud-slot-migration",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    labels: [],
    hold: false,
    mergeable: true,
    reviewDecision: null,
    reviewers: [],
    threads: [],
    checks: [],
    chatId: CHAT_SPAWN_SAVE,
    firstSeenAt: ago(30),
    lastPolledAt: ago(0.2),
    lastChangedAt: ago(0.2),
    nextPollAt: 0,
    quietPolls: 0,
    watchedUntil: 0,
    // Only the LATEST round can be credited with the findings — an earlier
    // reviewer falls back to its own status, which is what the second row shows.
    reviewAgent: {
      chatId: CHAT_REVIEW_82_R2,
      rounds: 2,
      maxRounds: 2,
      postedAt: ago(0.1),
      findings: 3,
      postedEvent: "REQUEST_CHANGES",
    },
  },
];

export const MOCK_WORKFLOW_RUNS: WorkflowRun[] = [
  {
    id: 90811,
    name: "CI",
    workflowName: "ci.yml",
    status: "in_progress",
    conclusion: null,
    event: "pull_request",
    headBranch: "feat/necromancer-elite",
    url: "#",
    createdAt: new Date(ago(1)).toISOString(),
  },
  {
    id: 90744,
    name: "auto-merge",
    workflowName: "auto-merge.yml",
    status: "completed",
    conclusion: "success",
    event: "schedule",
    headBranch: "main",
    url: "#",
    createdAt: new Date(ago(70)).toISOString(),
  },
];
