#!/usr/bin/env node
/**
 * Fail the build when a big source file gets bigger.
 *
 * WHY. A handful of hub files absorb nearly all of this repo's growth. Between
 * 2026-08-01 and 2026-12-23 session-broker.ts went 2,294 -> 10,147 lines,
 * manager-mcp.ts 1,170 -> 9,640, container.ts 300 -> 2,461 and Composer.tsx
 * 825 -> 2,445, and half of the last 90 days' commits touched one of eight such
 * files. Several agents work this repo at once in parallel worktrees, so a hub
 * file is also where their changes collide. Nobody decided to grow them; each
 * change was the locally easiest place to put the next thing.
 *
 * WHY a ratchet and not ESLint's `max-lines`. A lint rule over the limit can
 * only be suppressed, and a suppressed file keeps growing for free, which is
 * exactly what happened. Here every file at or over the threshold has a
 * recorded size in file-size-baseline.json, and the build fails if it goes
 * above that number. Shrinking always passes, and `--update` locks the gain in,
 * so the recorded sizes only ever come down unless someone deliberately raises
 * one with `--allow-growth`. The baseline diff then shows that in review.
 *
 * WHY `git ls-files --others` as well as tracked files. The same lesson as
 * no-stale-tool-names.mjs: tracked-only cannot see a new file until it is
 * committed, so a local run would report the very change that crossed the line
 * as clean.
 *
 * Tests, e2e specs and fixtures are excluded because their size is not where
 * the merge pain comes from, and a long table of cases is legitimately long.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_THRESHOLD = 1000;

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, "..", "..");
const BASELINE_PATH = join(here, "file-size-baseline.json");
const SELF = "node tools/verify/file-size-ratchet.mjs";

// Code only. CSS and HTML are left out on purpose: the remedy this gate asks
// for ("extract a module") is a code remedy, and when unsure the gate stays out.
const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|py)$/;

const NOT_SOURCE = [
  /\.(?:test|spec)\.[cm]?[jt]sx?$/, // foo.test.ts, foo.crash.test.ts, x.spec.ts
  /(?:^|\/)(?:e2e|__tests__|__mocks__|__fixtures__|fixtures|tests?)\//,
  // The client's dev-mode mock data (lib/mock.ts, preview/mission/mock.ts):
  // fixtures that happen to live under src/.
  /(?:^|\/)mocks?\.[cm]?[jt]sx?$/,
  /(?:^|\/)node_modules\//,
];

/** Whether `path` (repo-relative, forward slashes) is a file this gate measures. */
export function isSourceFile(path) {
  return SOURCE_EXT.test(path) && !NOT_SOURCE.some((re) => re.test(path));
}

/** Lines in a file, as an editor numbers them: an unterminated last line counts. */
export function countLines(buf) {
  let n = 0;
  for (const byte of buf) if (byte === 10) n++;
  if (buf.length > 0 && buf[buf.length - 1] !== 10) n++;
  return n;
}

/** Tracked files plus untracked-but-not-ignored ones, repo-relative. */
export function listFiles(root) {
  const res = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (res.status !== 0) {
    throw new Error(`git ls-files failed (${res.status}): ${res.stderr || "(no output)"}`);
  }
  return [...new Set(res.stdout.split("\0").filter(Boolean))];
}

/** Current line count of every source file under `root`. */
export function measure(root, files = listFiles(root)) {
  const sizes = new Map();
  for (const path of files) {
    if (!isSourceFile(path)) continue;
    let buf;
    try {
      buf = readFileSync(join(root, path));
    } catch (err) {
      // Listed by --cached but deleted in the working tree: not a file any more.
      if (err.code === "ENOENT") continue;
      throw err;
    }
    sizes.set(path, countLines(buf));
  }
  return sizes;
}

/**
 * Compare current sizes against the baseline.
 *   grown  — baselined, and bigger than recorded        (fails)
 *   added  — not baselined, and at/over the threshold   (fails)
 *   shrunk — baselined, smaller, still at/over threshold (passes; --update)
 *   gone   — baselined, now under the threshold or deleted (passes; --update)
 */
export function compare(baseline, sizes) {
  const { threshold, files } = baseline;
  const grown = [];
  const added = [];
  const shrunk = [];
  const gone = [];
  for (const [path, recorded] of Object.entries(files)) {
    const current = sizes.get(path);
    if (current === undefined || current < threshold) gone.push({ path, recorded, current });
    else if (current > recorded) grown.push({ path, recorded, current });
    else if (current < recorded) shrunk.push({ path, recorded, current });
  }
  for (const [path, current] of sizes) {
    if (current >= threshold && !(path in files)) added.push({ path, current });
  }
  const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return {
    grown: grown.sort(byPath),
    added: added.sort(byPath),
    shrunk: shrunk.sort(byPath),
    gone: gone.sort(byPath),
  };
}

/** The baseline `--update` writes: every source file at/over the threshold, sorted. */
export function nextBaseline(baseline, sizes) {
  const files = {};
  for (const path of [...sizes.keys()].sort()) {
    const n = sizes.get(path);
    if (n >= baseline.threshold) files[path] = n;
  }
  return { ...baseline, files };
}

export function readBaseline(path) {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  return {
    ...raw,
    threshold: typeof raw.threshold === "number" ? raw.threshold : DEFAULT_THRESHOLD,
    files: raw.files ?? {},
  };
}

export function formatBaseline(baseline) {
  return JSON.stringify(baseline, null, 2) + "\n";
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The failure text. It is written for an agent that has never heard of this
 * gate and is mid-task, so it says what to do, not only what is wrong.
 */
export function failureMessage({ grown, added }, threshold) {
  const lines = [];
  if (grown.length) {
    const their = grown.length === 1 ? "its" : "their";
    lines.push(`${plural(grown.length, "file")} grew past ${their} recorded size:`, "");
    for (const { path, recorded, current } of grown) {
      lines.push(`  ${path}`, `    recorded ${recorded} lines, now ${current} (+${current - recorded})`);
    }
    lines.push("");
  }
  if (added.length) {
    lines.push(
      `${plural(added.length, "file")} crossed the ${threshold}-line threshold and ${added.length === 1 ? "is" : "are"} not in the baseline:`,
      "",
    );
    for (const { path, current } of added) lines.push(`  ${path}`, `    ${current} lines`);
    lines.push("");
  }
  lines.push(
    "Files this size are the ones several agents end up editing at once, so growing",
    "them is where merge conflicts and tangled changes come from. Put the new code in",
    "a NEW module beside the file and import it back. The seams already exist:",
    "",
    "  - MCP tools: a `create*Tools(ctx)` file next to manager-mcp.ts, spread into",
    "    its tool list (see artifact-tools.ts, attention-tools.ts).",
    "  - Composer.tsx: a hook like `useSlashCommands`, or a pure lib like",
    "    `lib/composerDrafts`.",
    "  - Anything else: a new file next to it, named for what you moved.",
    "",
    "Only the net size counts. Moving some existing code out to make room for yours",
    "passes too.",
    "",
    "If the growth is genuinely justified, raise the recorded size in the same PR:",
    `  ${SELF} --update --allow-growth`,
    "and say in the PR description why it could not be extracted. The change to",
    "tools/verify/file-size-baseline.json is what the reviewer will see.",
  );
  return lines.join("\n");
}

/**
 * Check (default) or `--update` the baseline. Returns the exit code; all output
 * goes through `out`/`err` so tests can read it.
 */
export function run({
  root = REPO_ROOT,
  baselinePath = BASELINE_PATH,
  update = false,
  allowGrowth = false,
  out = (s) => console.log(s),
  err = (s) => console.error(s),
} = {}) {
  let baseline;
  try {
    baseline = readBaseline(baselinePath);
  } catch (e) {
    if (e.code !== "ENOENT" || !update || !allowGrowth) {
      err(`cannot read the baseline at ${baselinePath}: ${e.message}`);
      if (e.code === "ENOENT") err(`Create one with: ${SELF} --update --allow-growth`);
      return 2;
    }
    baseline = { threshold: DEFAULT_THRESHOLD, files: {} };
  }

  const sizes = measure(root);
  const result = compare(baseline, sizes);
  const failing = result.grown.length + result.added.length;

  if (update) {
    if (failing && !allowGrowth) {
      err(failureMessage(result, baseline.threshold));
      err("");
      err("--update only lowers recorded sizes; the baseline was NOT rewritten.");
      return 1;
    }
    const next = nextBaseline(baseline, sizes);
    writeFileSync(baselinePath, formatBaseline(next));
    out(
      `baseline rewritten: ${plural(Object.keys(next.files).length, "file")} at or over ` +
        `${baseline.threshold} lines (${result.shrunk.length} lowered, ${result.gone.length} dropped, ` +
        `${result.grown.length} raised, ${result.added.length} added)`,
    );
    return 0;
  }

  if (failing) {
    err(failureMessage(result, baseline.threshold));
    return 1;
  }

  out(`ok: no source file grew past its recorded size (threshold ${baseline.threshold} lines)`);
  const gains = [...result.shrunk, ...result.gone];
  if (gains.length) {
    out("");
    out(`${plural(gains.length, "file")} shrank. Lock the gain in with: ${SELF} --update`);
    for (const { path, recorded, current } of gains) {
      out(`  ${path}: ${recorded} -> ${current ?? "deleted"}`);
    }
  }
  return 0;
}

// Compared as file URLs: `import.meta.url` is `file:///C:/...` on Windows.
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = new Set(process.argv.slice(2));
  const known = new Set(["--update", "--allow-growth"]);
  const unknown = [...args].filter((a) => !known.has(a));
  if (unknown.length || (args.has("--allow-growth") && !args.has("--update"))) {
    console.error(`usage: ${SELF} [--update [--allow-growth]]`);
    process.exit(2);
  }
  process.exit(run({ update: args.has("--update"), allowGrowth: args.has("--allow-growth") }));
}
