/**
 * `ctx.dependencies` and `ctx.provides`: the links between plugins, and the
 * fakes a plugin tested alone gets in place of real ones.
 */
import type {
  PluginCapability,
  MembraneParty,
  PluginDependencyStatus,
  PluginExportFactory,
  PluginLinkCaller,
  PluginMembrane,
} from "@dispatch/shared";
import { PluginRevokedError, openPluginLink, pluginLinkClosedReason } from "@dispatch/shared";
import type { PluginContext } from "../index.js";
import type { TestContextOptions } from "./options.js";

interface TestLink {
  provider: MembraneParty;
  caller: MembraneParty;
  membrane: PluginMembrane;
  api: unknown;
  abort: AbortController;
}

/**
 * The links between plugins, kept the way the host keeps them (server
 * `PluginService`): one per caller and export, opened on first use through
 * shared `openPluginLink`, closed when either side goes down.
 */
export class TestLinkTable {
  private readonly exports = new Map<string, Map<string, PluginExportFactory>>();
  private readonly sealed = new Set<string>();
  private readonly down = new Set<string>();
  private readonly links = new Map<string, TestLink>();
  /** consumer → provider → listeners */
  private readonly lost = new Map<string, Map<string, Set<() => unknown>>>();

  served(provider: string): Map<string, PluginExportFactory> {
    let mine = this.exports.get(provider);
    if (!mine) this.exports.set(provider, (mine = new Map()));
    return mine;
  }
  serve(provider: string, name: string, major: number, factory: unknown): void {
    const use = `${name}@${major}`;
    if (typeof factory !== "function") throw new TypeError(`serve("${name}", ${major}) needs a factory function`);
    if (this.sealed.has(provider)) throw new Error(`serve() is accepted only while activate() runs — ${use} was not served`);
    const mine = this.served(provider);
    if (mine.has(use)) throw new Error(`${use} is already served`);
    mine.set(use, factory as PluginExportFactory);
  }
  seal(provider: string): void {
    this.sealed.add(provider);
  }
  isSealed(provider: string): boolean {
    return this.sealed.has(provider);
  }
  /** A provider whose `activate` threw: what it served before throwing is gone with it. */
  discard(provider: string): void {
    this.exports.delete(provider);
  }
  isDown(provider: string): boolean {
    return this.down.has(provider);
  }
  open(caller: PluginLinkCaller, provider: MembraneParty, use: string): unknown {
    if (this.down.has(provider.id)) return undefined;
    const factory = this.exports.get(provider.id)?.get(use);
    if (!factory) return undefined;
    const key = `${provider.id}\0${caller.id}\0${use}`;
    const open = this.links.get(key);
    if (open && !open.membrane.revoked) return open.api;
    const abort = new AbortController();
    const { api, membrane } = openPluginLink({ provider, caller, export: use, factory, signal: abort.signal });
    this.links.set(key, { provider, caller: { id: caller.id, name: caller.name }, membrane, api, abort });
    return api;
  }
  onLost(consumer: string, provider: string, fn: () => unknown): () => void {
    let byProvider = this.lost.get(consumer);
    if (!byProvider) this.lost.set(consumer, (byProvider = new Map()));
    let fns = byProvider.get(provider);
    if (!fns) byProvider.set(provider, (fns = new Set()));
    fns.add(fn);
    return () => {
      fns.delete(fn);
    };
  }
  /** `provider` is going down: stop handing it out, and tell every consumer still up that asked. */
  async withdraw(provider: string, isUp: (consumer: string) => boolean = () => true): Promise<unknown[]> {
    this.down.add(provider);
    const errors: unknown[] = [];
    for (const [consumer, byProvider] of this.lost) {
      if (consumer === provider || !isUp(consumer)) continue;
      const fns = [...(byProvider.get(provider) ?? [])];
      const results = await Promise.allSettled(fns.map((fn) => Promise.resolve().then(() => fn())));
      for (const r of results) if (r.status === "rejected") errors.push(r.reason);
    }
    return errors;
  }
  /** Close every link `id` is in, as consumer or provider. */
  close(id: string): void {
    this.lost.delete(id);
    for (const [key, link] of this.links) {
      if (link.provider.id !== id && link.caller.id !== id) continue;
      this.links.delete(key);
      const why = pluginLinkClosedReason(link.provider.id === id ? "provider" : "caller", link.provider, link.caller);
      link.membrane.revoke(why);
      link.abort.abort(new PluginRevokedError(link.provider.id, why));
    }
  }
  /** Back up (a test host starting a plugin again is not a thing; a fake dependency coming back is). */
  restore(provider: string): void {
    this.down.delete(provider);
  }
}

/** What {@link createTestHost} binds into a plugin's context in place of the single-plugin fakes. */
export interface HostBinding {
  links: TestLinkTable;
  dependencies?: NonNullable<PluginContext["dependencies"]>;
  provides?: NonNullable<PluginContext["provides"]>;
}
export const HOST_BINDINGS = new WeakMap<TestContextOptions, HostBinding>();

/** The host's refusal for a dependency the manifest does not declare. Returns its declared `uses`. */
export function declaredUses(self: string, declared: ReadonlyMap<string, readonly string[]>, other: string): readonly string[] {
  const uses = declared.get(other);
  if (!uses) throw new Error(`"${self}" does not declare a dependency on "${other}" in its plugin.yaml`);
  return uses;
}

/** The host's refusal for an export the manifest does not list under `uses`. */
export function checkUse(self: string, uses: readonly string[], other: string, use: string): void {
  if (!uses.includes(use)) throw new Error(`"${self}" does not list ${use} under dependencies.${other}.uses in its plugin.yaml`);
}

/** `ctx.dependencies` for one plugin under test, over fake providers built from `opts.dependencies`. */
export function fakeDependencies(
  opts: TestContextOptions,
  id: string,
  capabilities: PluginCapability[],
  links: TestLinkTable,
): NonNullable<PluginContext["dependencies"]> {
  const self: PluginLinkCaller = { id, name: opts.name ?? id, version: opts.version ?? "0.0.0", capabilities };
  const optional = new Set(opts.optionalDependencies ?? []);
  const declared = new Map<string, string[]>();
  for (const [other, byName] of Object.entries(opts.dependencies ?? {})) {
    const uses: string[] = [];
    for (const [name, byMajor] of Object.entries(byName)) {
      for (const [major, value] of Object.entries(byMajor)) {
        uses.push(`${name}@${major}`);
        if (value === null || value === undefined) continue;
        links.serve(other, name, Number(major), typeof value === "function" ? value : () => value);
      }
    }
    // A fake provider is already up: its `activate` is over, nothing more is served.
    links.seal(other);
    declared.set(other, uses);
  }
  return {
    get: <T = unknown>(other: string, name: string, major: number): T | undefined => {
      const use = `${name}@${major}`;
      checkUse(id, declaredUses(id, declared, other), other, use);
      return links.open(self, { id: other, name: other }, use) as T | undefined;
    },
    state: (other): PluginDependencyStatus => {
      const uses = [...declaredUses(id, declared, other)];
      const base = { id: other, uses, optional: optional.has(other) };
      if (links.isDown(other)) return { ...base, state: "disabled", detail: `${other} is switched off` };
      const missing = uses.filter((u) => !links.served(other).has(u));
      if (missing.length === uses.length) return { ...base, state: "missing", detail: `${other} is not installed` };
      if (missing.length) return { ...base, state: "not-served", detail: `${other} did not serve ${missing.join(", ")}` };
      return { ...base, state: "ok", detail: "" };
    },
    onLost: (other, fn) => {
      declaredUses(id, declared, other);
      if (typeof fn !== "function") throw new TypeError("onLost needs a function");
      return links.onLost(id, other, fn);
    },
  };
}

/** `ctx.provides` for one plugin under test: `serve` checked against `opts.provides`, collected in `t.served`. */
export function fakeProvides(opts: TestContextOptions, id: string, links: TestLinkTable): NonNullable<PluginContext["provides"]> {
  const provided = opts.provides ?? {};
  return {
    serve: (name, major, factory) => {
      if (!provided[name]?.includes(major)) throw new Error(`"${id}" does not declare provides.${name}: [${major}] in its plugin.yaml`);
      links.serve(id, name, major, factory);
    },
    dependents: () => (opts.dependents ?? []).map((d) => ({ ...d, uses: [...d.uses] })),
  };
}
