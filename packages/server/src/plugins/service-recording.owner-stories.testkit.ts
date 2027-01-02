/**
 * Test-only: the recordings of `service-recording.test.ts` in which the owner
 * does something to a plugin: switches it, writes its settings, installs or
 * removes it, calls its routes. `service-recording.stories.testkit.ts` has the
 * plugin's own life.
 */
import type { PluginSource } from "@dispatch/shared";
import type { ServerPluginContext } from "./context.js";
import { HOLD, type Rig, type Story } from "./service-recording.testkit.js";
import { declares, EMPTY, quiet, serving } from "./service-recording.stories.testkit.js";

const GIT: PluginSource = {
  type: "git", url: "https://me:token@example.com/x/tree/main", cloneUrl: "https://me:token@example.com/x.git", ref: "main", refKind: "branch",
  subdir: "", sha: "a".repeat(40), installedAt: 1,
};
const LOCAL: PluginSource = { type: "local", path: "/src/x", installedAt: 2 };

const GREETING = { type: "object", properties: { greeting: { type: "string" }, count: { type: "number" } }, additionalProperties: false };

const OAUTH = { clients: { mail: { authorizationUrl: "https://a.example/auth", tokenUrl: "https://a.example/token", clientId: "${secret:ALPHA_KEY}" } } };

/** A plugin that keeps something everywhere a plugin can. */
function hoarder(r: Rig, hooks = {}): void {
  r.plugin("alpha", {
    caps: ["routes", "secrets", "oauth", "process", "mcp"],
    manifest: { secrets: ["ALPHA_KEY", "SHARED_KEY", "NEVER_SET", "ALPHA_HOST_*", "ALPHA_HOST_2"], client: "./client/index.js", oauth: OAUTH },
    contributes: { processes: [{ id: "worker", command: "node", autostart: true, ports: [5001] }] },
    hooks: { ...quiet, ...hooks },
  });
  r.plugin("beta", { manifest: { secrets: ["SHARED_KEY"] } });
  r.kv.set("alpha", 4);
  r.sharedKeys.set("alpha", 2);
  r.tokens.set("alpha", ["mail"]);
  r.cleanups.set("alpha", 1);
  r.config_({ alpha: { enabled: true, settings: { a: 1 }, source: GIT, autoUpdate: "auto" }, beta: { source: LOCAL } });
}

const routes = (define: Parameters<NonNullable<ServerPluginContext["routes"]>>[0]) => (ctx: ServerPluginContext) => ctx.routes!(define);

export const OWNER_STORIES: Record<string, Record<string, Story>> = {
  switch: {
    "off, on, and off again": async (r) => {
      r.plugin("alpha", { caps: ["events", "routes"], manifest: { client: "./client/index.js" }, hooks: { ...quiet, activate: (ctx) => {
        ctx.bus!.subscribe(() => {});
        ctx.routes!((router) => router.get("/x", () => "x"));
      } } });
      r.config_({ alpha: { settings: { a: 1 }, source: LOCAL }, other: { enabled: false } });
      await r.boot();
      await r.call("setEnabled", "alpha", true);
      await r.call("setEnabled", "alpha", false);
      await r.request("GET", "alpha", "x");
      await r.call("setEnabled", "alpha", true);
      await r.request("GET", "alpha", "x");
      await r.call("setEnabled", "alpha", false);
      await r.call("setEnabled", "alpha", false);
      await r.call("setEnabled", "nobody", false);
    },
    "off while it, or one that uses it, is still starting": async (r) => {
      r.plugin("base", { provides: { x: [1] }, hooks: { activate: serving({ "x@1": () => ({}) }) } });
      r.plugin("user", { uses: { base: { uses: ["x@1"] } }, hooks: { activate: HOLD } });
      r.plugin("zz", { hooks: quiet });
      r.open();
      await r.call("load");
      await r.call("activateAll");
      await r.call("setEnabled", "user", false);
      await r.call("setEnabled", "base", false);
      await r.call("setEnabled", "zz", false);
      await r.call("setEnabled", "zz", true);
      await r.call("uninstall", "user");
      await r.call("uninstall", "zz");
      await r.answer("user.activate");
      await r.call("setEnabled", "base", false);
    },
    "off while one that could do without it is still starting": async (r) => {
      r.plugin("base", { provides: { x: [1] }, hooks: { ...quiet, activate: serving({ "x@1": () => ({}) }) } });
      r.plugin("user", { uses: { base: { uses: ["x@1"], optional: true } }, hooks: { ...quiet, activate: HOLD } });
      await r.boot();
      await r.call("setEnabled", "base", false);
      await r.answer("user.activate");
      await r.call("setEnabled", "base", false);
    },
    "off before anything was started": async (r) => {
      r.plugin("alpha", { provides: { x: [1] }, hooks: quiet });
      r.plugin("beta", { uses: { alpha: { uses: ["x@1"] } }, hooks: quiet });
      r.open();
      await r.call("load");
      await r.call("setEnabled", "alpha", false);
      await r.call("activateAll");
    },
    "off after it failed, and when it was blocked": async (r) => {
      r.plugin("broken", { provides: { x: [1] }, hooks: { ...quiet, activate: new Error("no") } });
      r.plugin("likes-broken", { uses: { broken: { uses: ["x@1"], optional: true } }, hooks: {
        ...quiet, activate: (ctx) => void ctx.dependencies!.onLost("broken", () => ctx.log.info("lost what it never had")),
      } });
      r.plugin("blocked", { uses: { nobody: { uses: ["x@1"] } } });
      await r.boot();
      await r.call("setEnabled", "blocked", false);
      await r.call("setEnabled", "blocked", true);
      await r.call("setEnabled", "broken", false);
      await r.call("setEnabled", "broken", true);
    },
    "on for one that cannot run": async (r) => {
      r.plugin("bad", { invalid: "bad yaml" });
      r.plugin("future", { found: { incompatible: true, error: "built for another host" } });
      r.config_({ bad: { enabled: false }, future: { enabled: false } });
      await r.boot();
      await r.call("setEnabled", "bad", true);
      await r.call("setEnabled", "future", true);
      await r.call("setEnabled", "bad", false);
    },
    "off with everything that needs it, one of them already off and one failed": async (r) => {
      r.plugin("base", { provides: { x: [1] }, hooks: { ...quiet, activate: serving({ "x@1": () => ({}) }) } });
      r.plugin("up", { uses: { base: { uses: ["x@1"] } }, provides: { x: [1] }, hooks: { ...quiet, activate: serving({ "x@1": () => ({}) }) } });
      r.plugin("higher", { uses: { up: { uses: ["x@1"] } }, hooks: quiet });
      r.plugin("off", { uses: { base: { uses: ["x@1"] } } });
      r.plugin("failed", { uses: { base: { uses: ["x@1"] } }, hooks: { ...quiet, activate: new Error("no") } });
      r.plugin("blocked", { uses: { base: { uses: ["x@1"] }, nobody: { uses: ["x@1"] } } });
      r.plugin("future", { uses: { base: { uses: ["x@1"] } }, found: { incompatible: true, error: "built for another host" } });
      r.config_({ off: { enabled: false } });
      await r.boot();
      await r.call("setEnabled", "base", false);
      await r.call("setEnabled", "up", false);
      await r.call("setEnabled", "base", true);
    },
    "two at once": async (r) => {
      r.plugin("alpha", { hooks: quiet });
      r.plugin("beta", { hooks: { ...quiet, deactivate: HOLD } });
      await r.boot();
      await r.together(["setEnabled", "beta", false], ["setEnabled", "alpha", false], ["setEnabled", "beta", true]);
      await r.answer("beta.deactivate");
    },
    "what it does with updates": async (r) => {
      r.plugin("alpha");
      r.plugin("beta");
      r.config_({ alpha: { source: GIT }, beta: { source: LOCAL } });
      await r.boot();
      await r.call("setAutoUpdate", "alpha", "off");
      await r.call("setAutoUpdate", "beta", "auto");
      await r.call("setAutoUpdate", "nobody", "auto");
    },
  },

  "a call fails": {
    "saving a switch, a policy, settings or a source": async (r) => {
      r.plugin("alpha", { hooks: quiet });
      await r.boot();
      for (const half of ["reads", "writes"]) {
        r.breaks(`store.updateSettings ${half}`);
        await r.call("setEnabled", "alpha", false);
        r.breaks(`store.updateSettings ${half}`);
        await r.call("setAutoUpdate", "alpha", "off");
        r.breaks(`store.updateSettings ${half}`);
        await r.call("setSettings", "alpha", { a: 1 });
        r.breaks(`store.updateSettings ${half}`);
        await r.call("recordSource", "alpha", LOCAL);
      }
    },
    "reading what the other instance saved": async (r) => {
      r.plugin("alpha");
      await r.boot();
      await r.call("watchSettings");
      r.breaks("store.getSettings", "store.getSettings");
      await r.otherInstance({ alpha: { settings: { a: 1 } } });
      await r.call("reconcileSettings");
    },
    "after an install": async (r) => {
      r.plugin("alpha");
      await r.boot();
      r.plugin("beta").breaks("store.settingsOrNull");
      await r.call("noteInstalled", "beta");
      r.breaks("discoverPlugins");
      await r.call("noteInstalled", "alpha");
    },
    "revoking SSH keys before an install": async (r) => {
      r.sshKeys.set("beta", ["laptop"]);
      await r.boot();
      r.breaks("ssh.pluginRemoved");
      await r.call("prepareInstall", "beta", false);
      await r.call("prepareInstall", "beta", false);
    },
    "before an uninstall has begun": async (r) => {
      hoarder(r);
      await r.boot();
      for (const call of ["store.getSettings", "db.get", "sharedState.count", "db.all", "secrets.list"]) {
        r.breaks(call);
        await r.call("uninstall", "alpha", { purge: true });
      }
      r.plugin("alpha", { ...r.disk.get("alpha"), found: { linked: true } });
      await r.boot();
      r.breaks("realpath");
      await r.call("uninstallPreview", "alpha");
    },
    "deleting its folder": async (r) => {
      hoarder(r);
      await r.boot();
      r.breaks("removePlugin");
      await r.call("uninstall", "alpha", { purge: true });
      await r.call("uninstall", "alpha", { purge: true });
      r.plugin("blocked", { uses: { nobody: { uses: ["x@1"] } } });
      await r.boot();
      r.breaks("removePlugin");
      await r.call("uninstall", "blocked");
    },
    "what an uninstall can do without": async (r) => {
      hoarder(r);
      await r.boot();
      r.breaks("runner.stop");
      await r.call("uninstall", "alpha", { purge: true });
    },
    "what it cannot, once the folder is gone": async (r) => {
      const credentials = ["ssh.pluginRemoved", "sharedState.purge", "secrets.delete"];
      for (const calls of [credentials, ["cleanups.dropPlugin"], ["store.updateSettings writes"], ["db.run"]]) {
        hoarder(r);
        await r.boot();
        r.breaks(...calls);
        await r.call("uninstall", "alpha", { purge: true });
        await r.call("uninstall", "alpha", { purge: true });
      }
    },
  },

  settings: {
    "of a plugin with no server half": async (r) => {
      r.plugin("alpha", { manifest: { server: undefined } });
      await r.boot();
      await r.call("setSettings", "alpha", { a: 1 });
    },
    "replaced, patched, and left as they are": async (r) => {
      r.plugin("alpha", { hooks: { activate: (ctx) => void ctx.settings.onChange((next) => ctx.log.info(`told ${JSON.stringify(next)}`)) } });
      r.config_({ alpha: { enabled: true, settings: { a: 1, b: { c: 2 } } }, other: { settings: { x: 1 } } });
      await r.boot();
      await r.call("setSettings", "alpha", { b: { c: 2 }, a: 1 });
      await r.call("setSettings", "alpha", { a: 2 });
      await r.call("patchSettings", "alpha", { b: [1], a: null });
      await r.call("patchSettings", "alpha", {});
      await r.call("setSettings", "nobody", {});
      await r.call("patchSettings", "nobody", {});
    },
    "a schema refuses what a write changes, and puts up with the rest": async (r) => {
      r.plugin("alpha", { found: { settingsSchema: GREETING } });
      r.config_({ alpha: { settings: { count: "many" } } });
      await r.boot();
      await r.call("patchSettings", "alpha", { greeting: "hi" });
      await r.call("patchSettings", "alpha", { greeting: 1, extra: true });
      await r.call("setSettings", "alpha", { count: "few" });
      await r.call("setSettings", "alpha", { count: 3 });
    },
    "a schema nobody can read": async (r) => {
      r.plugin("alpha", { found: { settingsSchema: "a string" }, contributes: { warnings: ["a typo"] }, manifest: { optionalCapabilities: ["teleport"] } });
      r.plugin("beta", { found: { settingsSchema: { type: "nonsense" } } });
      r.plugin("gamma", { found: { error: "settings schema ./settings.json could not be read" } });
      await r.boot();
      await r.call("setSettings", "alpha", { anything: 1 });
    },
    "a listener that throws, and one that writes": async (r) => {
      r.plugin("alpha", { hooks: { activate: (ctx) => {
        ctx.settings.onChange(() => { throw new Error("cannot"); });
        ctx.settings.onChange((next) => void ctx.settings.set!({ seen: (next as { a?: number }).a }).catch(() => {}));
      } } });
      await r.boot();
      await r.call("setSettings", "alpha", { a: 1 });
    },
    "several writes at once": async (r) => {
      r.plugin("alpha");
      r.plugin("beta");
      await r.boot();
      await r.together(["patchSettings", "alpha", { a: 1 }], ["patchSettings", "alpha", { b: 2 }], ["setSettings", "beta", { c: 3 }], ["reconcileSettings"]);
    },
    "the other instance writes too": async (r) => {
      r.plugin("alpha", { hooks: { activate: (ctx) => void ctx.settings.onChange((next) => ctx.log.info(`told ${JSON.stringify(next)}`)) } });
      r.plugin("beta");
      r.config_({ alpha: { settings: { a: 1 } } });
      await r.boot();
      await r.call("watchSettings");
      await r.call("watchSettings");
      await r.otherInstance({ alpha: { settings: { a: 2 } }, beta: { settings: { b: 1 } } });
      await r.otherInstance({ alpha: { settings: { a: 2 } }, beta: {} });
      await r.call("patchSettings", "beta", { c: 1 });
      await r.call("reconcileSettings");
      await r.call("dispose");
      await r.otherInstance({ alpha: { settings: { a: 3 } } });
      await r.call("watchSettings");
    },
    "after the plugin is gone": async (r) => {
      r.plugin("alpha", { hooks: { activate: (ctx) => void ctx.settings.onChange(() => ctx.log.info("still told")) } });
      r.config_({ alpha: { settings: { a: 1 } } });
      await r.boot();
      await r.call("setEnabled", "alpha", false);
      await r.does("alpha writes while it is off", () => r.ctx.alpha!.settings.set!({ b: 2 }));
      await r.call("uninstall", "alpha", { purge: true });
      await r.does("alpha writes from the grave", () => r.ctx.alpha!.settings.set!({ c: 3 }));
    },
  },

  install: {
    "a new one": async (r) => {
      r.plugin("alpha");
      await r.boot();
      r.plugin("beta", { ...declares({ id: "web", command: "node", autostart: true }), manifest: { client: "./client/index.js" }, uses: { alpha: { uses: ["x@1"] } }, found: { settingsSchema: GREETING } });
      r.config_({ beta: { source: GIT, autoUpdate: "auto", settings: { greeting: "kept" } } });
      await r.call("noteInstalled", "beta");
      await r.request("GET", "beta", "x");
      await r.call("setEnabled", "beta", false);
      await r.call("noteInstalled", "nobody");
      await r.boot();
    },
    "a new one whose switch was left off": async (r) => {
      await r.boot();
      r.plugin("beta").config_({ beta: { enabled: false } });
      await r.call("noteInstalled", "beta");
    },
    "over one that is running": async (r) => {
      r.plugin("alpha", { manifest: { client: "./client/index.js" }, found: { linked: true }, hooks: quiet });
      await r.boot();
      r.plugin("alpha", { manifest: { client: "./client/index.js", version: "2.0.0" }, provides: { x: [1] }, uses: { nobody: { uses: ["x@1"], optional: true } }, hooks: quiet });
      await r.call("recordSource", "alpha", GIT);
      await r.call("noteInstalled", "alpha");
      await r.call("dependencyNodes");
      await r.call("setSettings", "alpha", { a: 1 });
      await r.call("setEnabled", "alpha", false);
    },
    "over one that is off, and over one whose files then vanish": async (r) => {
      r.plugin("alpha").plugin("beta");
      r.config_({ alpha: { enabled: false } });
      await r.boot();
      await r.call("noteInstalled", "alpha");
      r.disk.delete("beta");
      await r.call("noteInstalled", "beta");
    },
    "with SSH keys granted under its id": async (r) => {
      r.sshKeys.set("alpha", ["laptop"]).set("beta", ["laptop", "server"]);
      r.plugin("alpha");
      await r.boot();
      // An update keeps them. The next two are new here, though one has a folder the other
      // instance made, and the last has a record but no folder any more.
      await r.call("prepareInstall", "alpha", true);
      await r.call("prepareInstall", "beta", true);
      await r.call("prepareInstall", "beta", false);
      await r.call("prepareInstall", "alpha", false);
    },
    "with SSH keys, over an uninstall that did not finish": async (r) => {
      r.plugin("alpha").plugin("beta");
      r.sshKeys.set("alpha", ["laptop"]).set("beta", ["laptop"]);
      await r.boot();
      r.breaks("removePlugin");
      await r.call("uninstall", "alpha");
      await r.call("prepareInstall", "alpha", true);
      await r.call("noteInstalled", "alpha");
      r.breaks("ssh.pluginRemoved");
      await r.call("uninstall", "beta");
      await r.call("prepareInstall", "beta", false);
    },
    "where it came from": async (r) => {
      r.plugin("alpha").plugin("linked", { found: { linked: true } }).plugin("codex", { builtin: true });
      r.config_({ linked: { source: GIT }, codex: { source: GIT } });
      await r.boot();
      await r.call("recordSource", "alpha", LOCAL);
      await r.call("recordSource", "alpha", GIT);
      await r.call("recordSource", "not-there-yet", GIT);
    },
  },

  update: {
    "applied to one that runs, and to what uses it": async (r) => {
      r.plugin("base", { provides: { x: [1] }, hooks: { ...quiet, activate: serving({ "x@1": EMPTY }) } });
      r.plugin("needs", { uses: { base: { uses: ["x@1"] } }, hooks: quiet });
      r.plugin("likes", { uses: { base: { uses: ["x@1"], optional: true } }, hooks: quiet });
      r.config_({ base: { source: LOCAL } });
      await r.boot();
      await r.call("restartsWith", "base");
      await r.call("prepareInstall", "base", true);
      r.plugin("base", { manifest: { version: "2.0.0" }, provides: { x: [1] }, hooks: { ...quiet, activate: serving({ "x@1": EMPTY }) } });
      await r.call("recordSource", "base", GIT);
      await r.call("noteInstalled", "base");
      await r.call("reload", "base");
      await r.call("restartsWith", "needs");
    },
    "that does not start": async (r) => {
      r.plugin("alpha", { hooks: quiet });
      r.config_({ alpha: { source: LOCAL } });
      await r.boot();
      await r.call("prepareInstall", "alpha", true);
      r.plugin("alpha", { manifest: { version: "2.0.0" }, hooks: { ...quiet, activate: new Error("no") } });
      await r.call("recordSource", "alpha", GIT);
      await r.call("noteInstalled", "alpha");
      await r.call("reload", "alpha");
      // Nothing was kept of it this time.
      r.plugin("alpha", { manifest: { version: "3.0.0" }, hooks: { ...quiet, activate: new Error("no") } });
      await r.call("noteInstalled", "alpha");
      await r.call("reload", "alpha");
    },
    "that does not start, and the one before it cannot be put back": async (r) => {
      r.plugin("alpha", { hooks: quiet });
      await r.boot();
      await r.call("prepareInstall", "alpha", true);
      r.plugin("alpha", { manifest: { version: "2.0.0" }, hooks: { activate: new Error("no") } });
      await r.call("noteInstalled", "alpha");
      r.breaks("restore");
      await r.call("reload", "alpha");
    },
    "over while the server goes down": async (r) => {
      r.plugin("alpha", { hooks: { ...quiet, deactivate: HOLD } });
      await r.boot();
      await r.call("reload", "alpha");
      await r.call("activationSettled");
      await r.call("dispose");
      await r.answer("alpha.deactivate");
    },
    "cut short by the server going down while it starts": async (r) => {
      r.plugin("alpha", { hooks: quiet });
      await r.boot();
      await r.call("prepareInstall", "alpha", true);
      r.plugin("alpha", { manifest: { version: "2.0.0" }, hooks: { ...quiet, activate: HOLD } });
      await r.call("noteInstalled", "alpha");
      await r.call("reload", "alpha");
      await r.call("dispose");
      await r.answer("alpha.activate");
    },
    "of one that is off, coming up, built in or not there": async (r) => {
      r.plugin("off").plugin("codex", { builtin: true }).plugin("slow", { hooks: { activate: HOLD } });
      r.config_({ off: { enabled: false } });
      r.open();
      await r.call("load");
      await r.call("activateShipped");
      await r.call("activateAll");
      for (const id of ["off", "codex", "slow", "nobody"]) await r.call("reload", id);
      await r.answer("slow.activate");
    },
    "what they are busy with": async (r) => {
      r.plugin("says", { hooks: { inUse: () => [{ what: "2 shells", chatId: "c1" }, { what: "an upload" }] } });
      r.plugin("idle", { hooks: { inUse: () => [] } });
      r.plugin("silent").plugin("fails", { hooks: { inUse: new Error("no") } }).plugin("nonsense", { hooks: { inUse: () => 7 } });
      r.plugin("client", { manifest: { server: undefined, client: "./client/index.js" } });
      await r.boot();
      for (const id of ["says", "idle", "silent", "fails", "nonsense", "client", "nobody"]) await r.call("inUse", id);
      for (const id of ["says", "nobody"]) await r.call("providersOf", id);
      await r.call("restartingProvider", "nothing");
    },
  },

  uninstall: {
    "with all it kept": async (r) => {
      hoarder(r);
      await r.boot();
      await r.call("uninstallPreview", "alpha");
      await r.call("uninstall", "alpha", { purge: true });
      await r.call("list");
      await r.call("uninstall", "alpha");
    },
    "and leave what it kept": async (r) => {
      hoarder(r);
      r.plugin("gamma", { caps: ["runner"] });
      await r.boot();
      await r.does("gamma asks for the ports", () => r.ctx.gamma!.runner!.reservedPorts());
      await r.call("uninstall", "alpha");
      await r.does("gamma asks for the ports again", () => r.ctx.gamma!.runner!.reservedPorts());
      await r.call("uninstallPreview", "beta");
      await r.call("uninstall", "beta");
      const old = r.ctx.alpha!;
      r.plugin("alpha", { manifest: { version: "2.0.0" } });
      await r.call("noteInstalled", "alpha");
      await r.does("the old alpha writes", () => old.settings.set!({ c: 3 }));
    },
    "a link": async (r) => {
      r.plugin("alpha", { found: { linked: true } });
      r.config_({ alpha: { settings: { a: 1 } } });
      await r.boot();
      await r.call("uninstallPreview", "alpha");
      await r.call("uninstall", "alpha", {});
    },
    "what is refused": async (r) => {
      r.plugin("codex", { builtin: true });
      r.plugin("bad", { invalid: "bad yaml" });
      r.plugin("base", { provides: { x: [1] }, hooks: { activate: serving({ "x@1": () => ({}) }) } });
      r.plugin("one", { uses: { base: { uses: ["x@1"], optional: true } }, hooks: quiet });
      await r.boot();
      await r.call("uninstallPreview", "nobody");
      await r.call("uninstallPreview", "bad");
      await r.call("uninstallPreview", "codex");
      await r.call("uninstall", "codex");
      await r.call("uninstallPreview", "base");
      await r.call("uninstall", "base");
      // Installed last and named first: whoever is listed is listed by name.
      r.plugin("another", { uses: { base: { uses: ["x@1"] } } });
      await r.call("noteInstalled", "another");
      await r.does("base asks who uses it", () => r.ctx.base!.provides!.dependents());
      await r.call("uninstall", "base");
      await r.call("uninstall", "one");
      await r.call("uninstall", "another");
      await r.call("uninstall", "base");
    },
    "before anything was started, after it failed, and one that is off": async (r) => {
      r.plugin("pending", { manifest: { client: "./client/index.js" }, hooks: quiet });
      r.plugin("failed", { manifest: { client: "./client/index.js" }, hooks: { ...quiet, activate: new Error("no") } });
      r.plugin("off", { hooks: quiet });
      r.config_({ off: { enabled: false } });
      r.open();
      await r.call("load");
      await r.call("uninstall", "pending");
      await r.call("activateAll");
      await r.call("uninstall", "failed");
      await r.call("uninstall", "off", { purge: true });
    },
    "one that does not go quietly": async (r) => {
      hoarder(r, { onShutdown: HOLD, deactivate: new Error("no") });
      await r.boot();
      await r.together(["uninstall", "alpha", { purge: true }], ["uninstall", "alpha"]);
      await r.wait(5_000);
    },
  },

  routes: {
    "each answer, and each refusal": async (r) => {
      r.plugin("alpha", { caps: ["routes"], hooks: { activate: routes((router) => {
        router.get("/hello/:name", (req) => ({ params: req.params, method: req.method }));
        router.post("bare", async () => "posted");
        router.get("/", () => "the root");
        router.put("/throws", () => { throw new Error("the plugin's own"); });
        router.delete("/rejects", async () => { throw new Error("the plugin's own"); });
        router.get("/replies", (_req, reply) => reply.code(201).send({ made: true }));
      }) } });
      r.plugin("bad", { invalid: "bad yaml" });
      r.plugin("blocked", { uses: { nobody: { uses: ["x@1"] } } });
      r.plugin("failed", { hooks: { activate: new Error("no") } });
      r.plugin("future", { found: { incompatible: true, error: "built for another host" } });
      r.plugin("no-server", { manifest: { server: undefined } });
      r.plugin("off");
      r.plugin("slow", { hooks: { activate: HOLD } });
      r.plugin("waits", { caps: ["routes"], hooks: { activate: routes((router) => router.get("/x", () => "x")) } });
      r.config_({ off: { enabled: false } });
      r.open();
      await r.request("GET", "alpha", "hello/you");
      await r.call("load");
      await r.request("GET", "alpha", "hello/you");
      await r.together(["activateShipped"], ["activateAll"]);
      for (const path of ["hello/you", "/hello/you/", "hello", "hello/a%20b", "", "replies"]) await r.request("GET", "alpha", path);
      await r.request("POST", "alpha", "bare");
      await r.request("PATCH", "alpha", "bare");
      await r.request("PUT", "alpha", "throws");
      await r.request("DELETE", "alpha", "rejects");
      for (const id of ["nobody", "bad", "blocked", "failed", "future", "no-server", "off", "slow", "waits"]) await r.request("GET", id, "x");
      await r.answer("slow.activate");
      await r.request("GET", "slow", "x");
      await r.request("GET", "waits", "x");
      await r.call("setEnabled", "alpha", false);
      await r.request("GET", "alpha", "hello/you");
      await r.call("dispose");
      await r.request("GET", "waits", "x");
    },
    "a request under way when the plugin goes": async (r) => {
      r.plugin("alpha", { caps: ["routes"], hooks: { activate: routes((router) => router.get("/slow", () => r.hold("the handler"))) } });
      await r.boot();
      await r.request("GET", "alpha", "slow");
      await r.call("setEnabled", "alpha", false);
      await r.answer("the handler", "done");
    },
  },

  contributions: {
    "what each plugin adds, in whatever state it is": async (r) => {
      const gives = (id: string) => ({
        caps: ["mcp" as const],
        contributes: {
          skills: [{ name: `${id}-skill` } as never],
          instructions: [{ name: `${id}-rule`, path: "/x", text: "do" }],
          personas: [{ name: `${id}-persona`, path: "/x", text: "be" }],
          modes: [{ id: "shared", name: `${id} mode`, pluginId: id } as never, { id: `${id}-own`, name: "own", pluginId: id } as never],
          mcpServers: [{ name: `${id}-server`, pluginId: id, config: { type: "http", url: "http://x" } as never, secrets: [] }],
          warnings: [`${id} has a typo`],
        },
        manifest: { client: `./client/${id}.js` },
      });
      r.plugin("alpha", gives("alpha"));
      r.plugin("beta", { ...gives("beta"), hooks: { activate: new Error("no") } });
      r.plugin("blocked", { ...gives("blocked"), uses: { nobody: { uses: ["x@1"] } } });
      r.plugin("future", { ...gives("future"), found: { incompatible: true, error: "built for another host" } });
      r.plugin("off", gives("off"));
      // Found first and named last.
      r.plugin("zulu", { ...gives("zulu"), builtin: true });
      r.config_({ off: { enabled: false } });
      await r.boot();
      for (const method of ["skills", "instructions", "personas", "modes", "mcpServers"] as const) await r.call(method);
      for (const id of ["alpha", "beta", "blocked", "future", "off", "nobody"]) await r.call("clientRoot", id);
      await r.call("setEnabled", "alpha", false);
      await r.call("setEnabled", "off", true);
    },
    "sign-ins, capabilities it may do without, and tools": async (r) => {
      r.plugin("alpha", {
        caps: ["oauth", "secrets", "tools"], provides: { x: [1, 2] },
        manifest: { oauth: OAUTH, secrets: ["ALPHA_KEY"], optionalCapabilities: ["events", "teleport"] },
        hooks: { activate: (ctx) => void ctx.tools!.register({ name: "hello", description: "Says hello", handler: () => "" } as never) },
      });
      r.plugin("beta", { manifest: { oauth: OAUTH } });
      r.plugin("future", { caps: ["oauth"], manifest: { oauth: OAUTH }, found: { incompatible: true, error: "built for another host" } });
      r.tokens.set("alpha", ["mail"]);
      await r.boot();
      for (const id of ["alpha", "beta", "future", "nobody"]) await r.call("oauthView", id);
      await r.call("setEnabled", "alpha", false);
      await r.call("oauthView", "alpha");
    },
    "a client folder the manifest should not have got away with": async (r) => {
      r.plugin("alpha", { manifest: { client: "./client/index.js" } });
      await r.boot();
      const manifest = r.found.get("alpha")!.manifest!;
      for (const client of ["./index.js", "../other/index.js", "../alpha-too/index.js", "./client/deep/index.js"]) {
        await r.does(`its manifest now says ${client}`, () => {
          manifest.client = client;
          return r.svc.clientRoot("alpha");
        });
      }
    },
  },
};
