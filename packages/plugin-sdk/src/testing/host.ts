/**
 * Several plugins that depend on each other, run together in the host's order.
 */
import type {
  PluginCapability,
  PluginModule,
  PluginShutdownReason,
  PluginDependencySpec,
  PluginDependencyStatus,
  PluginStatus,
} from "@dispatch/shared";
import {
  PLUGIN_SHUTDOWN_BUDGET_MS,
  blockedReason,
  liveDependencyState,
  resolvePluginDependencies,
} from "@dispatch/shared";
import type { TestContext } from "./context.js";
import { createTestContext } from "./create-context.js";
import { HOST_BINDINGS, type HostBinding, TestLinkTable, checkUse, declaredUses } from "./links.js";
import type { TestContextOptions } from "./options.js";

/** One plugin under {@link createTestHost}: its manifest's identity and keys, and its real module. */
export interface TestHostPlugin {
  manifest: {
    id: string;
    name?: string;
    version?: string;
    capabilities?: readonly PluginCapability[];
    dependencies?: Record<string, PluginDependencySpec>;
    provides?: Record<string, readonly number[]>;
    /** Default true. A plugin switched off is never activated, as on the host. */
    enabled?: boolean;
  };
  module: PluginModule;
  /** Everything else `createTestContext` takes, for this plugin's context. */
  options?: Omit<
    TestContextOptions,
    "id" | "name" | "version" | "capabilities" | "dependencies" | "optionalDependencies" | "provides" | "dependents"
  >;
}

export interface TestHost {
  /** The activation order the host's resolver chose: each plugin after what it uses, ties by id. */
  readonly order: readonly string[];
  /** Activate every plugin in `order`, as the host's boot does: blocked ones are skipped, a throw is an `error`. */
  start(): Promise<void>;
  /** A plugin's fake context — its `kv`, `routes`, `terminalBackends`… as `createTestContext` gives them. */
  context(id: string): TestContext;
  status(id: string): Extract<PluginStatus, "active" | "error" | "blocked" | "disabled">;
  /** Why it is `blocked` or `error`, in the host's words. */
  reason(id: string): string | undefined;
  /**
   * Switch `id` off as the host does: whatever REQUIRES it goes down first,
   * deepest first, as a `disable`, and ends `blocked`; optional dependents
   * hear `onLost` while it is still up; then it goes down, and only then are
   * its links closed.
   */
  disable(id: string): Promise<void>;
  /** A server stop: `onShutdown("stop")` consumers before providers, then `deactivate` in reverse order, closing links. */
  stop(): Promise<void>;
}

/**
 * Run several REAL plugin modules together, linked as the host links them
 * (docs/plugins.md → "Dependencies"): resolved with the host's own
 * `resolvePluginDependencies`, activated in its order, each `serve` sealed
 * when its `activate` resolves, every `get` through shared `openPluginLink`,
 * and the host's teardown order on `disable` and `stop`. For the contract
 * between a provider and its consumer — remote-host's `machines@1` and
 * proxmox-terminal's forwarder — rather than either alone.
 *
 * Each plugin gets a `createTestContext` of its own, so everything else (its
 * kv, routes, backends) is the single-plugin fake, inspectable through
 * `context(id)`.
 */
export function createTestHost(plugins: readonly TestHostPlugin[]): TestHost {
  const links = new TestLinkTable();
  const byId = new Map(plugins.map((p) => [p.manifest.id, p]));
  type Status = ReturnType<TestHost["status"]>;
  const state = new Map<string, { status: Status; running: boolean; activating: boolean; reason?: string }>();
  for (const p of plugins) {
    state.set(p.manifest.id, { status: p.manifest.enabled === false ? "disabled" : "active", running: false, activating: false });
  }
  const resolution = resolvePluginDependencies(
    plugins.map((p) => ({
      id: p.manifest.id,
      version: p.manifest.version ?? "0.0.0",
      valid: true,
      enabled: p.manifest.enabled !== false,
      ...(p.manifest.dependencies ? { dependencies: p.manifest.dependencies } : {}),
      ...(p.manifest.provides ? { provides: Object.fromEntries(Object.entries(p.manifest.provides).map(([k, v]) => [k, [...v]])) } : {}),
    })),
  );
  const nameOf = (id: string) => byId.get(id)?.manifest.name ?? id;
  const capabilitiesOf = (id: string): PluginCapability[] => [...(byId.get(id)?.manifest.capabilities ?? [])];
  const phaseOf = (id: string) => {
    const s = state.get(id)!;
    if (s.activating) return "activating" as const;
    if (s.running) return "active" as const;
    if (s.status === "error") return "error" as const;
    if (s.status === "blocked") return "blocked" as const;
    return "inactive" as const;
  };
  const live = (consumer: string): PluginDependencyStatus[] =>
    (resolution.dependencies.get(consumer) ?? []).map((d) => {
      const s = state.get(d.id);
      return liveDependencyState(
        d,
        s && { phase: phaseOf(d.id), enabled: s.status !== "disabled", ...(s.reason ? { error: s.reason } : {}) },
        links.isSealed(d.id) ? links.served(d.id) : undefined,
      );
    });

  const contexts = new Map<string, TestContext>();
  for (const p of plugins) {
    const id = p.manifest.id;
    const opts: TestContextOptions = {
      ...p.options,
      id,
      name: nameOf(id),
      version: p.manifest.version ?? "0.0.0",
      capabilities: capabilitiesOf(id),
    };
    const binding: HostBinding = { links };
    const declared = new Map(Object.entries(p.manifest.dependencies ?? {}).map(([k, v]) => [k, v.uses]));
    if (declared.size) {
      binding.dependencies = {
        get: <T = unknown>(other: string, name: string, major: number): T | undefined => {
          const use = `${name}@${major}`;
          checkUse(id, declaredUses(id, declared, other), other, use);
          const me = state.get(id)!;
          if (!me.running && !me.activating) return undefined;
          if (!state.get(other)?.running) return undefined;
          if (live(id).find((d) => d.id === other)?.state !== "ok") return undefined;
          return links.open({ id, name: nameOf(id), version: opts.version!, capabilities: capabilitiesOf(id) }, { id: other, name: nameOf(other) }, use) as
            | T
            | undefined;
        },
        state: (other) => {
          declaredUses(id, declared, other);
          const d = live(id).find((x) => x.id === other);
          return d && { ...d, uses: [...d.uses] };
        },
        onLost: (other, fn) => {
          declaredUses(id, declared, other);
          if (typeof fn !== "function") throw new TypeError("onLost needs a function");
          return links.onLost(id, other, fn);
        },
      };
    }
    const provided = p.manifest.provides ?? {};
    if (Object.keys(provided).length) {
      binding.provides = {
        serve: (name, major, factory) => {
          if (!provided[name]?.includes(major)) throw new Error(`"${id}" does not declare provides.${name}: [${major}] in its plugin.yaml`);
          if (!state.get(id)!.activating) throw new Error(`serve() is accepted only while activate() runs — ${name}@${major} was not served`);
          links.serve(id, name, major, factory);
        },
        dependents: () =>
          plugins
            .filter((q) => q.manifest.id !== id && q.manifest.dependencies && Object.hasOwn(q.manifest.dependencies, id))
            .map((q) => ({
              id: q.manifest.id,
              installed: true as const,
              status: state.get(q.manifest.id)!.status,
              uses: [...q.manifest.dependencies![id]!.uses],
            }))
            .sort((a, b) => a.id.localeCompare(b.id)),
      };
    }
    HOST_BINDINGS.set(opts, binding);
    contexts.set(id, createTestContext(opts));
  }

  const must = (id: string) => {
    const s = state.get(id);
    if (!s) throw new Error(`no plugin "${id}" in this test host — have: ${[...state.keys()].join(", ")}`);
    return s;
  };

  /** One plugin down, the host's way: onLost to whoever still runs, its hook, deactivate, then its links. */
  const down = async (id: string, reason?: PluginShutdownReason): Promise<void> => {
    const s = must(id);
    const mod = byId.get(id)!.module;
    if (s.running) await links.withdraw(id, (consumer) => state.get(consumer)?.running === true);
    if (reason && mod.onShutdown) {
      await mod.onShutdown({ reason, deadline: Date.now() + PLUGIN_SHUTDOWN_BUDGET_MS, signal: new AbortController().signal });
    }
    await mod.deactivate?.();
    links.close(id);
    s.running = false;
  };

  /** Everything that REQUIRES `id`, directly or through another, deepest first. */
  const requiredDependentsOf = (id: string): string[] => {
    const needs = new Set<string>();
    const walk = (provider: string) => {
      for (const p of plugins) {
        const spec = p.manifest.dependencies?.[provider];
        if (!spec || spec.optional || needs.has(p.manifest.id) || p.manifest.id === id) continue;
        needs.add(p.manifest.id);
        walk(p.manifest.id);
      }
    };
    walk(id);
    return [...resolution.order].reverse().filter((x) => needs.has(x));
  };

  return {
    order: resolution.order,
    context: (id) => {
      must(id);
      return contexts.get(id)!;
    },
    status: (id) => must(id).status,
    reason: (id) => must(id).reason,
    start: async () => {
      for (const id of resolution.order) {
        const s = state.get(id)!;
        if (s.status === "disabled" || s.running) continue;
        const early = resolution.blocked.get(id);
        const unmet = early
          ? undefined
          : live(id).find((d) => !d.optional && (d.state !== "ok" || !state.get(d.id)?.running));
        if (early || unmet) {
          s.status = "blocked";
          s.reason = early ?? blockedReason(unmet!.state === "ok" ? { ...unmet!, state: "failed", detail: `${unmet!.id} has not started` } : unmet!);
          continue;
        }
        s.activating = true;
        try {
          await byId.get(id)!.module.activate(contexts.get(id)!.ctx);
          links.seal(id);
          s.running = true;
          s.status = "active";
        } catch (err) {
          s.status = "error";
          s.reason = err instanceof Error ? err.message : String(err);
          links.discard(id);
          links.close(id);
        } finally {
          s.activating = false;
        }
      }
    },
    disable: async (id) => {
      const s = must(id);
      for (const dep of requiredDependentsOf(id)) {
        const d = state.get(dep)!;
        if (d.running) await down(dep, "disable");
        if (d.status !== "disabled") {
          d.status = "blocked";
          d.reason = byId.get(dep)!.manifest.dependencies?.[id]
            ? `needs ${id}, which was switched off`
            : `needs a plugin that needs ${id}, which was switched off`;
        }
      }
      if (s.running) await down(id, "disable");
      s.status = "disabled";
    },
    stop: async () => {
      const running = resolution.order.filter((id) => state.get(id)!.running);
      // Consumers' hooks before their providers', as the host's shutdown waves run them.
      const depth = new Map<string, number>();
      const depthOf = (id: string, seen = new Set<string>()): number => {
        if (depth.has(id)) return depth.get(id)!;
        if (seen.has(id)) return 0;
        seen.add(id);
        let d = 0;
        for (const c of running) if (byId.get(c)!.manifest.dependencies?.[id]) d = Math.max(d, depthOf(c, seen) + 1);
        depth.set(id, d);
        return d;
      };
      const waves: string[][] = [];
      for (const id of running) (waves[depthOf(id)] ??= []).push(id);
      const signal = new AbortController().signal;
      const deadline = Date.now() + PLUGIN_SHUTDOWN_BUDGET_MS;
      for (const wave of waves.filter(Boolean)) {
        // As the host: a wave's plugins stop handing out links when their turn
        // comes, not before — their consumers' hooks ran with them reachable.
        for (const id of wave) void links.withdraw(id, () => false);
        await Promise.all(wave.map((id) => byId.get(id)!.module.onShutdown?.({ reason: "stop", deadline, signal })));
      }
      for (const id of [...running].reverse()) await down(id);
    },
  };
}
