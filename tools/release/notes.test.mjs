import assert from "node:assert/strict";
import { test } from "node:test";

import { WRITTEN_MARKER, askDispatch, buildBody, buildPrompt, extractNotes, parseCommits, previousStable } from "./notes.mjs";

const release = (tagName, isPrerelease = false) => ({ tagName, isPrerelease, isDraft: false });
const TAG = "v2026.12.29.44385";
const PREVIOUS = "v2026.12.22.58491";
const commits = parseCommits(
  "a".repeat(40) + "\x1ffeat: ping @someone (#2)\x1fWhy it matters.\n\nCo-Authored-By: X <x@example.com>\n\0" + "b".repeat(40) + "\x1ffix: b (#1)\x1f\0",
  new Map([["a".repeat(40), TAG]]),
);

test("the previous stable skips prereleases, newer builds and the tag itself", () => {
  const releases = [release("v2026.12.30.00001"), release(TAG), release("v2026.12.28.64217", true), release("v2026.12.16.49151"), release(PREVIOUS), release("v0.1.0")];
  assert.equal(previousStable(releases, TAG), PREVIOUS);
  assert.equal(previousStable([release(TAG)], TAG), null);
});

test("the prompt carries each commit without its trailers", () => {
  const prompt = buildPrompt({ tag: TAG, previous: PREVIOUS, commits });
  assert.match(prompt, /aaaaaaaa feat: ping @someone \(#2\)\n {4}Why it matters\./);
  assert.doesNotMatch(prompt, /example\.com/);
});

test("the body lists commits and builds, and notifies nobody", () => {
  const body = buildBody({ tag: TAG, previous: PREVIOUS, commits, repo: "o/r", notes: "Thanks @someone" });
  assert.ok(body.startsWith(WRITTEN_MARKER));
  assert.ok(body.includes(`compare/${PREVIOUS}...${TAG}`));
  assert.ok(body.includes("- bbbbbbbb fix: b (#1)"));
  assert.ok(body.includes(`· \`${TAG}\``));
  assert.doesNotMatch(body, /@someone/);
  assert.ok(!buildBody({ tag: TAG, previous: PREVIOUS, commits, repo: "o/r", notes: null }).includes(WRITTEN_MARKER));
});

test("a very long range stays under GitHub's limit and says what it left out", () => {
  const many = Array.from({ length: 5000 }, () => ({ sha: "c".repeat(40), subject: "x".repeat(80) }));
  const body = buildBody({ tag: TAG, previous: PREVIOUS, commits: many, repo: "o/r", notes: "n" });
  assert.ok(body.length < 125_000);
  assert.match(body, /…and \d+ more/);
});

test("notes come from the main thread's newest block", () => {
  const row = (text, extra) => ({ kind: "assistant", text, ...extra });
  assert.equal(extractNotes([row("<release-notes>old</release-notes>"), row("<release-notes>\nnew\n</release-notes>"), row("<release-notes>sub</release-notes>", { parentToolUseId: "t" }), row("done")]), "new");
  assert.equal(extractNotes([row("no block")]), null);
});

/** Answers the create, then one entry of `pages` per poll (the last one repeats). */
function dispatch(pages) {
  const calls = [];
  let clock = 0;
  return {
    calls,
    options: {
      url: "https://dispatch.example/",
      token: "dsp_x",
      projectId: "p",
      tag: TAG,
      prompt: "write",
      timeoutMs: 100_000,
      now: () => clock,
      wait: async (ms) => void (clock += ms),
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        if (init.method === "POST") return Response.json({ chatId: "c1" }, { status: 201 });
        const page = pages.length > 1 ? pages.shift() : pages[0];
        if (page instanceof Error) throw page;
        return page instanceof Response ? page : Response.json(page);
      },
    },
  };
}
const page = (status, ...texts) => ({ chat: { status }, rows: texts.map((text) => ({ kind: "assistant", text })) });

test("waits through a slow start and a dropped connection", async () => {
  const d = dispatch([page("idle"), page("idle"), page("idle"), page("idle"), new Error("ECONNRESET"), page("running", "Reading"), page("idle", "<release-notes>Hi</release-notes>")]);
  assert.equal(await askDispatch(d.options), "Hi");
  assert.equal(d.calls[0].url, "https://dispatch.example/api/integration/chats");
  assert.equal(JSON.parse(d.calls[0].init.body).modeId, "dontAsk");
  assert.equal(JSON.parse(d.calls[0].init.body).title, `**GH Release**: notes for ${TAG}`);
  assert.equal(d.calls.filter((c) => c.init.method === "POST").length, 1);
});

test("tags named in a reply on the way are not the notes", async () => {
  const early = "I'll put them between <release-notes> and </release-notes>.";
  const d = dispatch([page("running", early), page("idle", early, "<release-notes>Real</release-notes>")]);
  assert.equal(await askDispatch(d.options), "Real");
});

test("gives up with a reason when no notes will come", async () => {
  await assert.rejects(askDispatch(dispatch([page("failed")]).options), /failed/);
  await assert.rejects(askDispatch(dispatch([page("idle", "Sorry")]).options), /without a <release-notes> block/);
  await assert.rejects(askDispatch(dispatch([page("running")]).options), /within 2 minutes/);
  await assert.rejects(askDispatch(dispatch([new Response("revoked", { status: 401 })]).options), /401/);
});
