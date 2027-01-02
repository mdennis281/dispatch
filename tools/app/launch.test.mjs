/**
 * The launcher's half of Restart: which ways of dying bring the server back.
 *
 * Runs the real `supervise()` against a stand-in server, because the bug this
 * guards was in the agreement between the two processes. A restart whose
 * teardown overran exited 1, the launcher read that as a stop, and the app
 * stayed down.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const python = ["python3", "python"].find(
  (cmd) => spawnSync(cmd, ["-c", "import sys; sys.exit(sys.version_info < (3, 9))"]).status === 0,
);

/** Boot 1 does `first`; any later boot answers, then exits 0 by itself. */
const SERVER = `
const fs = require("node:fs");
const boots = process.env.TEST_BOOTS;
fs.appendFileSync(boots, "x");
const first = fs.readFileSync(boots, "utf8").length === 1;
const restart = (pid = process.pid) => fs.writeFileSync(process.env.DISPATCH_RESTART_MARKER, String(pid));
require("node:net").createServer((s) => s.destroy()).listen(+process.env.DISPATCH_PORT, "127.0.0.1");
setTimeout(() => {
  if (!first) process.exit(0);
  FIRST
}, 2000);
`;

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

async function supervise(first) {
  const root = mkdtempSync(join(tmpdir(), "dispatch-launch-"));
  try {
    const dist = join(root, "app", "packages", "server", "dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "index.js"), SERVER.replace("FIRST", first));
    const boots = join(root, "boots");
    const driver = [
      "import sys, pathlib",
      "sys.path.insert(0, sys.argv[1])",
      "import launch",
      "launch.STOP_TIMEOUT_S = 3",
      "p = launch.Paths(pathlib.Path(sys.argv[2]))",
      "sys.exit(launch.supervise(p, p.app, int(sys.argv[3])))",
    ].join("\n");
    const child = spawn(python, ["-B", "-c", driver, HERE, root, String(await freePort())], {
      env: { ...process.env, TEST_BOOTS: boots, TEST_STOP: join(root, "shutdown.request") },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    const code = await new Promise((resolve) => child.on("close", resolve));
    return {
      code,
      stderr,
      boots: readFileSync(boots, "utf8").length,
      leftovers: ["runtime.json", "restart.marker"].filter((f) => existsSync(join(root, f))),
    };
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

const CASES = [
  ["a clean restart comes back", "restart(); process.exit(75);", 2, 0],
  ["a restart that dies with any other code comes back", "restart(); process.exit(1);", 2, 0],
  ["a restart whose event loop hangs is killed and comes back", "restart(); for (;;);", 2, 0],
  ["a crash nobody asked for stays down", "process.exit(1);", 1, 1],
  // Outlives the 3s limit, then stops by itself: killed or relaunched, it
  // would not end on one boot and a 0.
  [
    "another server's restart marker neither kills nor relaunches this one",
    "restart(1); setTimeout(() => process.exit(0), 7000);",
    1,
    0,
  ],
  [
    "a stop sent during a restart wins",
    'restart(); fs.writeFileSync(process.env.TEST_STOP, "stop"); setTimeout(() => process.exit(75), 1500);',
    1,
    0,
  ],
];

// At once: each case is its own process tree, root and port, and mostly sleeps.
test("which exits bring the server back", { skip: !python && "no python", concurrency: true }, async (t) => {
  await Promise.all(
    CASES.map(([name, first, boots, code]) =>
      t.test(name, async () => {
        const got = await supervise(first);
        assert.deepEqual(
          { boots: got.boots, code: got.code, leftovers: got.leftovers },
          { boots, code, leftovers: [] },
          got.stderr,
        );
      }),
    ),
  );
});

test("a launcher started from inside a chat does not pass the chat's owner tags on", { skip: !python && "no python" }, () => {
  const driver = "import sys; sys.path.insert(0, sys.argv[1]); import launch, os; launch.drop_owner_tags(); print(sorted(k for k in os.environ if 'DISPATCH_OWNER' in k))";
  const got = spawnSync(python, ["-B", "-c", driver, HERE], {
    env: { ...process.env, DISPATCH_OWNER_CHAT: "c1", DISPATCH_OWNER_INSTANCE: "i1", DISPATCH_OWNER_ORIGIN: "terminal:web", NOT_DISPATCH_OWNER: "kept" },
    encoding: "utf8",
  });
  assert.equal(got.stdout.trim(), "['NOT_DISPATCH_OWNER']", got.stderr);
});
