/**
 * One plugin calling another: what `ctx.dependencies` and `ctx.provides` do, the
 * open links between consumers and providers, and cutting them when either goes
 * down.
 */
import {
  grantedPluginCapabilities,
  openPluginLink,
  pluginLinkClosedReason,
  PluginRevokedError,
  type PluginDependencyInfo,
  type PluginDependent,
  type PluginExportFactory,
  type PluginMembrane,
} from "@dispatch/shared";
import type { OwnedResources, PluginContextDeps } from "../context.js";
import { withBudget } from "./budget.js";
import { statusOf, type PluginRecord } from "./record.js";

/** One consumer's link to one export of one provider. */
interface PluginLink {
  provider: string;
  caller: string;
  use: string;
  membrane: PluginMembrane;
  /** The provider's API as the consumer holds it — the same object for every `get` until the link closes. */
  api: unknown;
  /** `caller.signal`. */
  abort: AbortController;
}

export interface PluginLinksDeps {
  records: ReadonlyMap<string, PluginRecord>;
  /** Where each dependency of a plugin stands right now. */
  dependencyInfo: (rec: PluginRecord) => PluginDependencyInfo[];
  /** How long dependents may take over `onLost`. */
  deactivateBudgetMs: number;
  fault: (kind: string, err: unknown) => void;
}

export class PluginLinks {
  /** Open consumer → provider links, by provider, caller and `name@major`. */
  private readonly links = new Map<string, PluginLink>();

  constructor(private readonly deps: PluginLinksDeps) {}

  /**
   * `ctx.dependencies` and `ctx.provides` for one activation of `rec`. Each
   * member checks it belongs to the CURRENT activation, so a context kept
   * past its plugin's teardown opens nothing.
   */
  dependencyBindings(rec: PluginRecord, owned: OwnedResources): Pick<PluginContextDeps, "dependencies" | "provides"> {
    const manifest = rec.manifest!;
    const current = () => rec.owned === owned && !!rec.module;
    const out: Pick<PluginContextDeps, "dependencies" | "provides"> = {};
    const declared = manifest.dependencies ?? {};
    if (Object.keys(declared).length) {
      const spec = (id: string) => {
        if (!Object.hasOwn(declared, id)) {
          throw new Error(`"${rec.id}" does not declare a dependency on "${id}" in its plugin.yaml`);
        }
        return declared[id]!;
      };
      out.dependencies = {
        get: <T>(id: string, name: string, major: number): T | undefined => {
          const use = `${name}@${major}`;
          // The consent card listed these and nothing else.
          if (!spec(id).uses.includes(use)) {
            throw new Error(`"${rec.id}" does not list ${use} under dependencies.${id}.uses in its plugin.yaml`);
          }
          if (!current()) return undefined;
          return this.linkFor(rec, id, use) as T | undefined;
        },
        state: (id) => {
          spec(id);
          const d = this.deps.dependencyInfo(rec).find((x) => x.id === id);
          return d && { ...d, uses: [...d.uses] };
        },
        onLost: (id, fn) => {
          spec(id);
          if (typeof fn !== "function") throw new TypeError("onLost needs a function");
          if (!current()) return () => {};
          const byProvider = (rec.lostListeners ??= new Map());
          const fns = byProvider.get(id) ?? new Set();
          byProvider.set(id, fns);
          fns.add(fn);
          return () => {
            fns.delete(fn);
          };
        },
      };
    }
    const provided = manifest.provides ?? {};
    if (Object.keys(provided).length) {
      out.provides = {
        serve: (name, major, factory) => {
          const use = `${name}@${major}`;
          if (!provided[name]?.includes(major)) {
            throw new Error(`"${rec.id}" does not declare provides.${name}: [${major}] in its plugin.yaml`);
          }
          if (typeof factory !== "function") throw new TypeError(`serve("${name}", ${major}) needs a factory function`);
          if (rec.owned !== owned || rec.phase !== "activating" || rec.exportsSealed) {
            throw new Error(`serve() is accepted only while activate() runs — ${use} was not served`);
          }
          const exports = (rec.exports ??= new Map());
          if (exports.has(use)) throw new Error(`${use} is already served`);
          exports.set(use, factory as PluginExportFactory);
        },
        dependents: () => this.dependentsView(rec.id),
      };
    }
    return out;
  }

  /**
   * The API `provider` serves as `use`, for `caller` — opened on first use
   * and the same object after that, until either side goes down. Undefined
   * whenever it cannot be used RIGHT NOW: judged live, never from the boot
   * picture, so a provider switched off a moment ago is never handed out.
   */
  private linkFor(caller: PluginRecord, providerId: string, use: string): unknown {
    const provider = this.deps.records.get(providerId);
    // Not `shutDown`: a server stop sets that on every plugin before the first
    // hook runs, and a consumer's `onShutdown` — which runs BEFORE its
    // provider's — must still be able to reach it. `withdrawing` is set when
    // the provider's own turn to go down comes.
    if (!provider?.manifest || provider.phase !== "active" || provider.withdrawing) return undefined;
    if (this.deps.dependencyInfo(caller).find((d) => d.id === providerId)?.state !== "ok") return undefined;
    const factory = provider.exports?.get(use);
    if (!factory) return undefined;
    const key = `${providerId}\0${caller.id}\0${use}`;
    const open = this.links.get(key);
    if (open && !open.membrane.revoked) return open.api;
    const abort = new AbortController();
    const { api, membrane } = openPluginLink({
      provider: { id: provider.id, name: provider.manifest.name },
      // From the consumer's VALIDATED manifest and its grant, never from
      // anything the consumer passes: a provider gates on this.
      caller: {
        id: caller.id,
        name: caller.manifest!.name,
        version: caller.manifest!.version,
        capabilities: grantedPluginCapabilities(caller.manifest),
      },
      export: use,
      factory,
      signal: abort.signal,
    });
    const link: PluginLink = { provider: provider.id, caller: caller.id, use, membrane, api, abort };
    this.links.set(key, link);
    return link.api;
  }

  /**
   * Close every link `rec` is in, as consumer or provider: the API's methods
   * start throwing `revoked`, everything else that crossed goes inert, and
   * the provider's `caller.signal` aborts so it can end what it made for
   * that caller. Never undone; a later `get` opens a fresh link if both are
   * up again (they cannot be in this process — there is no hot reload).
   */
  closeLinks(rec: PluginRecord): void {
    rec.lostListeners = undefined;
    const party = (id: string) => ({ id, name: this.deps.records.get(id)?.manifest?.name ?? id });
    for (const [key, link] of this.links) {
      if (link.provider !== rec.id && link.caller !== rec.id) continue;
      this.links.delete(key);
      const why = pluginLinkClosedReason(link.provider === rec.id ? "provider" : "caller", party(link.provider), party(link.caller));
      link.membrane.revoke(why);
      link.abort.abort(new PluginRevokedError(link.provider, why));
    }
  }

  /**
   * `provider` is going down: tell every running plugin that asked
   * (`ctx.dependencies.onLost`), and stop handing it out. Bounded like the
   * rest of a deactivation; a listener that throws or hangs is reported and
   * left behind.
   */
  async notifyLost(provider: PluginRecord): Promise<void> {
    provider.withdrawing = true;
    const calls: Array<Promise<unknown>> = [];
    for (const r of this.deps.records.values()) {
      if (r.id === provider.id || (r.phase !== "active" && r.phase !== "activating")) continue;
      for (const fn of r.lostListeners?.get(provider.id) ?? []) {
        calls.push(
          Promise.resolve()
            .then(() => fn())
            .catch((err: unknown) => this.deps.fault(`plugin "${r.id}" onLost("${provider.id}") failed`, err)),
        );
      }
    }
    if (!calls.length) return;
    await withBudget(Promise.allSettled(calls), this.deps.deactivateBudgetMs, "onLost").catch((err: unknown) => {
      this.deps.fault(`plugin "${provider.id}" dependents' onLost did not finish`, err);
    });
  }

  /** `ctx.provides.dependents()` — installed, any state; an unreadable manifest is listed too, with no `uses`. */
  private dependentsView(id: string): PluginDependent[] {
    return [...this.deps.records.values()]
      .filter((r) => r.id !== id && (!r.manifest || Object.hasOwn(r.manifest.dependencies ?? {}, id)))
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((r) => ({
        id: r.id,
        installed: true as const,
        status: statusOf(r),
        uses: [...(r.manifest?.dependencies?.[id]?.uses ?? [])],
      }));
  }
}
