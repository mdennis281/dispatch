import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  compare,
  countLines,
  formatBaseline,
  isSourceFile,
  nextBaseline,
  readBaseline,
  run,
} from "./file-size-ratchet.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/** A throwaway git repo with `files` ({path: lineCount}) and a baseline. */
function withRepo(files, baseline, fn) {
  const root = mkdtempSync(join(tmpdir(), "cm-ratchet-"));
  try {
    const init = spawnSync("git", ["init", "-q"], { cwd: root, encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr);
    for (const [path, n] of Object.entries(files)) writeLines(root, path, n);
    const baselinePath = join(root, "baseline.json");
    if (baseline) writeFileSync(baselinePath, formatBaseline(baseline));
    fn({ root, baselinePath });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function writeLines(root, path, n) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), "x\n".repeat(n));
}

/** `run` with its output captured instead of printed. */
function runCaptured(opts) {
  const out = [];
  const err = [];
  const code = run({ ...opts, out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("measures code and leaves tests, specs, e2e and fixtures out", () => {
  for (const p of [
    "packages/server/src/services/session-broker.ts",
    "packages/client/src/components/chat/Composer.tsx",
    "tools/install.mjs",
    "tools/app/launch.py",
    "packages/cli/bin/x.cjs",
  ]) {
    assert.ok(isSourceFile(p), p);
  }
  for (const p of [
    "packages/server/src/services/session-broker.test.ts",
    "packages/server/src/services/worktree-detector.crash.test.ts",
    "packages/client/e2e/shell-live.spec.ts",
    "packages/client/e2e/helpers.ts",
    "packages/server/src/services/mcp/fixtures/big.ts",
    "examples/plugins/event-forwarder/test/index.ts",
    "packages/client/src/lib/mock.ts",
    "packages/client/src/preview/mission/mock.ts",
    "packages/client/src/index.css",
    "packages/client/index.html",
    "docs/plugins.md",
    "pnpm-lock.yaml",
  ]) {
    assert.ok(!isSourceFile(p), p);
  }
});

test("counts lines the way an editor numbers them, CRLF or not", () => {
  assert.equal(countLines(Buffer.from("")), 0);
  assert.equal(countLines(Buffer.from("a")), 1);
  assert.equal(countLines(Buffer.from("a\n")), 1);
  assert.equal(countLines(Buffer.from("a\nb")), 2);
  // A Windows checkout with autocrlf must measure the same as Linux CI.
  assert.equal(countLines(Buffer.from("a\r\nb\r\n")), countLines(Buffer.from("a\nb\n")));
});

test("sorts every file into grown, added, shrunk or gone", () => {
  const baseline = {
    threshold: 10,
    files: { "grew.ts": 20, "same.ts": 20, "shrank.ts": 20, "under.ts": 20, "deleted.ts": 20 },
  };
  const sizes = new Map([
    ["grew.ts", 21],
    ["same.ts", 20],
    ["shrank.ts", 15],
    ["under.ts", 9],
    ["new.ts", 10], // exactly the threshold counts as over it
    ["small.ts", 9],
  ]);
  assert.deepEqual(compare(baseline, sizes), {
    grown: [{ path: "grew.ts", recorded: 20, current: 21 }],
    added: [{ path: "new.ts", current: 10 }],
    shrunk: [{ path: "shrank.ts", recorded: 20, current: 15 }],
    gone: [
      { path: "deleted.ts", recorded: 20, current: undefined },
      { path: "under.ts", recorded: 20, current: 9 },
    ],
  });
  assert.deepEqual(nextBaseline(baseline, sizes).files, {
    "grew.ts": 21,
    "new.ts": 10,
    "same.ts": 20,
    "shrank.ts": 15,
  });
});

test("passes when nothing grew, and points at --update when something shrank", () => {
  withRepo({ "a.ts": 12, "b.ts": 8 }, { threshold: 10, files: { "a.ts": 15 } }, (repo) => {
    const r = runCaptured(repo);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /a\.ts: 15 -> 12/);
    assert.match(r.out, /--update/);
  });
});

test("fails a baselined file that grew, naming both sizes and the way out", () => {
  withRepo({ "src/hub.ts": 14 }, { threshold: 10, files: { "src/hub.ts": 12 } }, (repo) => {
    const r = runCaptured(repo);
    assert.equal(r.code, 1);
    assert.match(r.err, /src\/hub\.ts/);
    assert.match(r.err, /recorded 12 lines, now 14 \(\+2\)/);
    assert.match(r.err, /create\*Tools\(ctx\)/);
    assert.match(r.err, /--update --allow-growth/);
    assert.match(r.err, /PR description/);
  });
});

test("fails a file that crossed the threshold without being in the baseline", () => {
  withRepo({ "src/new.ts": 10, "src/new.test.ts": 50 }, { threshold: 10, files: {} }, (repo) => {
    const r = runCaptured(repo);
    assert.equal(r.code, 1);
    assert.match(r.err, /crossed the 10-line threshold/);
    assert.match(r.err, /src\/new\.ts/);
    assert.doesNotMatch(r.err, /new\.test\.ts/);
  });
});

test("sees a file before it is committed", () => {
  // Nothing in these repos is ever committed: every file is untracked, which
  // is the state a local run sees mid-change.
  withRepo({ "wip.ts": 11 }, { threshold: 10, files: {} }, (repo) => {
    assert.equal(runCaptured(repo).code, 1);
  });
});

test("--update locks in shrinkage and drops files that fell under the threshold", () => {
  const baseline = { _comment: "keep me", threshold: 10, files: { "a.ts": 15, "b.ts": 12 } };
  withRepo({ "a.ts": 11, "b.ts": 9 }, baseline, (repo) => {
    const r = runCaptured({ ...repo, update: true });
    assert.equal(r.code, 0, r.err);
    const written = readBaseline(repo.baselinePath);
    assert.equal(written._comment, "keep me");
    assert.equal(written.threshold, 10);
    assert.deepEqual(written.files, { "a.ts": 11 });
    // And the result is a clean check, not merely a rewritten file.
    assert.equal(runCaptured(repo).code, 0);
  });
});

test("--update alone refuses to raise a size, and leaves the baseline untouched", () => {
  const baseline = { threshold: 10, files: { "a.ts": 12 } };
  withRepo({ "a.ts": 13 }, baseline, (repo) => {
    const before = readFileSync(repo.baselinePath, "utf8");
    const r = runCaptured({ ...repo, update: true });
    assert.equal(r.code, 1);
    assert.match(r.err, /NOT rewritten/);
    assert.equal(readFileSync(repo.baselinePath, "utf8"), before);
  });
});

test("--update --allow-growth raises sizes and adds new files", () => {
  withRepo({ "a.ts": 13, "c.ts": 10 }, { threshold: 10, files: { "a.ts": 12 } }, (repo) => {
    const r = runCaptured({ ...repo, update: true, allowGrowth: true });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(readBaseline(repo.baselinePath).files, { "a.ts": 13, "c.ts": 10 });
  });
});

test("a missing baseline is an error, not an empty pass", () => {
  withRepo({ "a.ts": 3 }, null, (repo) => {
    const r = runCaptured(repo);
    assert.equal(r.code, 2);
    assert.match(r.err, /--update --allow-growth/);
  });
});

test("the CLI rejects --allow-growth without --update and unknown flags", () => {
  const script = join(here, "file-size-ratchet.mjs");
  for (const args of [["--allow-growth"], ["--updte"]]) {
    const res = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.equal(res.status, 2, args.join(" "));
    assert.match(res.stderr, /usage:/);
  }
});

test("the checked-in baseline is sorted and lists only measured files", () => {
  const baseline = readBaseline(join(here, "file-size-baseline.json"));
  assert.equal(typeof baseline.threshold, "number");
  const paths = Object.keys(baseline.files);
  assert.deepEqual(paths, [...paths].sort(), "keep it sorted so concurrent PRs merge cleanly");
  for (const [path, n] of Object.entries(baseline.files)) {
    assert.ok(isSourceFile(path), `${path} is not a file the ratchet measures`);
    assert.ok(n >= baseline.threshold, `${path} is under the threshold; run --update`);
  }
});
