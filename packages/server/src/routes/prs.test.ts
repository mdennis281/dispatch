/** What `GET /api/prs` sends of a row: see shared/src/pr-roster.ts for why not all of it. */
import { afterAll, beforeAll, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { ChatSchema, PR_ROWS_MAX, PrRecordSchema } from "@dispatch/shared";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { removeTemp } from "../temp.testkit.js";

let dir: string;
let app: FastifyInstance;
let store: Store;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-prs-"));
  store = new Store(join(dir, "data"), join(dir, "config"));
  app = await buildApp({ store, bus: new EventBus(), config: {
    port: 0, host: "127.0.0.1", dataDir: join(dir, "data"), configDir: join(dir, "config"),
    maxActiveSessions: 1, idleSessionMinutes: 30,
  } });
});

afterAll(async () => {
  await app?.close();
  await removeTemp(dir);
});

it("sends the threads still open and none of the poll's bookkeeping, and keeps all of it", async () => {
  const { key, ...row } = PrRecordSchema.parse({
    key: "o/r#5", repo: "o/r", number: 5, url: "u", title: "T", projectId: "p1", chatId: "c1",
    firstSeenAt: 1, lastPolledAt: 2, lastChangedAt: 3, nextPollAt: 4, quietPolls: 5, watchedUntil: 6,
    createdAt: "a", updatedAt: "b", mergedAt: "c", closedAt: "d", commentCount: 7, mergeStateStatus: "CLEAN",
    threads: [
      { id: "open", isResolved: false, body: "why?" },
      { id: "resolved", isResolved: true, body: "long" },
      { id: "outdated", isResolved: false, isOutdated: true, body: "long" },
    ],
    checks: [{ name: "ci", status: "completed", conclusion: "success" }],
    reviewers: [{ login: "ann", state: "approved", submittedAt: "e" }],
    reviewAgent: { chatId: "r1", requestedBy: "c1", rounds: 1 },
  });
  const stored = await store.upsertPrRecord(key, row);

  const res = await app.inject({ method: "GET", url: "/api/prs" });

  expect(res.json()).toEqual([{
    key: "o/r#5", repo: "o/r", number: 5, url: "u", title: "T", projectId: "p1", chatId: "c1",
    branch: "", baseBranch: "", state: "open", isDraft: false, hold: false, labels: [], mergeable: null, reviewDecision: null,
    lastChangedAt: 3,
    threads: [{ id: "open", isResolved: false, body: "why?" }],
    checks: [{ name: "ci", status: "completed", conclusion: "success" }],
    reviewers: [{ login: "ann", kind: "user", state: "approved" }],
    reviewAgent: { chatId: "r1", rounds: 1 },
  }]);
  expect(await store.getPrRecord(key)).toEqual(stored);
});

it("leaves the checks of a settled PR to a request of their own", async () => {
  const checks = [{ name: "ci", status: "completed", conclusion: "failure" }];
  for (const [number, state, own] of [[6, "merged", checks], [7, "closed", checks], [8, "merged", []]] as const) {
    const { key, ...row } = PrRecordSchema.parse({ key: `o/r#${number}`, repo: "o/r", number, url: "u", state, checks: own, firstSeenAt: 1, lastChangedAt: 1 });
    await store.upsertPrRecord(key, row);
  }
  const get = async (url: string) => (await app.inject({ method: "GET", url })).json();

  const sent = new Map((await get("/api/prs")).map((row: { key: string; checks?: unknown }) => [row.key, row.checks]));
  // Absent says "ask", so a PR that has none must not read as absent.
  expect([sent.get("o/r#6"), sent.get("o/r#7"), sent.get("o/r#8")]).toEqual([undefined, undefined, []]);
  expect(await get("/api/prs/checks?key=o/r%236")).toEqual(checks);
  expect(await get("/api/prs/checks?key=o/r%238")).toEqual([]);
});

it("sends the PRs of the chats that are listed, and any other row by its key", async () => {
  const get = async (url: string) => (await app.inject({ method: "GET", url })).json();
  const numbers = async (url: string) => (await get(url)).map((row: { number: number }) => row.number).sort();
  await store.saveSettings({ ...(await store.getSettings()), retention: { maxChatsPerProject: 1 } });
  for (const [id, updatedAt, number] of [["older", 1, 21], ["newest", 2, 22]] as const) {
    await store.saveChat(ChatSchema.parse({ id, projectId: "p2", title: id, createdAt: updatedAt, updatedAt }));
    const { key, ...row } = PrRecordSchema.parse({ key: `o/r2#${number}`, repo: "o/r2", number, url: "u", state: "merged", chatId: id, checks: [{ name: "ci", status: "completed" }], firstSeenAt: 1, lastChangedAt: 1 });
    await store.upsertPrRecord(key, row);
  }
  const listed = async (query: string) => ({
    chats: (await get(`/api/chats${query}`)).map((chat: { id: string }) => chat.id),
    prs: (await numbers(`/api/prs/listed${query}`)).filter((n: number) => n > 20),
  });

  expect(await listed("")).toEqual({ chats: ["newest"], prs: [22] });
  expect((await listed("?projectId=p2&all=1")).prs).toEqual([21, 22]);
  // `all` is about one project's chats. The PRs of the others stay out.
  expect((await listed("?projectId=p3&all=1")).prs).toEqual([]);

  const rows = await get("/api/prs/rows?keys=o/r2%2321,o/r2%2399");
  expect(rows.map((row: object) => [(row as { key: string }).key, "checks" in row])).toEqual([["o/r2#21", false]]);
  const tooMany = await app.inject({ method: "GET", url: `/api/prs/rows?keys=${Array(PR_ROWS_MAX + 1).fill("o/r%231").join()}` });
  expect([tooMany.statusCode, tooMany.json().error]).toEqual([400, "keys must name at most 50 PRs"]);
});
