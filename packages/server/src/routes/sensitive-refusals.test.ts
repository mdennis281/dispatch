/**
 * What the routes that hold credentials and app settings answer when they
 * refuse (settings, secrets, ssh-keys, models and account sign-in, push,
 * webhooks). Recorded, not written: see http/answers.testkit.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { seedDefaultProvider } from "../harness/registry.testkit.js";
import { bearer, bootstrap, invite } from "../http/accounts.testkit.js";
import { answers, type Ask } from "../http/answers.testkit.js";

const dirs: string[] = [];

/** `configDir` named outright: these requests write secrets and keys. */
async function makeApp(): Promise<{ app: FastifyInstance; store: Store }> {
  const dir = await mkdtemp(join(tmpdir(), "cm-sensitive-"));
  dirs.push(dir);
  const store = new Store(dir, dir);
  await store.init();
  await seedDefaultProvider(store);
  const app = await buildApp({ store, bus: new EventBus(), config: {
    port: 0, host: "127.0.0.1", dataDir: dir, configDir: dir, maxActiveSessions: 1, idleSessionMinutes: 30,
  } });
  return { app, store };
}

let app: FastifyInstance;
let store: Store;
/** The same server with sign-in on, for who may ask. */
let gated: FastifyInstance;

beforeAll(async () => {
  ({ app, store } = await makeApp());
  ({ app: gated } = await makeApp());
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app?.close();
  await gated?.close();
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })));
});

const ask = (asks: Ask[], scrub: Record<string, string> = {}) => answers(app, asks, scrub);

describe("settings", () => {
  it("answers a draft it cannot save, and saves none of it", async () => {
    const before = await store.getSettings();
    expect(await ask([
      ["PUT /api/settings", { theme: "blue" }],
      ["PUT /api/settings", { theme: "dim", maxActiveSessions: "many" }],
      ["PUT /api/settings", { retention: { artifactCacheMb: 10_000_000 } }],
      ["PUT /api/settings", { defaultModeId: 5, globalChatModeId: 5, theme: 5, harness: 5 }],
      ["PUT /api/settings/auto-allow"],
      ["PUT /api/settings/auto-allow", { tools: "Bash" }],
      ["PUT /api/settings/auto-allow", { tools: ["Bash", 5] }],
      ["PUT /api/settings/send-mode"],
      ["PUT /api/settings/send-mode", { mode: "shout" }],
    ])).toMatchInlineSnapshot(`
      "400 PUT /api/settings {"theme":"blue"} | [ { "code": "invalid_value", "values": [ "dark", "dim", "light", "system" ], "path": [ "theme" ], "message": "Invalid option: expected one of \\"dark\\"|\\"dim\\"|\\…
      400 PUT /api/settings {"theme":"dim","maxActiveSessions":"many"} | [ { "expected": "number", "code": "invalid_type", "path": [ "maxActiveSessions" ], "message": "Invalid input: expected number, received string" } ]
      400 PUT /api/settings {"retention":{"artifactCacheMb":10000000}} | [ { "origin": "number", "code": "too_big", "maximum": 20000, "inclusive": true, "path": [ "retention", "artifactCacheMb" ], "message": "Too big: expected number…
      400 PUT /api/settings {"defaultModeId":5,"globalChatModeId":5,"theme":5,"harness":5} | [ { "code": "invalid_value", "values": [ "dark", "dim", "light", "system" ], "path": [ "theme" ], "message": "Invalid option: expected one of \\"dark\\"|\\"dim\\"|\\…
      400 PUT /api/settings/auto-allow | [ { "expected": "array", "code": "invalid_type", "path": [ "tools" ], "message": "Invalid input: expected array, received undefined" } ]
      400 PUT /api/settings/auto-allow {"tools":"Bash"} | [ { "expected": "array", "code": "invalid_type", "path": [ "tools" ], "message": "Invalid input: expected array, received string" } ]
      400 PUT /api/settings/auto-allow {"tools":["Bash",5]} | [ { "expected": "string", "code": "invalid_type", "path": [ "tools", 1 ], "message": "Invalid input: expected string, received number" } ]
      400 PUT /api/settings/send-mode | [ { "code": "invalid_value", "values": [ "steer", "queue", "interrupt" ], "path": [ "mode" ], "message": "Invalid option: expected one of \\"steer\\"|\\"queue\\"|\\"…
      400 PUT /api/settings/send-mode {"mode":"shout"} | [ { "code": "invalid_value", "values": [ "steer", "queue", "interrupt" ], "path": [ "mode" ], "message": "Invalid option: expected one of \\"steer\\"|\\"queue\\"|\\"…"
    `);
    expect(await store.getSettings()).toEqual(before);
  });
});

describe("secrets", () => {
  it("answers one it cannot store, without repeating the value", async () => {
    const value = "sk-do-not-repeat-me";
    const lines = await ask([
      ["PUT /api/secrets"],
      ["PUT /api/secrets", { name: "KEY", scope: "global" }],
      ["PUT /api/secrets", { name: "KEY", scope: "global", value: "" }],
      ["PUT /api/secrets", { name: "KEY", scope: "global", value: 5 }],
      ["PUT /api/secrets", { name: "9 lives", scope: "global", value }],
      ["PUT /api/secrets", { name: "KEY", scope: "everywhere", value }],
      ["PUT /api/secrets", { name: "KEY", scope: "project", value }],
      ["PUT /api/secrets", { name: "KEY", scope: "global", value: "x".repeat(100_000) }],
      ["DELETE /api/secrets"],
      ["DELETE /api/secrets", { name: "KEY", scope: "project" }],
      ["DELETE /api/secrets", { name: "9 lives", scope: "global" }],
      ["DELETE /api/secrets", { name: "NEVER_SET", scope: "global" }],
    ]);
    expect(lines).toMatchInlineSnapshot(`
      "400 PUT /api/secrets | Invalid input: expected string, received undefined
      400 PUT /api/secrets {"name":"KEY","scope":"global"} | Invalid input: expected string, received undefined
      400 PUT /api/secrets {"name":"KEY","scope":"global","value":""} | Too small: expected string to have >=1 characters
      400 PUT /api/secrets {"name":"KEY","scope":"global","value":5} | Invalid input: expected string, received number
      400 PUT /api/secrets {"name":"9 lives","scope":"global","value":"sk-do-not-repeat-me"} | A secret name is letters, digits and underscores, starting with a letter or underscore (max 64).
      400 PUT /api/secrets {"name":"KEY","scope":"everywhere","value":"sk-do-not-repeat-me"} | Invalid option: expected one of "project"|"global"
      400 PUT /api/secrets {"name":"KEY","scope":"project","value":"sk-do-not-repeat-me"} | projectId is required for a project secret
      400 PUT /api/secrets {"name":"KEY","scope":"global","value":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx… | Too big: expected string to have <=65536 characters
      400 DELETE /api/secrets | Invalid input: expected string, received undefined
      400 DELETE /api/secrets {"name":"KEY","scope":"project"} | projectId is required for a project secret
      400 DELETE /api/secrets {"name":"9 lives","scope":"global"} | A secret name is letters, digits and underscores, starting with a letter or underscore (max 64).
      200 DELETE /api/secrets {"name":"NEVER_SET","scope":"global"} | ok"
    `);
    for (const line of lines.split("\n")) expect(line.split(" | ").at(-1)).not.toContain(value);
  });
});

describe("ssh keys", () => {
  it("answers a key it will not make, change or hand out", async () => {
    const key = await app.services.sshKeys.store.create({ mode: "generate", name: "mac" });
    const at = `/api/ssh-keys/${key.id}`;
    const lines = await ask([
      ["POST /api/ssh-keys"],
      ["POST /api/ssh-keys", { mode: "borrow", name: "x" }],
      ["POST /api/ssh-keys", { mode: "generate" }],
      ["POST /api/ssh-keys", { mode: "generate", name: "" }],
      ["POST /api/ssh-keys", { mode: "generate", name: "   " }],
      ["POST /api/ssh-keys", { mode: "generate", name: "two\nlines" }],
      ["POST /api/ssh-keys", { mode: "generate", name: "x".repeat(300) }],
      ["POST /api/ssh-keys", { mode: "import", name: "x" }],
      ["POST /api/ssh-keys", { mode: "import", name: "x", privateKey: "not a key" }],
      [`PATCH ${at}`],
      [`PATCH ${at}`, { name: " " }],
      ["PATCH /api/ssh-keys/nope", { name: "x" }],
      ["DELETE /api/ssh-keys/nope"],
      [`POST ${at}/grants`],
      [`POST ${at}/grants`, { projectId: "p", pluginId: "q" }],
      [`POST ${at}/grants`, { projectId: "nope" }],
      [`POST ${at}/grants`, { projectId: "../x" }],
      [`POST ${at}/grants`, { pluginId: "nope" }],
      ["POST /api/ssh-keys/nope/grants", { projectId: "global" }],
      ["DELETE /api/ssh-keys/grants/nope"],
    ], { [key.id]: "<key>" });
    expect(lines).toMatchInlineSnapshot(`
      "400 POST /api/ssh-keys | Invalid discriminator value. Expected 'generate' | 'import'
      400 POST /api/ssh-keys {"mode":"borrow","name":"x"} | Invalid discriminator value. Expected 'generate' | 'import'
      400 POST /api/ssh-keys {"mode":"generate"} | Invalid input: expected string, received undefined
      400 POST /api/ssh-keys {"mode":"generate","name":""} | Give the key a name.
      400 POST /api/ssh-keys {"mode":"generate","name":"   "} | Give the key a name.
      400 POST /api/ssh-keys {"mode":"generate","name":"two\\nlines"} | One line, please.
      400 POST /api/ssh-keys {"mode":"generate","name":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx… | Too big: expected string to have <=64 characters
      400 POST /api/ssh-keys {"mode":"import","name":"x"} | Invalid input: expected string, received undefined
      400 POST /api/ssh-keys {"mode":"import","name":"x","privateKey":"not a key"} | Not a private key. Paste the whole file, including its BEGIN … PRIVATE KEY line.
      400 PATCH /api/ssh-keys/<key> | Invalid input: expected string, received undefined
      400 PATCH /api/ssh-keys/<key> {"name":" "} | Give the key a name.
      404 PATCH /api/ssh-keys/nope {"name":"x"} | No such key.
      200 DELETE /api/ssh-keys/nope | ok
      400 POST /api/ssh-keys/<key>/grants | Name a projectId or a pluginId.
      400 POST /api/ssh-keys/<key>/grants {"projectId":"p","pluginId":"q"} | Name a projectId or a pluginId.
      404 POST /api/ssh-keys/<key>/grants {"projectId":"nope"} | No such project.
      404 POST /api/ssh-keys/<key>/grants {"projectId":"../x"} | No such project.
      404 POST /api/ssh-keys/<key>/grants {"pluginId":"nope"} | No such plugin is installed.
      404 POST /api/ssh-keys/nope/grants {"projectId":"global"} | No such project.
      200 DELETE /api/ssh-keys/grants/nope | ok"
    `);
  });
});

describe("models and accounts", () => {
  it("answers a list or a sign-in it cannot give", async () => {
    expect(await ask([
      "GET /api/models",
      "GET /api/models?harness=nope&refresh=1",
      "GET /api/models?harness=nope&refresh=yes",
      "GET /api/models/context-windows?harness=nope&refresh=yes",
      ["PUT /api/subscriptions"],
      ["PUT /api/subscriptions", { subscriptions: "claude" }],
      ["PUT /api/subscriptions", { subscriptions: [{ id: "a", provider: "claude" }] }],
      ["PUT /api/subscriptions", { subscriptions: [
        { id: "a", name: "A", provider: "claude" }, { id: "a", name: "B", provider: "claude" },
      ] }],
      ["POST /api/subscriptions/nope/login"],
      ["GET /api/subscriptions/nope/login"],
      ["POST /api/subscriptions/nope/login/code"],
      ["POST /api/subscriptions/nope/login/code", { code: "  " }],
      ["POST /api/subscriptions/nope/login/code", { code: 5 }],
      ["POST /api/subscriptions/nope/login/code", { code: "x".repeat(5000) }],
      ["POST /api/subscriptions/nope/login/code", { code: "abc" }],
      ["DELETE /api/subscriptions/nope/login"],
    ])).toMatchInlineSnapshot(`
      "200 GET /api/models | ok
      200 GET /api/models?harness=nope&refresh=1 | ok
      200 GET /api/models?harness=nope&refresh=yes | ok
      200 GET /api/models/context-windows?harness=nope&refresh=yes | ok
      400 PUT /api/subscriptions | [ { "expected": "array", "code": "invalid_type", "path": [], "message": "Invalid input: expected array, received undefined" } ]
      400 PUT /api/subscriptions {"subscriptions":"claude"} | [ { "expected": "array", "code": "invalid_type", "path": [], "message": "Invalid input: expected array, received string" } ]
      400 PUT /api/subscriptions {"subscriptions":[{"id":"a","provider":"claude"}]} | [ { "expected": "string", "code": "invalid_type", "path": [ 0, "name" ], "message": "Invalid input: expected string, received undefined" } ]
      400 PUT /api/subscriptions {"subscriptions":[{"id":"a","name":"A","provider":"claude"},{"id":"a","name":"B","provider":"claude"}]} | [ { "code": "custom", "path": [], "message": "duplicate subscription id" } ]
      404 POST /api/subscriptions/nope/login | No account "nope".
      200 GET /api/subscriptions/nope/login | ok
      400 POST /api/subscriptions/nope/login/code | A code is required.
      400 POST /api/subscriptions/nope/login/code {"code":"  "} | A code is required.
      400 POST /api/subscriptions/nope/login/code {"code":5} | A code is required.
      400 POST /api/subscriptions/nope/login/code {"code":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx… | A code is required.
      409 POST /api/subscriptions/nope/login/code {"code":"abc"} | No sign-in is running for this account.
      200 DELETE /api/subscriptions/nope/login | ok"
    `);
  });
});

describe("push", () => {
  it("answers a device it does not know or cannot read", async () => {
    const endpoint = "https://push.example/device";
    expect(await ask([
      ["DELETE /api/push/devices/nope"],
      ["POST /api/push/subscribe"],
      ["POST /api/push/subscribe", { subscription: { endpoint } }],
      ["POST /api/push/subscribe", { subscription: { endpoint, keys: { p256dh: "a", auth: "b" } }, label: "x".repeat(81) }],
      ["PUT /api/push/prefs"],
      ["PUT /api/push/prefs", { endpoint, prefs: { done: "yes" } }],
      ["PUT /api/push/prefs", { endpoint, prefs: {} }],
      ["POST /api/push/presence", { endpoint }],
      ["POST /api/push/presence", { endpoint, inFront: "yes" }],
      ["POST /api/push/test"],
      ["POST /api/push/test", { endpoint: "" }],
      ["POST /api/push/test", { endpoint }],
      ["POST /api/push/unsubscribe"],
      ["POST /api/push/unsubscribe", { endpoint }],
    ])).toMatchInlineSnapshot(`
      "404 DELETE /api/push/devices/nope | unknown device
      400 POST /api/push/subscribe | invalid subscription
      400 POST /api/push/subscribe {"subscription":{"endpoint":"https://push.example/device"}} | invalid subscription
      400 POST /api/push/subscribe {"subscription":{"endpoint":"https://push.example/device","keys":{"p256dh":"a","auth":"b"}},"label":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx… | invalid subscription
      400 PUT /api/push/prefs | invalid prefs
      404 PUT /api/push/prefs {"endpoint":"https://push.example/device","prefs":{"done":"yes"}} | unknown subscription
      404 PUT /api/push/prefs {"endpoint":"https://push.example/device","prefs":{}} | unknown subscription
      400 POST /api/push/presence {"endpoint":"https://push.example/device"} | invalid presence
      400 POST /api/push/presence {"endpoint":"https://push.example/device","inFront":"yes"} | invalid presence
      400 POST /api/push/test | invalid endpoint
      400 POST /api/push/test {"endpoint":""} | invalid endpoint
      404 POST /api/push/test {"endpoint":"https://push.example/device"} | unknown subscription
      400 POST /api/push/unsubscribe | invalid endpoint
      200 POST /api/push/unsubscribe {"endpoint":"https://push.example/device"} | ok"
    `);
  });

  it("passes on the push service's refusal and its status", async () => {
    vi.spyOn(app.services.push, "sendTest").mockResolvedValue({ ok: false, statusCode: 403, error: "The push service refused." });
    expect(await ask([["POST /api/push/test", { endpoint: "https://push.example/device" }]])).toMatchInlineSnapshot(`"502 POST /api/push/test {"endpoint":"https://push.example/device"} | The push service refused. + {"statusCode":403}"`);
  });
});

describe("webhooks", () => {
  it("answers a subscription it cannot take or find", async () => {
    const made = await app.inject({ method: "POST", url: "/api/webhooks", payload: { name: "Hook", url: "http://127.0.0.1:9/x" } });
    expect(made.statusCode).toBe(201);
    const { id } = made.json() as { id: string };
    expect(await ask([
      ["POST /api/webhooks"],
      ["POST /api/webhooks", { name: "x", url: "nope" }],
      [`PUT /api/webhooks/${id}`, { url: 5 }],
      ["PUT /api/webhooks/nope", { name: "x" }],
      ["DELETE /api/webhooks/nope"],
      ["POST /api/webhooks/nope/test"],
      ["GET /api/webhooks/nope/deliveries"],
      `GET /api/webhooks/${id}/deliveries?limit=abc`,
      `GET /api/webhooks/${id}/deliveries?limit=-1`,
      [`POST /api/webhooks/${id}/deliveries/nope/redeliver`],
    ], { [id]: "<hook>" })).toMatchInlineSnapshot(`
      "400 POST /api/webhooks | Invalid input: expected object, received undefined
      400 POST /api/webhooks {"name":"x","url":"nope"} | url: Invalid URL
      400 PUT /api/webhooks/<hook> {"url":5} | url: Invalid input: expected string, received number
      404 PUT /api/webhooks/nope {"name":"x"} | No such webhook.
      404 DELETE /api/webhooks/nope | No such webhook.
      404 POST /api/webhooks/nope/test | No such webhook.
      404 GET /api/webhooks/nope/deliveries | No such webhook.
      200 GET /api/webhooks/<hook>/deliveries?limit=abc | ok
      200 GET /api/webhooks/<hook>/deliveries?limit=-1 | ok
      404 POST /api/webhooks/<hook>/deliveries/nope/redeliver | No such delivery."
    `);
  });
});

describe("who may ask", () => {
  it("keeps keys and account sign-in the owner's, before it reads what was sent", async () => {
    const owner = await bootstrap(gated);
    const member = (await invite(gated, owner, "member-one", "member")).token;
    const viewer = (await invite(gated, owner, "viewer-one", "viewer")).token;
    const integration = (await gated.inject({ method: "POST", url: "/api/auth/tokens", headers: bearer(owner),
      payload: { name: "bot", scopes: ["chats:read"] } })).json() as { token: string };
    const lines: string[] = [];
    const calls: string[] = [
      "GET /api/ssh-keys",
      "POST /api/ssh-keys",
      "PATCH /api/ssh-keys/k",
      "DELETE /api/ssh-keys/k",
      "POST /api/ssh-keys/k/grants",
      "DELETE /api/ssh-keys/grants/g",
      "POST /api/subscriptions/nope/login",
      "GET /api/subscriptions/nope/login",
      "POST /api/subscriptions/nope/login/code",
      "DELETE /api/subscriptions/nope/login",
      "POST /api/webhooks",
    ];
    for (const [who, token] of Object.entries({ owner, member, viewer, integration: integration.token, nobody: "" })) {
      const headers = token ? bearer(token) : {};
      const got = await answers(gated, calls.map((line): Ask => [line, undefined, headers]));
      lines.push(...got.split("\n").map((line) => `${who}: ${line}`));
    }
    expect(lines.join("\n")).toMatchInlineSnapshot(`
      "owner: 200 GET /api/ssh-keys | ok
      owner: 400 POST /api/ssh-keys | Invalid discriminator value. Expected 'generate' | 'import'
      owner: 400 PATCH /api/ssh-keys/k | Invalid input: expected string, received undefined
      owner: 200 DELETE /api/ssh-keys/k | ok
      owner: 400 POST /api/ssh-keys/k/grants | Name a projectId or a pluginId.
      owner: 200 DELETE /api/ssh-keys/grants/g | ok
      owner: 404 POST /api/subscriptions/nope/login | No account "nope".
      owner: 200 GET /api/subscriptions/nope/login | ok
      owner: 400 POST /api/subscriptions/nope/login/code | A code is required.
      owner: 200 DELETE /api/subscriptions/nope/login | ok
      owner: 400 POST /api/webhooks | Invalid input: expected object, received undefined
      member: 200 GET /api/ssh-keys | ok
      member: 403 POST /api/ssh-keys | Only the owner can add, change or grant SSH keys.
      member: 403 PATCH /api/ssh-keys/k | Only the owner can add, change or grant SSH keys.
      member: 403 DELETE /api/ssh-keys/k | Only the owner can add, change or grant SSH keys.
      member: 403 POST /api/ssh-keys/k/grants | Only the owner can add, change or grant SSH keys.
      member: 403 DELETE /api/ssh-keys/grants/g | Only the owner can add, change or grant SSH keys.
      member: 403 POST /api/subscriptions/nope/login | Only the owner can sign accounts in.
      member: 403 GET /api/subscriptions/nope/login | Only the owner can sign accounts in.
      member: 403 POST /api/subscriptions/nope/login/code | Only the owner can sign accounts in.
      member: 403 DELETE /api/subscriptions/nope/login | Only the owner can sign accounts in.
      member: 400 POST /api/webhooks | Invalid input: expected object, received undefined
      viewer: 403 GET /api/ssh-keys | Read-only access: your account can view but not change anything. + {"readOnly":true}
      viewer: 403 POST /api/ssh-keys | Read-only access: your account can view but not change anything. + {"readOnly":true}
      viewer: 403 PATCH /api/ssh-keys/k | Read-only access: your account can view but not change anything. + {"readOnly":true}
      viewer: 403 DELETE /api/ssh-keys/k | Read-only access: your account can view but not change anything. + {"readOnly":true}
      viewer: 403 POST /api/ssh-keys/k/grants | Read-only access: your account can view but not change anything. + {"readOnly":true}
      viewer: 403 DELETE /api/ssh-keys/grants/g | Read-only access: your account can view but not change anything. + {"readOnly":true}
      viewer: 403 POST /api/subscriptions/nope/login | Read-only access: your account can view but not change anything. + {"readOnly":true}
      viewer: 403 GET /api/subscriptions/nope/login | Only the owner can sign accounts in.
      viewer: 403 POST /api/subscriptions/nope/login/code | Read-only access: your account can view but not change anything. + {"readOnly":true}
      viewer: 403 DELETE /api/subscriptions/nope/login | Read-only access: your account can view but not change anything. + {"readOnly":true}
      viewer: 403 POST /api/webhooks | Read-only access: your account can view but not change anything. + {"readOnly":true}
      integration: 403 GET /api/ssh-keys | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 POST /api/ssh-keys | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 PATCH /api/ssh-keys/k | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 DELETE /api/ssh-keys/k | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 POST /api/ssh-keys/k/grants | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 DELETE /api/ssh-keys/grants/g | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 POST /api/subscriptions/nope/login | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 GET /api/subscriptions/nope/login | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 POST /api/subscriptions/nope/login/code | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 DELETE /api/subscriptions/nope/login | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 POST /api/webhooks | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      nobody: 401 GET /api/ssh-keys | Authentication required.
      nobody: 401 POST /api/ssh-keys | Authentication required.
      nobody: 401 PATCH /api/ssh-keys/k | Authentication required.
      nobody: 401 DELETE /api/ssh-keys/k | Authentication required.
      nobody: 401 POST /api/ssh-keys/k/grants | Authentication required.
      nobody: 401 DELETE /api/ssh-keys/grants/g | Authentication required.
      nobody: 401 POST /api/subscriptions/nope/login | Authentication required.
      nobody: 401 GET /api/subscriptions/nope/login | Authentication required.
      nobody: 401 POST /api/subscriptions/nope/login/code | Authentication required.
      nobody: 401 DELETE /api/subscriptions/nope/login | Authentication required.
      nobody: 401 POST /api/webhooks | Authentication required."
    `);
  });
});
