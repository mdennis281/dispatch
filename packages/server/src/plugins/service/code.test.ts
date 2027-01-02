/**
 * In a `node` of its own: vitest loads what a test imports itself, and neither
 * Node's module cache nor its hooks have any part in that.
 */
import { afterEach, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { removeTemp } from "../../temp.testkit.js";

const dirs: string[] = [];
afterEach(() => Promise.all(dirs.splice(0).map((d) => removeTemp(d))));

const CODE = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "code.ts")).href;

/** Writes each version in turn, imports it, and prints what it exports. */
const DRIVER = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const { PluginCode } = await import(process.argv[2]);
const { dir, builtin, versions } = JSON.parse(process.argv[3]);
const code = new PluginCode();
for (const { entry, files } of versions) {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const m = await code.import(pathToFileURL(join(dir, entry)).href, { dir, builtin });
  console.log(JSON.stringify(await m.default()));
}
`;

/** A plugin in a workspace: with packages above it, and code it shares with its neighbours. */
async function run(opts: { builtin?: boolean; second?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "dispatch-code-"));
  dirs.push(root);
  const dir = join(root, "plugins", "one");
  await mkdir(join(dir, "server"), { recursive: true });
  await mkdir(join(root, "shared"));
  await mkdir(join(root, "node_modules", "dep"), { recursive: true });
  await writeFile(join(root, "driver.mjs"), DRIVER);
  const version = (v: number, entry = "server/index.js") => ({
    entry,
    files: {
      "../../package.json": '{"type":"module"}',
      "../../node_modules/dep/package.json": '{"type":"module","exports":"./index.js"}',
      "../../node_modules/dep/index.js": `export const dep = ${v};`,
      "../../shared/x.js": `export const shared = ${v};`,
      "server/part.js": `export const part = ${v};`,
      "server/later.js": `export const later = ${v};`,
      "server/old.cjs": `module.exports = { cjs: ${v} };`,
      [entry]: `import { part } from "./part.js";
import { shared } from "../../../shared/x.js";
import { dep } from "dep";
import old from "./old.cjs";
import { fileURLToPath } from "node:url";
let runs = 0;
export default async () => ({ entry: ${v}, part, shared, dep, ...old, ...(await import("./later.js")), runs: ++runs,
  file: fileURLToPath(import.meta.url).replaceAll("\\\\", "/").split("/plugins/")[1] });`,
    },
  });
  const versions = [version(1), version(2, opts.second), version(3, opts.second)];
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--no-warnings", join(root, "driver.mjs"), CODE, JSON.stringify({ dir, builtin: !!opts.builtin, versions }),
  ]);
  return stdout.trim().split("\n").map((l) => JSON.parse(l) as unknown);
}

const all = (v: number, file = "one/server/index.js") =>
  ({ entry: v, part: v, shared: v, cjs: v, later: v, dep: 1, runs: 1, file });

it("runs every file of each version, where it is, and keeps its packages", async () => {
  expect(await run()).toEqual([all(1), all(2), all(3)]);
});

it("does so when the new version starts at another file", async () => {
  expect(await run({ second: "server/main.js" })).toEqual([all(1), all(2, "one/server/main.js"), all(3, "one/server/main.js")]);
});

it("imports a built-in once", async () => {
  expect(await run({ builtin: true })).toEqual([1, 2, 3].map((runs) => ({ ...all(1), runs })));
});
