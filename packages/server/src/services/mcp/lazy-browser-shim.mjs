/**
 * LAZY STDIO SHIM — an MCP server that isn't running yet.
 *
 * WHY. The two bundled browser servers are attached to every session whose
 * project has something to point a browser at, which for a web repo is every
 * session. They then sit there: measured on a real install, fifteen resident
 * chats were holding fifteen `@playwright/mcp` processes and fifteen
 * `chrome-devtools-mcp` processes, ~100 MB each, and almost none of them had
 * been asked to do anything. The alternative — gating them behind a config flag
 * an agent has to notice and a human has to flip — is the "hard barrier" that
 * made agents ship UI they had never looked at in the first place.
 *
 * So neither is gated and neither is preferred: BOTH are advertised, the agent
 * picks whichever answers its question, and the process behind the one it picks
 * starts at that moment. The cost moves from "always, per session" to "once, on
 * first use" — a spin-up the first call waits through instead of a resident
 * process every session pays for.
 *
 * HOW. This process speaks MCP on stdio in place of the real server:
 *
 *   • `initialize` and `tools/list` are answered from a MANIFEST cached on disk,
 *     so the tools are listed and callable without anything being spawned.
 *   • The first request that needs the real server (a `tools/call`, or anything
 *     not in the manifest) spawns it, replays the handshake with the client's
 *     OWN initialize params, and forwards. From then on this is a pipe.
 *   • With no manifest — first ever run, or the command changed — it spawns
 *     immediately and proxies transparently, capturing the handshake on the way
 *     through so the NEXT session is lazy. Being wrong here costs a process,
 *     never a broken tool.
 *
 * Plain `.mjs`, not TypeScript, because it is spawned by path: `tsc` would emit
 * it to `dist` in a build and leave `tsx` looking for it in `src` during dev, so
 * the one file that has to exist at the same relative path in both modes is the
 * one file that must not be compiled. `scripts/copy-mjs-assets.mjs` copies it
 * into `dist` verbatim.
 *
 * NO DEPENDENCIES, deliberately: this runs as its own process before anything
 * else is loaded, and a require of the server's own tree would drag a container
 * into a shim whose whole point is to be cheaper than the thing it stands in for.
 */
import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";
import {
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/* ------------------------------------------------------------------ argv */

// `--owner-dir <per-chat path> --manifest <path> -- <command> <args...>`. The
// The owner dir is both the process cwd and the root used to turn Playwright's
// Markdown-only screenshot answer into a standard MCP resource_link. Keeping
// it in THIS process's argv also makes ownership recoverable for a real server
// with no output flag. The `--` matters: the real
// server's own args routinely include flags of ours' shape (`--isolated`), and
// splitting on the first bare `--` is the one rule that can't confuse them.
const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const flags = sep === -1 ? argv : argv.slice(0, sep);
const real = sep === -1 ? [] : argv.slice(sep + 1);
const flagValue = (name) => {
  const i = flags.indexOf(name);
  return i === -1 ? undefined : flags[i + 1];
};
const manifestPath = flagValue("--manifest");
const ownerDir = flagValue("--owner-dir");
/**
 * `--relay <socket>`: the real server runs on ANOTHER machine, hosted by a
 * terminal backend, and Dispatch relays it on this socket (services/mcp/
 * placement.ts). There is then no command after `--`, and the token that
 * proves which chat's server this is comes in the environment, not argv.
 */
const relayPath = flagValue("--relay");
const relayToken = process.env.DISPATCH_MCP_RELAY_TOKEN ?? "";
/**
 * `--preview <playwright|chrome-devtools>`: which bundled server this shim
 * fronts, passed only when its engine speaks CDP and the project has not
 * turned the live preview off. Names the server because the two take the
 * extra Chrome argument in different shapes. See "LIVE PREVIEW" below.
 */
const previewServer = flagValue("--preview");
const realCommand = real[0];
const realArgs = real.slice(1);

if (!realCommand && !relayPath) {
  process.stderr.write("lazy-browser-shim: no command after `--`\n");
  process.exit(2);
}

/* -------------------------------------------------------------- manifest */

/**
 * `{ initialize: <result>, tools: <result> }` — the two answers that let a
 * client believe it is talking to a live server.
 *
 * A read failure is indistinguishable from "no manifest yet" ON PURPOSE: both
 * mean "spawn and find out", which is correct and self-healing for a corrupt or
 * half-written file as much as for a missing one.
 */
function readManifest() {
  try {
    const raw = JSON.parse(readFileSync(manifestPath, "utf8"));
    return raw && raw.initialize && raw.tools ? raw : null;
  } catch {
    return null;
  }
}

function writeManifest(manifest) {
  try {
    mkdirSync(dirname(manifestPath), { recursive: true });
    writeFileSync(manifestPath, JSON.stringify(manifest));
  } catch {
    // Never fatal. A manifest that can't be written costs the NEXT session its
    // laziness; failing the session over it would cost this one its browser.
  }
}

const manifest = manifestPath ? readManifest() : null;

/* ---------------------------------------------------------------- framing */

/** Newline-delimited JSON, which is what MCP's stdio transport is. */
function createLineReader(stream, onLine) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl === -1) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) onLine(line);
    }
  });
}

const writeOut = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");

/* ------------------------------------------------------ result enrichment */

/** Tool-call ids whose replies may need browser-specific normalization. */
const toolCalls = new Map();

/** MIME type for the formats accepted by Playwright's screenshot tool. */
function screenshotMime(path, requestedType) {
  // Playwright lets `type` override the filename extension, so prefer the
  // validated call argument over a potentially misleading name.
  switch (requestedType?.toLowerCase()) {
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "png":
      return "image/png";
  }
  switch (extname(path).toLowerCase()) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    default:
      return "image/png";
  }
}

/**
 * Playwright MCP 0.0.79 returns a screenshot as a Markdown link only:
 *
 *   - [Screenshot of viewport](./page.png)
 *
 * That is useful to the model, but MCP clients cannot know the link is media.
 * Add the standard resource_link sibling the broker already knows how to copy
 * into chat assets. The original text stays byte-for-byte for the model.
 */
function enrichScreenshotResult(msg) {
  const call = toolCalls.get(msg.id);
  if (msg.id !== undefined) toolCalls.delete(msg.id);
  if (call?.name !== "browser_take_screenshot" || !msg.result) return msg;

  const content = Array.isArray(msg.result.content) ? msg.result.content : [];
  // A future Playwright release may finally return the bytes/standard link
  // itself. In that case the generic broker path already works, and appending
  // this compatibility reference would show the same screenshot twice.
  if (content.some((b) => b?.type === "image" || b?.type === "resource_link")) return msg;
  const text = content
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
  const match = text.match(/^\s*-\s*\[Screenshot[^\]]*\]\((.+)\)\s*$/m);
  if (!match) return msg;

  let named = match[1].trim();
  if (named.startsWith("<") && named.endsWith(">")) named = named.slice(1, -1);
  try {
    const path = call.outputPath ?? (named.startsWith("file://")
      ? fileURLToPath(named)
      : isAbsolute(named)
        ? named
        : resolve(ownerDir ?? process.cwd(), named));
    if (!existsSync(path) || !statSync(path).isFile()) return msg;
    const realPath = realpathSync(path);
    return {
      ...msg,
      result: {
        ...msg.result,
        content: [
          ...content,
          {
            type: "resource_link",
            uri: pathToFileURL(realPath).href,
            name: basename(realPath),
            title: "Playwright screenshot",
            mimeType: screenshotMime(realPath, call.arguments?.type),
          },
        ],
      },
    };
  } catch {
    // The browser's own result is still useful even when the file vanished
    // before it could be attached, so enrichment must never fail the call.
    return msg;
  }
}

/* ------------------------------------------------------------ real server */

let child = null;
/**
 * True from the moment a local spawn is decided until `child` exists.
 *
 * Spawning became asynchronous when the preview port arrived (picking a free
 * port is a socket bind), and every "is there a server yet?" check used to be
 * `if (child)`. Without this, a frame landing during that gap would take the
 * cold/warm branch again and call `spawnReal` a second time — or, worse, be
 * answered from the manifest after the client had already been promised the
 * real server. Treated exactly like `child` by the stdin reader: frames queue
 * on `pending` behind the handshake.
 */
let starting = false;
/** Client frames received while the real server is starting but not yet ready. */
let pending = [];
/** The client's own `initialize` params, replayed to the real server verbatim. */
let clientInitialize = null;
/**
 * The id the client used for `initialize`, when it is still owed an answer.
 *
 * Only ever set on a COLD start. Warm, the manifest already answered it and
 * anything sent under that id later would be a second reply to one request; cold,
 * the real server's handshake result IS the client's answer and this is what
 * says which id to send it back under.
 */
let unansweredInitId = null;
/** Set once the real server has answered our handshake. */
let ready = false;

/**
 * Our own JSON-RPC id for the handshake, in a namespace the client's ids can
 * never collide with: the client owns the integers, so a string id is ours by
 * construction and no mapping table is needed.
 */
const HANDSHAKE_ID = "dispatch-lazy-init";

/**
 * How long the real server gets to answer our replayed handshake.
 *
 * Belt and braces behind the pre-`initialize` guard above. Everything the shim
 * owes the client is queued behind `ready`, so a handshake that never lands is
 * an unbounded silent hang — the single worst failure this process can have,
 * and the one it actually shipped with. Generous, because a cold browser
 * server on a loaded machine is slow; finite, because "slow" and "never" have
 * to be distinguishable from outside.
 */
const HANDSHAKE_TIMEOUT_MS = 30_000;

/** Cleared the moment the real server answers; fires only if it never does. */
let handshakeTimer = null;

function spawnReal() {
  if (child || starting) return;
  if (relayPath) {
    connectRelay();
    return;
  }
  if (ownerDir) mkdirSync(ownerDir, { recursive: true });
  starting = true;
  // The preview can only ever cost the preview: any failure (no owner dir, a
  // bind error, a config file that can't be written, a hang) resolves to "no
  // extra args" and the server spawns exactly as it always has.
  void preparePreview().then(
    (preview) => spawnLocal(preview),
    () => spawnLocal(null),
  );
}

/** The second half of {@link spawnReal}, once the preview port is settled. */
function spawnLocal(preview) {
  starting = false;
  // stdin closed while the port was being picked: the client is gone, and
  // starting a browser server for nobody would orphan it.
  if (clientGone) process.exit(0);
  const args = preview ? [...realArgs, ...preview.args] : realArgs;
  // `windowsHide` because this runs under a server started detached with no
  // console: without it the browser server — and the Chrome it launches —
  // each pop a window. Every other spawn in this repo sets it.
  child = spawn(realCommand, args, {
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
    // Playwright resolves an explicit screenshot `filename` against cwd even
    // when --output-dir is set. Inheriting Dispatch's cwd leaked captures into
    // the repo as untracked files; the per-chat owner dir is the intended home.
    ...(ownerDir ? { cwd: ownerDir } : {}),
  });

  child.on("error", (err) => {
    // Answer everything outstanding rather than hanging: a client waiting on a
    // response it will never get looks like the browser is thinking, forever.
    for (const frame of pending) failFrame(frame, `browser server failed to start: ${err.message}`);
    pending = [];
    process.exit(1);
  });
  // The shim exists only to front this process; outliving it would leave the
  // session holding a server that answers nothing.
  child.on("exit", (code) => process.exit(code ?? 0));

  createLineReader(child.stdout, onUpstreamLine);

  if (preview && child.pid) writePreviewDescriptor({ port: preview.port, pid: child.pid });

  handshakeTimer = setTimeout(() => {
    if (ready) return;
    // Same contract as `child.on("error")`: answer everything outstanding and
    // go, so the client sees a dead server instead of a thinking one.
    for (const frame of pending) {
      failFrame(frame, "browser server did not answer its handshake");
    }
    pending = [];
    process.exit(1);
  }, HANDSHAKE_TIMEOUT_MS);
  handshakeTimer.unref?.();

  sendHandshake();
}

/** Replay the client's own `initialize` upstream, under our id. */
function sendHandshake() {
  child.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: HANDSHAKE_ID,
      method: "initialize",
      params: clientInitialize,
    }) + "\n",
  );
}

/** One line from upstream: the real server's stdout, or Dispatch's relay. */
function onUpstreamLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (relayPath) {
      // The relay's own control line, answering our attach. Refused means the
      // token is stale (Dispatch restarted and forgot this session's servers);
      // nothing this process can do fixes that, so say so and stay up.
      if (msg.dispatchRelay === "attached") return;
      if (msg.dispatchRelay === "refused") {
        dropRelay(
          `Dispatch refused the connection: ${msg.error ?? "no reason given"}. ` +
            "Restarting the chat's session reconnects it.",
        );
        return;
      }
      if (msg.method === undefined && msg.id !== undefined) relayInFlight.delete(msg.id);
      // Dispatch could not start the server over there (the machine is
      // offline, its plugin is off). Re-sending the queued call would just ask
      // it to try again; answer the call with the reason, and let the agent's
      // NEXT call be the retry.
      if (msg.id === HANDSHAKE_ID && !msg.result) {
        dropRelay(msg.error?.message ?? "Dispatch could not start the server.");
        return;
      }
    }
    // Our handshake's reply is ours to consume — the client already has an
    // `initialize` result (from the manifest, or from this same reply the first
    // time through) and a second one would be a response to a request it never
    // made.
    if (msg.id === HANDSHAKE_ID) {
      ready = true;
      if (handshakeTimer) clearTimeout(handshakeTimer);
      handshakeTimer = null;
      if (msg.result) captureInitialize(msg.result);
      // COLD: this reply is the client's too — it asked, and the manifest had
      // nothing to answer with. Re-addressed to the id it used, because the one
      // on the wire is ours and it never sent a request under it.
      if (unansweredInitId !== null) {
        writeOut({ jsonrpc: "2.0", id: unansweredInitId, ...(msg.result ? { result: msg.result } : { error: msg.error }) });
        unansweredInitId = null;
      }
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      for (const frame of pending) writeUp(frame);
      pending = [];
      return;
    }
    if (!manifest) captureTools(msg);
    writeOut(enrichScreenshotResult(msg));
}

/** Forward one client frame upstream, remembering a relayed request until it is answered. */
function writeUp(frame) {
  if (relayPath && frame.method !== undefined && frame.id !== undefined) relayInFlight.add(frame.id);
  child.stdin.write(JSON.stringify(frame) + "\n");
}

/* ------------------------------------------------------- relay upstream */

/**
 * Client request ids sent up the relay and not answered yet. Only the relay
 * needs this: a local child that dies takes the shim with it, but a relay
 * that drops must answer these itself and carry on.
 */
const relayInFlight = new Set();

/**
 * How long a relayed handshake may take. Longer than the local one: the first
 * call on a machine may start the server there from cold, and Dispatch bounds
 * that start itself. This is only the backstop for a relay that never answers.
 */
const RELAY_HANDSHAKE_TIMEOUT_MS = 300_000;

/**
 * Attach to Dispatch's relay and handshake through it.
 *
 * THIS PROCESS NEVER EXITS BECAUSE THE RELAY WENT AWAY. Measured (project
 * memory `stdio-mcp-exit-behaviour-by-provider`): Codex never restarts a stdio
 * server that exits, so one exit would cost the agent these tools for the rest
 * of its thread. Instead the calls in flight are answered with an error, and
 * the next call attaches again. Lazily, so a shim displaced by a newer one
 * (Claude Code respawned it) never fights it for the relay. Dispatch answers
 * the repeated `initialize` from its cache, so the server over there is never
 * initialized twice.
 */
function connectRelay() {
  // The browser is on another machine; say so, so the preview can report
  // "not available here" instead of "nothing started".
  writePreviewDescriptor({ remote: true });
  const socket = connect(relayPath);
  socket.setEncoding("utf8");
  child = { stdin: socket };
  createLineReader(socket, onUpstreamLine);
  socket.on("error", () => {}); // `close` follows, and is where this is handled
  socket.on("close", () => {
    if (child?.stdin === socket) dropRelay("Lost the connection to Dispatch. This call did not complete; retry it.");
  });
  handshakeTimer = setTimeout(() => {
    if (!ready && child?.stdin === socket) {
      dropRelay("Dispatch did not finish starting the server in time. Retry the call.");
    }
  }, RELAY_HANDSHAKE_TIMEOUT_MS);
  handshakeTimer.unref?.();
  socket.write(JSON.stringify({ dispatchRelay: "attach", token: relayToken }) + "\n");
  sendHandshake();
}

/** The relay is gone: answer everything owed, forget it, and wait for the next call. */
function dropRelay(message) {
  const socket = child?.stdin;
  child = null;
  ready = false;
  if (handshakeTimer) clearTimeout(handshakeTimer);
  handshakeTimer = null;
  for (const frame of pending) failFrame(frame, message);
  pending = [];
  for (const id of relayInFlight) failFrame({ id }, message);
  relayInFlight.clear();
  // A cold start still owes the client its `initialize` answer.
  if (unansweredInitId !== null) {
    failFrame({ id: unansweredInitId }, message);
    unansweredInitId = null;
  }
  socket?.destroy();
}

/* ----------------------------------------------------------- live preview */

/**
 * LIVE PREVIEW. Lets the human watch the agent's browser from a Dispatch pane
 * WITHOUT changing anything the agent sees: the real server still launches
 * its own Chrome over its own `--remote-debugging-pipe`, with every flag it
 * had. One extra loopback `--remote-debugging-port` coexists with that pipe
 * (verified against @playwright/mcp 0.0.79 and chrome-devtools-mcp 1.7.0),
 * and Dispatch's BrowserPreviewService attaches a second CDP client to it only
 * while someone is watching.
 *
 * Injected HERE, at spawn, rather than in `browser-mcp.ts`'s argv: the
 * manifest is keyed by a hash of that argv, and a per-spawn port in it would
 * miss the cache every time — every session a cold start.
 *
 * The port is published in `<owner dir>/preview-<server>.json` and removed on
 * exit. The file NAMES are a contract with `services/browser-preview.ts`,
 * which can't import from here (this file has no dependencies by design).
 */

/** Bounds the whole port pick; past this the server starts without a preview. */
const PREVIEW_PREPARE_TIMEOUT_MS = 2_000;

const previewDescriptorPath =
  previewServer && ownerDir ? join(ownerDir, `preview-${previewServer}.json`) : null;

/** Set when this process wrote the descriptor, so exit only removes its own. */
let wroteDescriptor = false;

/** Ask the OS for a free loopback port. Released before Chrome binds it. */
function pickFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port ? resolvePort(port) : reject(new Error("no port"))));
    });
  });
}

/**
 * Resolve to `{ port, args }` to append to the real server's argv, or null for
 * no preview. Never rejects in practice; the caller treats a rejection as null.
 *
 * The pick is racy by nature — the port is free when asked, and Chrome binds it
 * later (often much later: the browser launches on the agent's first browser
 * tool, and again after a `browser_close`). Measured: when the port is taken
 * by then, Chrome logs that it could not start the DevTools HTTP handler and
 * runs normally on its pipe, so the agent never notices; the preview reports
 * no browser, or — if what took the port is a CDP endpoint — shows that one.
 * Loopback either way.
 */
async function preparePreview() {
  if (!previewServer || !ownerDir || !previewDescriptorPath) return null;
  // A project that configured its own Chrome arguments for this server wins;
  // don't stack a second config file or port over theirs.
  if (realArgs.includes("--config") || realArgs.some((a) => a.includes("--remote-debugging-port"))) return null;
  let timer;
  const timeout = new Promise((r) => {
    timer = setTimeout(() => r(null), PREVIEW_PREPARE_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    const port = await Promise.race([pickFreePort(), timeout]);
    if (!port) return null;
    const portArg = `--remote-debugging-port=${port}`;
    if (previewServer === "chrome-devtools") {
      return { port, args: [`--chromeArg=${portArg}`] };
    }
    if (previewServer === "playwright") {
      // No CLI flag for Chrome args in @playwright/mcp — only a config file.
      // CLI flags (`--viewport-size`, `--isolated`, `--browser`) still win over
      // it, and its defaults set no `launchOptions.args` for this to clobber.
      const configPath = join(ownerDir, "preview-playwright.config.json");
      writeFileSync(configPath, JSON.stringify({ browser: { launchOptions: { args: [portArg] } } }));
      return { port, args: ["--config", configPath] };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Publish this shim's preview endpoint. Written to a temp name and renamed so
 * a reader never sees half a file. Best effort: a preview that can't be
 * published is a preview nobody sees, never a failed spawn.
 */
function writePreviewDescriptor(fields) {
  if (!previewDescriptorPath) return;
  try {
    mkdirSync(dirname(previewDescriptorPath), { recursive: true });
    const tmp = `${previewDescriptorPath}.${process.pid}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify({ v: 1, server: previewServer, shimPid: process.pid, startedAt: Date.now(), ...fields }),
    );
    renameSync(tmp, previewDescriptorPath);
    wroteDescriptor = true;
  } catch {
    /* see above */
  }
}

/**
 * Remove the descriptor on the way out — but only if it is still OURS. Claude
 * Code respawns a shim it lost, and the new one may already have written its
 * own; deleting that would hide a live browser.
 */
function removePreviewDescriptor() {
  if (!wroteDescriptor || !previewDescriptorPath) return;
  try {
    const current = JSON.parse(readFileSync(previewDescriptorPath, "utf8"));
    if (current?.shimPid !== process.pid) return;
    unlinkSync(previewDescriptorPath);
  } catch {
    /* already gone */
  }
}

// `exit` handlers run synchronously on every `process.exit` path this file
// takes, which is all of them.
process.on("exit", removePreviewDescriptor);

/* ------------------------------------------- manifest capture (cold path) */

let captured = { initialize: null, tools: null };

function captureInitialize(result) {
  captured.initialize = result;
  maybeWriteManifest();
}

/**
 * Catch the real server's `tools/list` answer on its way to the client.
 *
 * Matched by the id the client used, remembered when the request passed
 * through — the response carries no method, so there is nothing else to
 * recognise it by.
 */
const toolsListIds = new Set();
function captureTools(msg) {
  if (msg.id !== undefined && toolsListIds.has(msg.id) && msg.result) {
    toolsListIds.delete(msg.id);
    captured.tools = msg.result;
    maybeWriteManifest();
  }
}

function maybeWriteManifest() {
  if (manifestPath && captured.initialize && captured.tools) {
    writeManifest({ initialize: captured.initialize, tools: captured.tools });
  }
}

/* ----------------------------------------------------------- client side */

function failFrame(frame, message, code = -32000) {
  if (frame.id === undefined) return; // a notification expects no answer
  writeOut({ jsonrpc: "2.0", id: frame.id, error: { code, message } });
}

/**
 * Playwright replaces its process cwd with the first client root when one is
 * advertised, then resolves an explicit relative screenshot filename there.
 * Make that filename absolute before forwarding so named captures stay in the
 * per-chat owner directory regardless of the later roots/list handshake.
 */
function prepareToolCall(msg) {
  if (msg.method !== "tools/call" || msg.id === undefined) return msg;
  const call = { name: msg.params?.name, arguments: msg.params?.arguments };
  if (call.name !== "browser_take_screenshot") {
    toolCalls.set(msg.id, call);
    return msg;
  }

  const filename = call.arguments?.filename;
  if (typeof filename !== "string") {
    toolCalls.set(msg.id, call);
    return msg;
  }
  const outputPath = isAbsolute(filename)
    ? filename
    : resolve(ownerDir ?? process.cwd(), basename(filename));
  toolCalls.set(msg.id, { ...call, outputPath });
  if (outputPath === filename) return msg;
  return {
    ...msg,
    params: {
      ...msg.params,
      arguments: { ...call.arguments, filename: outputPath },
    },
  };
}

createLineReader(process.stdin, (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  // Remember the handshake params whatever else happens — a cold start needs
  // them to spawn with, and a warm one needs them the moment something does.
  if (msg.method === "initialize") clientInitialize = msg.params;

  // NOTHING MAY SPAWN THE REAL SERVER BEFORE `initialize` ARRIVES, because
  // spawning replays the client's handshake params and before `initialize`
  // there are none. goose opens an ACP session with a `server/discover` probe
  // from a newer MCP draft, ~10s AHEAD of its `initialize`. That one frame
  // used to fall through to `pending.push(); spawnReal()`, which handshook the
  // real server with `params: null` — a request it never answers, so `ready`
  // stayed false forever and every later frame queued behind it, INCLUDING the
  // client's own `initialize` and `tools/list` that the manifest could have
  // answered instantly. No timeout anywhere: the session hung silently and
  // permanently, which is how three goose chats sat at "running" with an empty
  // transcript and no error.
  //
  // `-32601` is not a workaround, it is the right answer twice over: MCP
  // forbids requests before `initialize`, and it is verbatim what the real
  // server replies to `server/discover` when asked directly.
  if (!clientInitialize && msg.method !== "initialize") {
    // `ping` is the one call the spec does allow at any time, and the shim can
    // answer it without a process.
    if (msg.method === "ping") {
      if (msg.id !== undefined) writeOut({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }
    failFrame(msg, `method not found: ${msg.method}`, -32601);
    return;
  }

  msg = prepareToolCall(msg);

  if (child || starting) {
    // Already spawned (or spawning): pure pipe, except that frames arriving mid-handshake
    // have to wait for it rather than racing ahead of `initialize`.
    if (!manifest && msg.method === "tools/list" && msg.id !== undefined) toolsListIds.add(msg.id);
    // `prepareToolCall` may have replaced a relative screenshot filename with
    // the per-chat owner path. Forward the prepared frame, not the original
    // wire text, or a fast roots/list handshake can redirect the capture into
    // the advertised workspace before enrichment looks for it under the owner.
    if (ready) writeUp(msg);
    else pending.push(msg);
    return;
  }

  // Cold: nothing cached, so the real server is the only source of answers.
  if (!manifest) {
    if (msg.method === "initialize") {
      // Answered out of the handshake reply rather than by forwarding this
      // frame — the shim has to do its own `initialize` regardless, and doing
      // both would be two handshakes on one connection.
      unansweredInitId = msg.id ?? null;
      spawnReal();
      return;
    }
    // Ours is sent as part of the handshake, so the client's would be a second
    // one against a server that has already been initialized.
    if (msg.method === "notifications/initialized") return;
    if (msg.method === "tools/list" && msg.id !== undefined) toolsListIds.add(msg.id);
    pending.push(msg);
    spawnReal();
    return;
  }

  // Warm: answer the two questions that don't need a process, and let anything
  // else be the thing that starts one.
  if (msg.method === "initialize") {
    writeOut({ jsonrpc: "2.0", id: msg.id, result: manifest.initialize });
    return;
  }
  if (msg.method === "tools/list") {
    writeOut({ jsonrpc: "2.0", id: msg.id, result: manifest.tools });
    return;
  }
  if (msg.method === "notifications/initialized") return; // replayed on spawn

  pending.push(msg);
  spawnReal();
});

/**
 * How long to let the real server shut itself down before giving up on it.
 *
 * Bounded because this process must not outlive its client either way; long
 * enough that a browser gets to close its pages and release its profile dir.
 */
const GRACEFUL_EXIT_MS = 2_000;

// A closed stdin means the client is gone, and the real server has to go too.
//
// By CLOSING ITS STDIN, not by killing it. `kill()` sends SIGTERM, which on
// Windows is `TerminateProcess` — no handler runs — and Windows does not cascade
// a kill to children. `@playwright/mcp` runs Chrome as a child, so killing the
// server here strands the browser holding its `--isolated` profile dir and its
// debugging port: exactly the orphan this teardown exists to prevent. Stdin EOF
// is the shutdown an MCP stdio server is built around, and it is what the SDK
// does to US. The kill stays only as a bounded fallback for a server that
// ignores it.
/** Set when stdin closes; a spawn still picking its port checks it. */
let clientGone = false;

process.stdin.on("end", () => {
  clientGone = true;
  if (!child) process.exit(0);
  if (relayPath) {
    // Dispatch owns the process over there and ends it after a grace period,
    // so a session restart can pick the same browser back up.
    const socket = child.stdin;
    child = null;
    socket.end();
    process.exit(0);
  }
  try {
    child.stdin.end();
  } catch {
    /* already gone */
  }
  const forced = setTimeout(() => {
    try {
      child.kill();
    } catch {
      /* already gone */
    }
    process.exit(0);
  }, GRACEFUL_EXIT_MS);
  // `unref` so a server that exits promptly doesn't hold this process open for
  // the rest of the grace window.
  forced.unref?.();
  child.once("exit", () => {
    clearTimeout(forced);
    process.exit(0);
  });
});
