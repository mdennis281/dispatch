/**
 * Test-only: the data folders `store-recording.test.ts` runs the store against,
 * and a dump of one.
 *
 * Written with plain file writes and SQL, never through `Store`: a world made by
 * the code under test would change along with it and hide the difference.
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GLOBAL_PROJECT_ID, PrRecordSchema, type Chat, type ChatMessage } from "@dispatch/shared";
import { removeTemp } from "../temp.testkit.js";
import { StateDb } from "./db.js";

/** Every fixture's clock starts here; the test's own runs from a minute later. */
export const T0 = 1_800_000_000_000;

/**
 * `healthy` has one of everything, in two roots. `empty` is a new install in one
 * root. The last two are `healthy` plus a record called `bad` in every folder and
 * table, and damaged settings: once as text that is not JSON, once as JSON of the
 * wrong shape. The store treats the two differently in places.
 */
export const WORLDS = ["healthy", "empty", "not JSON", "wrong shape"] as const;
export type WorldName = (typeof WORLDS)[number];

type Row = Record<string, string | number | null>;

const json = (value: unknown): string => JSON.stringify(value);

export const chat = (id: string, projectId = "p1", more: Partial<Chat> = {}): Chat => ({
  id, projectId, title: `Chat ${id}`, worktrees: [], prs: [], createdAt: T0, ...more,
});
export const row = (id: string, chatId = "c1", more: Record<string, unknown> = {}): ChatMessage =>
  ({ id, chatId, ts: T0, turn: 0, kind: "user", text: `text of ${id}`, ...more }) as ChatMessage;
export const project = (id: string) => ({
  id, name: `Project ${id}`, repoPath: `/repos/${id}`, worktreeRoot: ".worktrees", subApps: [], createdAt: T0,
});
export const agent = (id: string) => ({
  id, name: `Agent ${id}`, instructions: "Be useful.", permissionMode: "default" as const, scope: "global" as const, effort: undefined,
});
export const mode = (id: string) => ({
  id, name: `Mode ${id}`, permissionMode: "plan" as const, scope: "global" as const,
});
export const runner = (id: string, more = {}) => ({
  id, projectId: "p1", worktreePath: "/wt/a", subAppId: "web", kind: "process" as const, status: "running" as const, ...more,
});
export const subscription = (id: string, more = {}) => ({
  id, name: `Hook ${id}`, url: "https://example.test/hook", secret: "s", filters: {}, active: true, createdBy: "user",
  createdAt: T0, consecutiveFailures: 0, ...more,
});
export const delivery = (id: string, more = {}) => ({
  id, subscriptionId: "w1", eventType: "chat-update", status: "pending" as const, attempts: 0,
  createdAt: T0, updatedAt: T0, body: "{}", ...more,
});
export const lease = (server: string, port: number) => ({
  projectId: "p1", server, checkout: "/repos/p1", ports: [port], leasedAt: T0,
});
export const worktree = (path: string, more = {}) => ({
  path, projectId: "p1", branch: "feat/a", chatId: "c1", origin: "tool" as const, createdAt: T0, lastSeenAt: T0, ...more,
});
export const terminal = (id: string, more = {}) => ({
  id, logId: `log-${id}`, chatId: "c1", name: "build", cwd: "/wt/a", origin: "agent" as const,
  createdAt: T0, updatedAt: T0, lastActivityAt: T0, lines: 0, bytes: 0, ...more,
});
export const pr = (number: number, more = {}) => {
  const { key: _key, ...rest } = PrRecordSchema.parse({
    key: `o/r#${number}`, repo: "o/r", number, title: `PR ${number}`, url: `https://example.test/${number}`,
    firstSeenAt: T0, lastChangedAt: T0, ...more,
  });
  return rest;
};
export const claim = (number: number, more = {}) => ({
  key: `github:o/r#${number}`, projectId: "p1", source: { provider: "github" as const, repo: "o/r" }, number,
  title: `Issue ${number}`, url: `https://example.test/i/${number}`, state: "claimed" as const, mode: "triage" as const,
  claimedAt: T0, updatedAt: T0, ...more,
});
export const watch = (projectId: string, more = {}) => ({ projectId, baselineAt: T0, ...more });
export const schedule = (projectId: string, scheduleId: string, more = {}) => ({
  projectId, scheduleId, firstSeenAt: T0, ...more,
});
export const wake = (id: string, chatId: string, more = {}) => ({
  id, chatId, fromChatId: "c1", message: "Look again", at: T0 + 900, createdAt: T0, ...more,
});
export const audit = (requestId: string, more = {}) => ({
  requestId, pluginId: "remote", chatId: "c1", title: "Restart it", decision: "approved" as const,
  requestedAt: T0, decidedAt: T0 + 5, ...more,
});
export const checkpoint = (chatId: string, messageId: string, more = {}) => ({
  messageId, chatId, ref: `refs/cp/${messageId}`, worktreePath: "/wt/a", createdAt: T0, ...more,
});

const SETTINGS = {
  theme: "light", harness: { defaultHarness: "claude" }, autoAllowTools: ["Read"], maxActiveSessions: 3,
};
const TRANSCRIPT = [
  row("m1"),
  row("m2", "c1", { kind: "notice", level: "info", text: "about m1 and m4" }),
  row("m3", "c1", { text: "naïve — 東京" }),
  row("m4"),
  row("m5", "c1", { text: 'quotes "id":"m1"' }),
];

/** Files by path under the world, for `healthy`. */
const FILES: Record<string, string> = {
  "config/config.json": json(SETTINGS),
  "config/reviewer.json": json({ login: "review-bot", token: "t", addedAt: T0 }),
  "config/projects/p1.json": json(project("p1")),
  "config/projects/p2.json": json({ ...project("p2"), subApps: undefined }),
  "config/projects/not an id.json": json(project("p3")),
  "config/projects/notes.txt": "not a project",
  "config/projects/p1/memory/a.md": "a memory",
  "config/agents/a1.json": json(agent("a1")),
  "config/agents/a2.json": json({ ...agent("a2"), scope: undefined }),
  "config/modes/o1.json": json(mode("o1")),
  "config/modes/o2.json": json(mode("o2")),
  "data/chats/c1/chat.json": json(chat("c1", "p1", { updatedAt: T0, modeId: "o1", ext: { a: 1, b: { c: 2 } } })),
  "data/chats/c1/messages.jsonl": `${TRANSCRIPT.map(json).join("\n")}\n`,
  "data/chats/c1/assets/pic.png": "0123456789",
  "data/chats/c1/assets/clip.mp4": "abcdefghij",
  "data/chats/c1/assets/sub/inner.txt": "a folder inside assets",
  "data/chats/c1/assets-expired.json": json({ "old.png": T0 - 5 }),
  "data/chats/c2/chat.json": json(chat("c2", "p2", { harness: "claude", updatedAt: T0 + 1 })),
  // Its first row has its keys the other way round, so finding a row by id has to parse it.
  "data/chats/c2/messages.jsonl": `\n${json(Object.fromEntries(Object.entries(row("n1", "c2")).reverse()))}\n${json(row("n2", "c2"))}\n{"id":"n3","chat`,
  "data/chats/c3/chat.json": json(chat("c3", GLOBAL_PROJECT_ID)),
  "data/chats/no-record/other.txt": "a chat folder with no chat.json",
  "data/chats/not.an.id/chat.json": json(chat("c4")),
  "data/global/.reserved": "the global chat owns the reserved id",
  "upload.bin": "uploaded bytes",
};

const body = (key: string, value: Row[string], record: unknown): Row => ({ [key]: value, body: json(record) });

/** Rows by table, for `healthy`. */
const ROWS: Record<string, Row[]> = {
  runner: [body("id", "r1", runner("r1")), body("id", "r2", runner("r2", { status: "exited", exitCode: null }))],
  runner_line: ["one", "two", "three"].map((line, i) => ({ runner_id: "r1", ts: T0 + i, stream: "stdout", line })),
  mcp_port_lease: [{ body: json(lease("weather", 5001)) }, { body: json(lease("maps", 5002)) }],
  worktree: [
    { ...body("path", "/wt/a", worktree("/wt/a")), project_id: "p1" },
    { ...body("path", "/wt/b", worktree("/wt/b", { projectId: "p2", origin: "external", chatId: undefined })), project_id: "p2" },
    { ...body("path", "/wt/gone", worktree("/wt/gone")), project_id: "p1" },
  ],
  terminal: [
    { ...body("id", "t1", terminal("t1")), log_id: "log-t1" },
    { ...body("id", "t2", terminal("t2", { lastExitCode: null })), log_id: "log-t2" },
  ],
  terminal_line: [
    { log_id: "log-t1", ts: T0, stream: "command", chunk: "pnpm build" },
    { log_id: "log-t1", ts: T0 + 1, stream: "stdout", chunk: "Building ÀÉ" },
    { log_id: "log-t1", ts: T0 + 2, stream: "stderr", chunk: "warn: build 😀" },
    { log_id: "log-t1", ts: T0 + 3, stream: "stdout", chunk: "built" },
    { log_id: "log-t2", ts: T0, stream: "stdout", chunk: "other log" },
  ],
  pr: [body("key", "o/r#1", { key: "o/r#1", ...pr(1, { chatId: "c1" }) }), body("key", "o/r#2", { key: "o/r#2", ...pr(2) })],
  issue: [
    { ...body("key", "github:o/r#1", claim(1)), project_id: "p1" },
    { ...body("key", "github:o/r#2", claim(2, { projectId: "p2" })), project_id: "p2" },
  ],
  issue_watch: [body("project_id", "p1", watch("p1", { lastPolledAt: T0 }))],
  schedule_state: [
    { ...body("schedule_id", "nightly", schedule("p1", "nightly")), project_id: "p1" },
    { ...body("schedule_id", "weekly", schedule("p1", "weekly", { lastRunAt: T0 })), project_id: "p1" },
    { ...body("schedule_id", "nightly", schedule("p2", "nightly")), project_id: "p2" },
  ],
  chat_wake: [
    { ...body("id", "k1", wake("k1", "c1")), chat_id: "c1", due_at: T0 + 900 },
    { ...body("id", "k2", wake("k2", "c2", { at: T0 + 100 })), chat_id: "c2", due_at: T0 + 100 },
  ],
  webhook_subscription: [body("id", "w1", subscription("w1")), body("id", "w2", subscription("w2", { active: false }))],
  webhook_delivery: [
    { id: "d1", status: "delivered", last_status: 200, chat_id: "c1", project_id: "p1", next_at: null },
    { id: "d2", status: "pending", last_status: 500, chat_id: null, project_id: null, next_at: T0 + 900 },
    { id: "d3", status: "dead", last_status: null, chat_id: null, project_id: null, next_at: null },
    { id: "d4", status: "pending", last_status: null, chat_id: null, project_id: null, next_at: T0 + 100 },
  ].map((d, i) => ({
    ...d, subscription_id: "w1", event_type: "chat-update", attempts: i, last_error: i === 2 ? "refused" : null,
    created_at: T0 + i, updated_at: T0 + i, body: "{}",
  })),
  approval_audit: [
    { request_id: "q1", plugin: "remote", chat_id: "c1", project_id: "p1", title: "Restart it", command: "sudo reboot",
      cwd: "/", machine: "mac", decision: "approved", by: "michael", requested_at: T0, decided_at: T0 + 5 },
    { request_id: "q2", plugin: "other", chat_id: "c2", project_id: null, title: "Read it", command: null,
      cwd: null, machine: null, decision: "timeout", by: null, requested_at: T0 + 1, decided_at: T0 + 6 },
  ],
  checkpoint: [
    checkpoint("c1", "m1"), checkpoint("c1", "m2", { worktreePath: "/wt/b" }), checkpoint("c1", "m3"),
    checkpoint("c1", "m4", { worktreePath: undefined }), checkpoint("c2", "n1"),
  ].map((c) => ({ chat_id: c.chatId, message_id: c.messageId, body: json(c) })),
};

/** `bad` in every folder and table. Tables of plain columns get a value their schema refuses. */
function damage(text: string): { files: Record<string, string>; rows: typeof ROWS } {
  const lines = TRANSCRIPT.map(json);
  return {
    files: {
      "config/config.json": text,
      "config/reviewer.json": text,
      "config/projects/bad.json": text,
      "config/agents/bad.json": text,
      "config/modes/bad.json": text,
      "data/chats/bad/chat.json": text,
      "data/chats/c1/assets-expired.json": text,
      "data/chats/c1/messages.jsonl": `${[lines[0], text, ...lines.slice(1)].join("\n")}\n`,
    },
    rows: {
      runner: [{ id: "bad", body: text }],
      runner_line: [{ runner_id: "bad", ts: T0, stream: "weird", line: "x" }],
      mcp_port_lease: [{ body: text }],
      worktree: [{ path: "bad", project_id: "p1", body: text }],
      terminal: [{ id: "bad", log_id: "bad", body: text }],
      terminal_line: [{ log_id: "bad", ts: T0, stream: "weird", chunk: "x" }],
      pr: [{ key: "bad", body: text }],
      issue: [{ key: "bad", project_id: "p1", body: text }],
      issue_watch: [{ project_id: "bad", body: text }],
      schedule_state: [{ project_id: "p1", schedule_id: "bad", body: text }],
      chat_wake: [{ id: "bad", chat_id: "c1", due_at: T0, body: text }],
      webhook_subscription: [{ id: "bad", body: text }],
      webhook_delivery: [{ ...ROWS.webhook_delivery![0]!, id: "bad", subscription_id: "bad", status: "weird" }],
      checkpoint: [{ chat_id: "c1", message_id: "bad", body: text }],
    },
  };
}

const NOT_JSON = "{oops";
/** Valid JSON that no schema here takes: every one of them wants an object. */
const WRONG_SHAPE = json(["not", "a", "record"]);

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
    utimesSync(full, T0 / 1000 + 10, T0 / 1000 + 10);
  }
}

const isDatabase = (path: string): boolean => /(^|\/)state\.db(-wal|-shm)?$/.test(path);

/**
 * One data folder, put back after every recording instead of made anew: a run
 * mostly reads, and copying the folder was half of what a run cost on Windows.
 * The store's two roots are `<root>/data` and `<root>/config`, or for `empty`
 * the folder itself.
 */
export class World {
  private readonly original = new Map<string, { bytes: Buffer; stamp: string } | "folder">();
  /** What {@link dump} says before anything has happened. */
  readonly untouched: Map<string, string>;
  /** What the last {@link dump} found; only the closing database has changed since. */
  private seen = new Map<string, string>();
  private rows = { changes: 0, found: new Map<string, string>() };
  private readonly originalRows: World["rows"];

  constructor(readonly root: string, readonly name: WorldName) {
    mkdirSync(root, { recursive: true });
    if (name !== "empty") this.fill();
    for (const [path, stamp] of this.walk()) {
      this.original.set(path, stamp === "folder" ? "folder" : { bytes: readFileSync(join(root, path)), stamp });
    }
    this.untouched = this.dump(0);
    this.originalRows = this.rows;
  }

  private fill(): void {
    writeFiles(this.root, FILES);
    const broken = this.name === "healthy" ? undefined : damage(this.name === "not JSON" ? NOT_JSON : WRONG_SHAPE);
    if (broken) writeFiles(this.root, broken.files);

    const schema = new StateDb(join(this.root, "data"));
    schema.open();
    schema.close();
    const db = new DatabaseSync(join(this.root, "data", "state.db"));
    for (const source of [ROWS, broken?.rows ?? {}]) {
      for (const [table, rows] of Object.entries(source)) {
        for (const r of rows) {
          const columns = Object.keys(r);
          db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
            .run(...Object.values(r));
        }
      }
    }
    db.close();
  }

  /** Every path under the root, with `folder` or a file's size and time. */
  private walk(at = "", out = new Map<string, string>()): Map<string, string> {
    for (const e of readdirSync(join(this.root, at), { withFileTypes: true })) {
      const path = `${at}${e.name}`;
      if (e.isDirectory()) {
        out.set(path, "folder");
        this.walk(`${path}/`, out);
      } else {
        const { size, mtimeMs } = statSync(join(this.root, path));
        out.set(path, `${size} ${mtimeMs}`);
      }
    }
    return out;
  }

  /**
   * Everything in the folder: each folder, each file's text, each row. The rows
   * are read again only when `changes`, SQLite's count of rows this recording has
   * changed, is not what it was: that was a third of the full recording's time.
   */
  dump(changes: number): Map<string, string> {
    const out = new Map<string, string>();
    this.seen = this.walk();
    for (const [path, stamp] of this.seen) {
      const was = this.original.get(path);
      if (stamp === "folder") out.set(`folder ${path}`, "");
      else if (isDatabase(path)) continue;
      else if (was && was !== "folder" && was.stamp === stamp) out.set(`file ${path}`, was.bytes.toString("utf8"));
      else out.set(`file ${path}`, readFileSync(join(this.root, path), "utf8"));
    }
    if (!this.untouched || changes !== this.rows.changes) {
      this.rows = { changes, found: new Map() };
      for (const where of ["data/state.db", "state.db"]) {
        const file = join(this.root, where);
        if (existsSync(file)) dumpRows(file, this.rows.found);
      }
    }
    for (const [at, text] of this.rows.found) out.set(at, text);
    return out;
  }

  /** Undo what a recording did, going by the last dump. The store must be closed. */
  async restore(): Promise<void> {
    const now = this.seen;
    this.rows = this.originalRows;
    for (const folder of ["data/", ""]) {
      for (const suffix of ["", "-wal", "-shm"]) {
        const path = `${folder}state.db${suffix}`;
        const stat = statSync(join(this.root, path), { throwIfNoEntry: false });
        if (stat) now.set(path, `${stat.size} ${stat.mtimeMs}`);
        else now.delete(path);
      }
    }
    for (const [path, stamp] of now) {
      const was = this.original.get(path);
      if (!was || (was === "folder") !== (stamp === "folder")) await removeTemp(join(this.root, path));
    }
    for (const [path, was] of this.original) {
      const full = join(this.root, path);
      if (was === "folder") mkdirSync(full, { recursive: true });
      else if (now.get(path) !== was.stamp) {
        writeFileSync(full, was.bytes);
        const at = Number(was.stamp.split(" ")[1]) / 1000;
        utimesSync(full, at, at);
      }
    }
  }
}

function dumpRows(file: string, out: Map<string, string>): void {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
    for (const { name } of tables as Array<{ name: string }>) {
      // `optimize` on close fills these in when it sees fit; the store never writes them.
      if (name.startsWith("sqlite_")) continue;
      for (const [i, r] of db.prepare(`SELECT * FROM ${name}`).all().entries()) {
        out.set(`row ${name} ${"seq" in r ? r.seq : i}`, json(r));
      }
    }
  } finally {
    db.close();
  }
}
