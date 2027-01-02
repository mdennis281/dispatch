/**
 * Test-only: what happens in each recording of `service-recording.test.ts`, for
 * a plugin's life: found, started, linked to others, stopped.
 * `service-recording.owner-stories.testkit.ts` has what the owner does to it.
 *
 * A story goes one step at a time, and each step settles before the next. Two
 * calls that must overlap are therefore started `together`, or one is held back
 * (`HOLD`) while the other runs.
 */
import type { PluginCaller, PluginExportFactory, PluginProcess } from "@dispatch/shared";
import type { ServerPluginContext } from "./context.js";
import { HOLD, type PluginSpec, type Rig, type Story } from "./service-recording.testkit.js";

const throws = (message: string) => (): never => {
  throw new Error(message);
};

/** Serve each `name@major` with an empty API, or with what is given. */
export function serving(uses: Record<string, PluginExportFactory>): (ctx: ServerPluginContext) => void {
  return (ctx) => {
    for (const [use, factory] of Object.entries(uses)) {
      const [name, major] = use.split("@");
      ctx.provides!.serve(name!, Number(major), factory);
    }
  };
}
export const EMPTY = () => ({});

/** Each hook, none of which does anything but be on the tape. */
export const quiet = { deactivate: () => {}, onShutdown: () => {}, reconcile: () => {} };

/** A process a plugin declares in its processes file. */
export const declares = (...processes: PluginProcess[]): PluginSpec => ({ caps: ["process"], contributes: { processes } });

const backend = (id: string, dispose?: () => unknown): never => ({ id, label: id, shell: "bash", spawn: () => {}, dispose }) as never;

/** `zeta` needs `machines@1` of `base`, which sorts after `alpha`, which can do without it. */
function family(r: Rig, over: { base?: PluginSpec; alpha?: PluginSpec; zeta?: PluginSpec } = {}): void {
  // Says when the link to each caller ends, which is not before that plugin's teardown is over.
  const machines: PluginExportFactory = (caller) => {
    r.watch(`base's caller ${caller.id}`, caller.signal as AbortSignal);
    return { list: () => ["m1"] };
  };
  r.plugin("base", {
    provides: { machines: [1, 2], logs: [1] }, ...over.base,
    hooks: { ...quiet, activate: serving({ "machines@1": machines, "machines@2": EMPTY, "logs@1": EMPTY }), ...over.base?.hooks },
  });
  r.plugin("alpha", { uses: { base: { uses: ["machines@1", "logs@1"], optional: true } }, ...over.alpha, hooks: { ...quiet, ...over.alpha?.hooks } });
  r.plugin("zeta", { uses: { base: { uses: ["machines@1"], version: ">=1" } }, ...over.zeta, hooks: { ...quiet, ...over.zeta?.hooks } });
}

export const STORIES: Record<string, Record<string, Story>> = {
  boot: {
    "one of every kind": async (r) => {
      r.plugin("alpha", { caps: ["events", "routes", "kv"], hooks: quiet });
      r.plugin("bad", { invalid: "plugin.yaml is not valid YAML: oops" });
      r.plugin("client-only", { manifest: { server: undefined, client: "./client/main.js", description: "Only a client" } });
      r.plugin("future", { manifest: { dispatch: ">=99" }, found: { incompatible: true, error: "built for another host" } });
      r.plugin("off", { hooks: quiet });
      r.config_({ off: { enabled: false, settings: { kept: 1 } }, alpha: { settings: { greeting: "hi" } } });
      await r.boot();
      await r.call("list");
      await r.call("get", "alpha");
      await r.call("get", "nobody");
      await r.call("instance");
      await r.call("dependencyNodes");
      await r.call("whenReconciled", "alpha");
      await r.call("activationSettled");
    },
    "built-in plugins come up first": async (r) => {
      r.plugin("codex", { builtin: true, caps: ["providers"], hooks: quiet });
      r.plugin("goose", { builtin: true, hooks: quiet, manifest: { server: "./server/main.js" } });
      // Its process has to wait for the runner, and with it whoever needs it.
      r.plugin("helper", { builtin: true, ...declares({ id: "worker", command: "node", autostart: true }), provides: { x: [1] }, hooks: { ...quiet, activate: serving({ "x@1": EMPTY }) } });
      r.plugin("leans", { builtin: true, uses: { helper: { uses: ["x@1"] } } });
      r.plugin("unbuilt", { builtin: true, manifest: { server: "./server/main.js" } });
      r.plugin("resting", { builtin: true, hooks: quiet });
      r.plugin("alpha", { hooks: quiet });
      r.config_({ resting: { enabled: false } });
      r.missing.add("<root>/app/plugins/goose/server/main.js").add("<root>/app/plugins/unbuilt/server/main.js").add("<root>/app/plugins/unbuilt/src/main.ts");
      await r.boot();
    },
    "an installed copy of a built-in plugin is ignored": async (r) => {
      r.plugin("codex", { builtin: "copied", hooks: quiet });
      await r.boot();
    },
    "no built-in plugins at all": async (r) => {
      r.plugin("codex", { builtin: true });
      r.plugin("alpha");
      await r.boot({ noShipped: true });
    },
    "the plugin folders cannot be read": async (r) => {
      r.plugin("alpha");
      r.brokenDiscovery = new Error("EIO");
      r.open();
      await r.together(["activationSettled"], ["load"]);
      await r.call("activateAll");
    },
    "a chat waits only for plugins that could bring its provider or terminal": async (r) => {
      r.plugin("a-provider", { caps: ["providers"], hooks: { activate: HOLD } });
      r.plugin("b-terminal", { caps: ["terminals"], hooks: { activate: HOLD } });
      r.plugin("c-other", { hooks: { activate: HOLD } });
      r.open();
      await r.call("activationSettled");
      await r.call("load");
      await r.together(["activateShipped"], ["activateAll"]);
      await r.answer("a-provider.activate");
      await r.answer("b-terminal.activate");
      await r.answer("c-other.activate");
    },
    "nobody waits when no plugin could bring one": async (r) => {
      r.plugin("alpha");
      r.plugin("gone", { caps: ["providers"], uses: { nobody: { uses: ["x@1"] } } });
      r.open();
      await r.together(["activationSettled"], ["load"]);
    },
    "a chat waits no longer than for the built-in provider": async (r) => {
      r.plugin("codex", { builtin: true, caps: ["providers"] });
      r.plugin("alpha", { hooks: { activate: HOLD } });
      r.open();
      await r.call("load");
      await r.call("activationSettled");
      await r.call("activateShipped");
      await r.call("activateAll");
    },
    "a chat still waits when the host goes away, and nothing starts after that": async (r) => {
      r.plugin("codex", { builtin: true, hooks: quiet });
      r.plugin("alpha", { caps: ["providers"], hooks: quiet });
      r.open();
      await r.call("load");
      await r.call("activationSettled");
      await r.call("dispose");
      await r.call("activateShipped");
      await r.call("activateAll");
    },
    "started twice": async (r) => {
      r.plugin("alpha", { hooks: { activate: HOLD } });
      r.open();
      await r.call("load");
      await r.together(["activateAll"], ["activateAll"]);
      await r.answer("alpha.activate");
      await r.call("activateAll");
    },
    "the host goes away while a plugin is coming up": async (r) => {
      r.plugin("alpha", { caps: ["routes", "events", "terminals"], hooks: { ...quiet, activate: (ctx) => {
        ctx.bus!.subscribe(() => {});
        ctx.terminals!.registerBackend(backend("alpha/box"));
        return r.hold("alpha comes up");
      } }, contributes: declares({ id: "worker", command: "node", autostart: true }).contributes });
      r.plugin("beta");
      r.open();
      await r.call("load");
      await r.call("activateAll");
      await r.call("dispose");
      await r.answer("alpha comes up");
      await r.call("activateShipped");
    },
    "and while one that uses a running plugin is coming up": async (r) => {
      family(r, { base: { hooks: { deactivate: HOLD } }, zeta: { hooks: { ...quiet, activate: (ctx) => {
        ctx.dependencies!.get("base", "machines", 1);
        ctx.dependencies!.onLost("base", () => ctx.log.info("lost base while coming up"));
        return r.hold("zeta comes up");
      } } } });
      r.open();
      await r.call("load");
      await r.call("activateAll");
      await r.call("dispose");
      await r.answer("zeta comes up");
      await r.answer("base.deactivate");
    },
    "it is told to stop while a plugin is coming up, which is then switched off": async (r) => {
      r.plugin("alpha", { hooks: { ...quiet, activate: HOLD } });
      r.open();
      await r.call("load");
      await r.call("activateAll");
      await r.call("shutdown", "restart");
      await r.answer("alpha.activate");
      await r.call("setEnabled", "alpha", false);
    },
    "and while it is being imported": async (r) => {
      r.plugin("alpha", { importing: HOLD });
      r.open();
      await r.call("load");
      await r.together(["activateAll"], ["dispose"]);
      await r.answer("import of alpha");
    },
    "a restart on the same files": async (r) => {
      r.plugin("alpha", { caps: ["events"], hooks: { ...quiet, activate: (ctx) => void ctx.bus!.on("notice", () => {}) } });
      r.plugin("beta");
      await r.boot();
      await r.call("shutdown", "restart");
      await r.call("dispose");
      await r.boot();
      // Read once more, one of them gone: what is there now is waiting, but nothing is starting it.
      r.disk.delete("beta");
      await r.call("load");
      await r.call("setEnabled", "alpha", false);
    },
  },

  activation: {
    "every way a module can export itself": async (r) => {
      r.plugin("a", { exports: "named", hooks: quiet });
      r.plugin("b", { exports: "default", hooks: quiet });
      r.plugin("c", { exports: "plugin", hooks: quiet });
      r.plugin("d", { exports: "nothing", hooks: quiet });
      await r.boot();
    },
    "it throws, rejects, or cannot be imported": async (r) => {
      r.plugin("a", { hooks: { ...quiet, activate: throws("thrown") } });
      r.plugin("b", { hooks: { ...quiet, activate: new Error("rejected") } });
      r.plugin("c", { hooks: quiet, importing: new Error("SyntaxError: Unexpected token") });
      r.plugin("d", { hooks: { activate: () => { throw "not an error"; } } });
      r.plugin("e", { hooks: quiet });
      await r.boot();
    },
    "it is slow to start": async (r) => {
      r.plugin("alpha", { caps: ["events", "terminals"], provides: { x: [1] }, hooks: { ...quiet, activate: (ctx) => {
        ctx.bus!.on("notice", () => {});
        return r.hold("alpha comes up").then(() => {
          ctx.terminals!.registerBackend(backend("alpha/late"));
          try {
            ctx.provides!.serve("x", 1, EMPTY);
          } catch (err) {
            ctx.log.info((err as Error).message);
          }
        });
      } } });
      r.plugin("beta", { hooks: quiet });
      await r.boot();
      await r.wait(29_999);
      await r.wait(1);
      await r.answer("alpha comes up");
    },
    "it is slow to import": async (r) => {
      r.plugin("alpha", { importing: HOLD });
      r.plugin("beta");
      await r.boot({ activateBudgetMs: 1500 });
      await r.wait(1500);
      await r.answer("import of alpha");
    },
    "what it registered before it threw is taken back": async (r) => {
      r.plugin("alpha", {
        caps: ["events", "routes", "terminals", "process", "providers", "tools"],
        contributes: { processes: [{ id: "worker", command: "node", autostart: true }] },
        hooks: { ...quiet, activate: (ctx) => {
          ctx.bus!.on("notice", () => {});
          ctx.routes!((router) => router.get("/x", () => "x"));
          ctx.terminals!.registerBackend(backend("alpha/box", () => r.hold("the box closes")));
          ctx.providers!.register({ kind: "alpha" } as never, { id: "alpha" } as never);
          ctx.tools!.register({ name: "hello", description: "Says hello", handler: () => "" } as never);
          throw new Error("too late");
        } },
      });
      await r.boot();
      await r.request("GET", "alpha", "x");
      await r.answer("the box closes");
    },
    "and the link it had opened is closed": async (r) => {
      family(r, { zeta: { hooks: { ...quiet, activate: (ctx) => {
        ctx.dependencies!.get("base", "machines", 1);
        throw new Error("too late");
      } } } });
      await r.boot();
    },
    "what it says, and what it can do with its settings": async (r) => {
      r.plugin("alpha", { hooks: quiet });
      r.config_({ alpha: { settings: { a: 1 } } });
      await r.boot();
      const { log, settings, emit } = r.ctx.alpha!;
      await r.does("alpha logs", () => {
        log.info("info");
        log.warn("careful");
        log.error("bad", new Error("why"));
        log.error("bad, no reason");
      });
      await r.does("alpha emits", () => emit({ hello: 1 }, "c1"));
      let off: () => void = () => {};
      await r.does("alpha listens for its settings", () => void (off = settings.onChange((next) => void log.info(`now ${JSON.stringify(next)}`)) as () => void));
      await r.does("alpha sets b", () => settings.set!({ b: 2, a: null }));
      await r.does("alpha reads", () => settings.get());
      await r.does("alpha stops listening", () => off());
      await r.does("alpha sets c", () => settings.set!({ c: 3 }));
    },
    "words that decide how a line is logged": async (r) => {
      r.plugin("alpha");
      await r.boot();
      for (const word of ["warning", "failed", "blocked", "stopped", "overran", "ignored", "error", "errors", "all good"]) {
        await r.does(`alpha says ${word}`, () => r.ctx.alpha!.log.info(word));
      }
    },
    "with a log and a fault box of its own": async (r) => {
      r.plugin("alpha", { provides: { x: [1] }, hooks: { ...quiet, activate: new Error("no") } });
      r.plugin("beta", { uses: { alpha: { uses: ["x@1"] } } });
      r.plugin("gamma");
      const said: string[] = [];
      await r.boot({ log: (line) => void said.push(line), fault: (kind, err) => void said.push(`${kind}: ${String(err)}`) });
      await r.does("what was said", () => said);
    },
  },

  reconcile: {
    "it is told of every chat, then its failed cleanups are run again": async (r) => {
      r.plugin("alpha", { hooks: { reconcile: HOLD } });
      r.plugin("beta", { hooks: {} });
      r.cleanups.set("alpha", 2).set("beta", 1);
      await r.boot();
      await r.together(["whenReconciled", "alpha"], ["whenReconciled", "nobody"]);
      await r.answer("alpha.reconcile");
    },
    "the host says which chats": async (r) => {
      r.plugin("alpha", { hooks: { reconcile: () => {} } });
      await r.boot({ liveChats: () => r.op("liveChats()", "liveChats", () => [{ id: "c1", projectId: "p1", terminalBackend: "alpha/box" }] as never), reconcileBudgetMs: 5000 });
    },
    "it takes too long": async (r) => {
      r.plugin("alpha", { hooks: { reconcile: HOLD } });
      await r.boot();
      await r.wait(119_999);
      await r.wait(1);
      await r.answer("alpha.reconcile");
    },
    "it throws": async (r) => {
      r.plugin("alpha", { hooks: { reconcile: throws("thrown") } });
      r.plugin("beta", { hooks: { reconcile: new Error("rejected") } });
      await r.boot();
    },
    "it goes down while the chats are being read": async (r) => {
      r.plugin("alpha", { hooks: quiet });
      await r.boot({ liveChats: () => r.hold("the chats") });
      await r.call("setEnabled", "alpha", false);
      await r.answer("the chats", []);
    },
    "it goes down in the middle": async (r) => {
      r.plugin("alpha", { hooks: { ...quiet, reconcile: HOLD } });
      await r.boot();
      await r.call("setEnabled", "alpha", false);
      await r.answer("alpha.reconcile", new Error("cut short"));
      await r.call("whenReconciled", "alpha");
    },
    "the host stops in the middle": async (r) => {
      r.plugin("alpha", { hooks: { ...quiet, reconcile: HOLD } });
      await r.boot();
      await r.call("shutdown", "restart");
      await r.answer("alpha.reconcile", new Error("cut short"));
    },
    "the host goes away in the middle, and waits for something else": async (r) => {
      r.plugin("alpha", { hooks: { ...quiet, reconcile: HOLD, onShutdown: HOLD } });
      await r.boot();
      await r.call("dispose");
      await r.answer("alpha.reconcile", new Error("cut short"));
      await r.answer("alpha.onShutdown");
    },
    "the owner tries the cleanups again, or forgets them": async (r) => {
      r.plugin("alpha");
      await r.boot();
      r.cleanups.set("alpha", 3);
      await r.call("retryCleanups", "alpha");
      r.cleanups.set("alpha", 1);
      await r.call("discardCleanups", "alpha");
      await r.call("retryCleanups", "nobody");
      await r.call("discardCleanups", "nobody");
    },
  },

  processes: {
    "started with the plugin, stopped with it": async (r) => {
      const { contributes } = declares(
        { id: "web", name: "Web", command: "node", args: ["web.js", "--port", "{port}"], env: { MODE: "x" }, cwd: "sub", ports: [5001], autostart: true, url: "http://localhost:{port}" },
        { id: "device", command: "device", ports: [5002], singleton: true, autostart: true },
        { id: "later", command: "later" },
      );
      r.plugin("alpha", { caps: ["process", "runner"], contributes, hooks: { ...quiet, activate: async (ctx) => ctx.log.info(JSON.stringify(await ctx.processes?.list())) } });
      r.busyPorts.add(5002);
      await r.boot();
      await r.does("alpha starts later", () => r.ctx.alpha!.processes!.start("later"));
      await r.does("alpha stops web", () => r.ctx.alpha!.processes!.stop("web"));
      await r.does("alpha starts nothing", () => r.ctx.alpha!.processes!.start("nothing"));
      await r.does("alpha asks who runs", () => r.ctx.alpha!.runner!.list());
      await r.does("alpha asks for the ports", () => r.ctx.alpha!.runner!.reservedPorts());
      await r.call("setEnabled", "alpha", false);
    },
    "of a plugin with no server half": async (r) => {
      r.plugin("alpha", { ...declares({ id: "web", command: "node", autostart: true }), manifest: { server: undefined } });
      await r.boot();
      await r.call("setEnabled", "alpha", false);
    },
    "of a plugin that is switched off": async (r) => {
      r.plugin("alpha", declares({ id: "web", command: "node", autostart: true, ports: [5001] }));
      r.plugin("beta", { caps: ["runner"] });
      r.config_({ alpha: { enabled: false } });
      await r.boot();
      await r.does("beta asks for the ports", () => r.ctx.beta!.runner!.reservedPorts());
    },
    "on a host that does not name its own ports": async (r) => {
      r.plugin("beta", { caps: ["runner"] });
      await r.boot({ noPorts: true });
      await r.does("beta asks for the ports", () => r.ctx.beta!.runner!.reservedPorts());
    },
  },

  links: {
    "a plugin starts after the one it uses, whatever their names": async (r) => {
      family(r);
      r.plugin("middle", { uses: { zeta: { uses: ["x@1"], optional: true } } });
      await r.boot();
      await r.does("base asks who uses it", () => r.ctx.base!.provides!.dependents());
      await r.does("alpha asks where base stands", () => r.ctx.alpha!.dependencies!.state("base"));
      await r.does("alpha asks about a plugin it never named", () => r.ctx.alpha!.dependencies!.state("zeta"));
      await r.does("alpha scribbles on the answer", () => void r.ctx.alpha!.dependencies!.state("base")!.uses.push("x@9"));
      await r.does("base scribbles on its answer", () => void r.ctx.base!.provides!.dependents()[0]!.uses.push("x@9"));
      await r.does("base asks again", () => r.ctx.base!.provides!.dependents());
    },
    "every reason a plugin is kept from starting": async (r) => {
      r.plugin("broken", { provides: { x: [1] }, hooks: { activate: new Error("no") } });
      r.plugin("off", { provides: { x: [1] } });
      // Up and serving, so its version is all that is wrong with it.
      r.plugin("old", { provides: { x: [1] }, hooks: { activate: serving({ "x@1": EMPTY }) } });
      r.plugin("future", { provides: { x: [1] }, found: { incompatible: true, error: "built for another host" } });
      r.plugin("no-server", { provides: { x: [1] }, manifest: { server: undefined } });
      r.plugin("unserved", { provides: { x: [1] } });
      r.plugin("unread", { invalid: "bad yaml" });
      for (const id of ["broken", "off", "old", "unserved", "unread", "future", "no-server", "nobody"]) {
        const use = { uses: ["x@1"], ...(id === "old" ? { version: ">=2" } : {}) };
        r.plugin(`needs-${id}`, { uses: { [id]: use }, hooks: quiet });
        r.plugin(`likes-${id}`, { uses: { [id]: { ...use, optional: true } } });
      }
      r.plugin("needs-other", { uses: { old: { uses: ["y@1"] } } });
      r.plugin("needs-blocked", { uses: { "needs-nobody": { uses: ["x@1"] } } });
      r.plugin("ring-a", { uses: { "ring-b": { uses: ["x@1"] } }, provides: { x: [1] } });
      r.plugin("ring-b", { uses: { "ring-a": { uses: ["x@1"] } }, provides: { x: [1] } });
      r.plugin("off-too", { uses: { nobody: { uses: ["x@1"] } } });
      r.config_({ off: { enabled: false }, "off-too": { enabled: false } });
      await r.boot();
      await r.does("a blocked plugin's provider asks who uses it", () => r.ctx.unserved!.provides!.dependents());
      for (const id of ["unserved", "old", "broken", "nobody"]) {
        await r.does(`one that can do without ${id} asks for it all the same`, () => r.ctx[`likes-${id}`]!.dependencies!.get(id, "x", 1));
      }
      await r.call("setEnabled", "ring-a", false);
    },
    "a plugin that uses another": async (r) => {
      const heard: string[] = [];
      const machines = (caller: PluginCaller) => {
        heard.push(JSON.stringify({ ...caller, signal: undefined }));
        r.watch(`base's caller ${caller.id}`, caller.signal as AbortSignal);
        return {
          list: () => ["m1"],
          fail: throws("no such machine"),
          later: () => r.hold("a machine"),
          open: () => ({ send: (s: string) => `sent ${s}` }),
        };
      };
      family(r, { base: { hooks: { activate: serving({ "machines@1": machines, "machines@2": throws("factory"), "logs@1": () => "not an object" as never }) } }, zeta: { caps: ["kv"], manifest: { optionalCapabilities: ["events", "teleport"] } } });
      await r.boot();
      const use = (id: string, use = "machines", major = 1) => r.ctx[id]!.dependencies!.get<Record<string, () => unknown>>("base", use, major);
      await r.does("zeta gets it", () => Object.keys(use("zeta") ?? {}));
      await r.does("zeta gets the same one again", () => use("zeta") === use("zeta"));
      await r.does("alpha gets its own", () => use("alpha") === use("zeta"));
      await r.does("who base was told of", () => heard);
      await r.does("zeta lists", () => use("zeta")!.list!());
      await r.does("zeta fails", () => use("zeta")!.fail!());
      const [api, handle] = [use("zeta")!, use("zeta")!.open!() as { send(s: string): string }];
      await r.does("zeta sends", () => handle.send("a"));
      await r.does("zeta asks for what it did not list", () => use("zeta", "machines", 2));
      await r.does("zeta asks a plugin it did not name", () => r.ctx.zeta!.dependencies!.get("alpha", "x", 1));
      await r.does("alpha gets one that is not an object", () => use("alpha", "logs"));
      await r.does("zeta waits for a machine", () => api.later!());
      await r.call("setEnabled", "zeta", false);
      await r.answer("a machine", "m2");
      await r.does("zeta lists after it is down", () => api.list!());
      await r.does("zeta sends after it is down", () => handle.send("b"));
      await r.does("zeta gets it after it is down", () => use("zeta"));
      await r.does("zeta listens after it is down", () => typeof r.ctx.zeta!.dependencies!.onLost("base", () => {}));
      await r.does("alpha still has its own", () => use("alpha")!.list!());
    },
    "what cannot be served": async (r) => {
      const tries = (ctx: ServerPluginContext, name: string, major: number, factory: unknown): void => {
        try {
          ctx.provides!.serve(name, major, factory as never);
          ctx.log.info(`served ${name}@${major}`);
        } catch (err) {
          ctx.log.info(`${(err as Error).name}: ${(err as Error).message}`);
        }
      };
      r.plugin("base", { provides: { machines: [1] }, hooks: { activate: (ctx) => {
        tries(ctx, "machines", 1, EMPTY);
        tries(ctx, "machines", 1, EMPTY);
        tries(ctx, "machines", 3, EMPTY);
        tries(ctx, "logs", 1, EMPTY);
        tries(ctx, "machines", 1, "not a function");
      } } });
      await r.boot();
      await r.does("base serves once it is up", () => tries(r.ctx.base!, "machines", 1, EMPTY));
    },
    "the plugin the others use is switched off": async (r) => {
      const lost: Array<() => void> = [];
      family(r, {
        base: { hooks: { ...quiet, onShutdown: HOLD } },
        alpha: { hooks: { activate: (ctx) => {
          lost.push(ctx.dependencies!.onLost("base", () => ctx.log.info(`lost base, it is ${ctx.dependencies!.state("base")?.state} and ${ctx.dependencies!.get("base", "machines", 1) ? "there" : "gone"}`)));
          ctx.dependencies!.onLost("base", throws("cannot do without"));
          ctx.dependencies!.onLost("base", () => r.hold("alpha lets go"));
          lost.push(ctx.dependencies!.onLost("base", () => ctx.log.info("never told")));
          ctx.dependencies!.get("base", "machines", 1);
        } } },
      });
      r.plugin("top", { uses: { zeta: { uses: ["x@1"] } }, hooks: quiet });
      r.disk.get("zeta")!.provides = { x: [1] };
      r.disk.get("zeta")!.hooks = { ...quiet, activate: serving({ "x@1": EMPTY }) };
      await r.boot();
      await r.does("alpha stops one listener", () => lost[1]!());
      await r.does("alpha listens with nothing", () => r.ctx.alpha!.dependencies!.onLost("base", undefined as never));
      await r.does("alpha listens for a plugin it never named", () => r.ctx.alpha!.dependencies!.onLost("zeta", () => {}));
      await r.call("setEnabled", "base", false);
      await r.answer("alpha lets go");
      await r.answer("base.onShutdown");
      await r.does("alpha asks where base stands", () => r.ctx.alpha!.dependencies!.state("base"));
      await r.call("setEnabled", "base", true);
      await r.call("setEnabled", "zeta", false);
    },
    "one that goes down with another is not handed out any more, though its own switch is on": async (r) => {
      r.plugin("base", { provides: { x: [1] }, hooks: { activate: serving({ "x@1": EMPTY }) } });
      r.plugin("mid", { uses: { base: { uses: ["x@1"] } }, provides: { x: [1] }, hooks: { activate: serving({ "x@1": EMPTY }) } });
      r.plugin("top", { uses: { mid: { uses: ["x@1"], optional: true } }, hooks: {
        activate: (ctx) => void ctx.dependencies!.onLost("mid", () => ctx.log.info(`mid is ${ctx.dependencies!.get("mid", "x", 1) ? "there" : "gone"}`)),
      } });
      await r.boot();
      await r.call("setEnabled", "base", false);
    },
    "one that never lets go": async (r) => {
      family(r, { alpha: { hooks: { activate: (ctx) => void ctx.dependencies!.onLost("base", () => r.hold("alpha lets go")) } } });
      await r.boot();
      await r.call("setEnabled", "base", false);
      await r.wait(9_999);
      await r.wait(1);
    },
    "what a plugin takes down with it is over before the next one goes": async (r) => {
      family(r, { zeta: { caps: ["terminals", "routes"], hooks: { ...quiet, activate: (ctx) => {
        ctx.routes!((router) => router.get("/x", () => "x"));
        const api = ctx.dependencies!.get<{ list(): string[] }>("base", "machines", 1)!;
        const machines = () => {
          try {
            return api.list().join();
          } catch (err) {
            return (err as Error).message;
          }
        };
        ctx.terminals!.registerBackend(backend("zeta/box", () => r.hold("the box closes").then(() => ctx.log.info(`the box is closed, and base says ${machines()}`))));
      } } } });
      await r.boot();
      await r.call("setEnabled", "base", false);
      await r.request("GET", "zeta", "x");
      await r.answer("the box closes");
    },
    "and when it never is, the next one waits only so long": async (r) => {
      family(r, { zeta: { caps: ["terminals"], hooks: { ...quiet, activate: (ctx) => ctx.terminals!.registerBackend(backend("zeta/box", () => r.hold("the box closes"))) } } });
      await r.boot();
      await r.call("setEnabled", "base", false);
      await r.wait(10_000);
    },
  },

  "a call fails": {
    "the settings at boot: built-in plugins run, installed ones do not": async (r) => {
      r.plugin("codex", { builtin: true }).plugin("alpha").breaks("store.settingsOrNull");
      await r.boot();
    },
    "the plugin folders at boot": async (r) => {
      r.plugin("codex", { builtin: true }).plugin("alpha").breaks("discoverPluginsAt", "discoverPlugins");
      await r.boot();
    },
    "reading what a plugin contributes": async (r) => {
      r.plugin("alpha", { contributes: { warnings: ["never seen"] } }).breaks("readPluginContributions");
      await r.boot();
    },
    "the list of chats, and running the cleanups again": async (r) => {
      r.plugin("alpha", { hooks: quiet }).breaks("store.listChats", "cleanups.retry");
      await r.boot();
      await r.call("retryCleanups", "alpha");
      r.breaks("cleanups.retry");
      await r.call("retryCleanups", "alpha");
      r.breaks("cleanups.dropPlugin");
      await r.call("discardCleanups", "alpha");
      r.breaks("cleanups.summary");
      await r.call("list");
    },
    "starting a process, and stopping it": async (r) => {
      r.plugin("alpha", { ...declares({ id: "one", command: "one", autostart: true }, { id: "two", command: "two", autostart: true }), hooks: quiet }).breaks("runner.start");
      await r.boot();
      r.breaks("runner.list");
      await r.call("setEnabled", "alpha", false);
    },
    "taking back what it registered": async (r) => {
      r.plugin("alpha", { caps: ["approvals", "events", "terminals"], hooks: { ...quiet, activate: (ctx) => {
        ctx.terminals!.registerBackend(backend("alpha/box"));
        ctx.bus!.subscribe(() => {});
      } } });
      await r.boot();
      r.breaks("approvals.cancelPluginApprovals", "terminals.unregister");
      await r.call("setEnabled", "alpha", false);
    },
    "somebody else's listener, when settings change": async (r) => {
      r.plugin("alpha");
      await r.boot();
      r.breaks("a listener on the bus");
      await r.call("setSettings", "alpha", { a: 1 });
      await r.call("setSettings", "alpha", { a: 1 });
    },
  },

  "going down": {
    "those that use another go first, the rest side by side": async (r) => {
      family(r, { alpha: { hooks: { ...quiet, onShutdown: HOLD } }, zeta: { hooks: { ...quiet, onShutdown: HOLD, activate: (ctx) => void ctx.dependencies!.get("base", "machines", 1) } } });
      r.plugin("lone", { hooks: { ...quiet, onShutdown: HOLD } });
      // `far` reaches base only through `mid`, which has no hook of its own.
      r.plugin("mid", { uses: { base: { uses: ["logs@1"] } }, provides: { x: [1] }, hooks: { activate: serving({ "x@1": EMPTY }) } });
      r.plugin("far", { uses: { mid: { uses: ["x@1"] } }, hooks: { ...quiet, onShutdown: () => r.ctx.far!.log.info(`mid is ${r.ctx.far!.dependencies!.get("mid", "x", 1) ? "there" : "gone"}`) } });
      // Counted last, and stands on nothing but base.
      r.plugin("near", { uses: { base: { uses: ["logs@1"] } }, hooks: quiet });
      // Would put `lone` after somebody, if it ran.
      r.plugin("off", { uses: { lone: { uses: ["x@1"], optional: true } } });
      r.config_({ off: { enabled: false } });
      await r.boot();
      await r.call("shutdown", "restart");
      await r.does("alpha asks for base", () => typeof r.ctx.alpha!.dependencies!.get("base", "machines", 1));
      await r.answer("alpha.onShutdown");
      await r.answer("zeta.onShutdown");
      await r.does("alpha asks for base again", () => typeof r.ctx.alpha!.dependencies!.get("base", "machines", 1));
      await r.answer("lone.onShutdown");
      await r.call("shutdown", "stop");
    },
    "a loop closed by an optional use": async (r) => {
      r.plugin("a", { uses: { b: { uses: ["x@1"], optional: true } }, provides: { x: [1] }, hooks: { ...quiet, activate: (ctx) => {
        serving({ "x@1": EMPTY })(ctx);
        ctx.log.info(`b is ${ctx.dependencies!.get("b", "x", 1) ? "there" : "not there yet"}`);
      } } });
      r.plugin("b", { uses: { a: { uses: ["x@1"] } }, provides: { x: [1] }, hooks: { ...quiet, activate: serving({ "x@1": EMPTY }) } });
      await r.boot();
      await r.call("shutdown", "stop");
      // They have had their hook.
      await r.call("setEnabled", "a", false);
    },
    "hooks that throw, and one that never comes back": async (r) => {
      r.plugin("a", { hooks: { onShutdown: throws("thrown"), deactivate: throws("thrown") } });
      r.plugin("b", { hooks: { onShutdown: new Error("rejected"), deactivate: new Error("rejected") } });
      r.plugin("c", { hooks: { onShutdown: HOLD, deactivate: HOLD } });
      r.plugin("d", { hooks: quiet, uses: { c: { uses: ["x@1"], optional: true } } });
      await r.boot();
      await r.together(["shutdown", "stop"], ["dispose"]);
      await r.wait(4_999);
      await r.wait(1);
      await r.wait(9_999);
      await r.wait(1);
      await r.answer("c.onShutdown");
    },
    "the second wave gets what is left of the time": async (r) => {
      family(r, { base: { hooks: { ...quiet, onShutdown: HOLD } }, alpha: { hooks: { deactivate: HOLD } }, zeta: { hooks: { ...quiet, onShutdown: HOLD } } });
      await r.boot({ shutdownBudgetMs: 3000, deactivateBudgetMs: 500 });
      await r.call("shutdown", "restart");
      await r.wait(2000);
      await r.does("alpha asks for base while zeta is busy", () => typeof r.ctx.alpha!.dependencies!.get("base", "machines", 1));
      await r.answer("zeta.onShutdown");
      await r.does("alpha asks for base once its turn has come", () => typeof r.ctx.alpha!.dependencies!.get("base", "machines", 1));
      await r.wait(1000);
      await r.call("dispose");
      await r.wait(500);
    },
    "or none, when the first took all of it": async (r) => {
      family(r, { zeta: { hooks: { ...quiet, onShutdown: HOLD } } });
      await r.boot();
      await r.call("shutdown", "restart");
      await r.wait(5_000);
      await r.wait(1);
    },
    "nothing is running": async (r) => {
      r.plugin("alpha", { hooks: { ...quiet, activate: new Error("no") } });
      r.open();
      await r.call("shutdown", "stop");
      await r.call("load");
      await r.call("activateAll");
    },
  },
};
