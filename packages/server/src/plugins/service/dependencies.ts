/**
 * Which plugin needs which: the order they start in, what keeps one from
 * starting, and who goes down with whom. Says where things stand and starts or
 * stops nothing; the calls between two plugins are in links.ts.
 */
import {
  blockedReason,
  liveDependencyState,
  resolvePluginDependencies,
  type PluginDependencyInfo,
  type PluginDependencyNode,
  type PluginDependencyResolution,
  type PluginManifest,
} from "@dispatch/shared";
import type { PluginRecord } from "./record.js";

/** A provider that came up serving nothing. */
const NOTHING_SERVED: ReadonlySet<string> = new Set();

export class PluginDependencies {
  /**
   * Every plugin's dependencies, resolved against the others (shared
   * `resolvePluginDependencies`). Recomputed after every change to the set or
   * a toggle, so a row always says where its dependencies stand; the
   * activation ORDER is taken from the one computed at `load()`.
   */
  resolution: PluginDependencyResolution = { order: [], dependencies: new Map(), blocked: new Map(), dependents: new Map() };

  constructor(private readonly records: ReadonlyMap<string, PluginRecord>) {}

  /** Re-resolve every plugin's dependencies against what is installed and switched on now. */
  resolve(): void {
    this.resolution = resolvePluginDependencies([...this.records.values()].map((r) => this.nodeOf(r, r.manifest)));
  }

  private nodeOf(r: PluginRecord, manifest: PluginManifest | undefined): PluginDependencyNode & { name?: string } {
    return {
      id: r.id,
      ...(manifest?.name ? { name: manifest.name } : {}),
      ...(manifest?.version ? { version: manifest.version } : {}),
      valid: !!manifest && !r.incompatible,
      enabled: r.enabled,
      builtin: r.builtin,
      ...(manifest?.dependencies ? { dependencies: manifest.dependencies } : {}),
      ...(manifest?.provides ? { provides: manifest.provides } : {}),
    };
  }

  /**
   * Every installed plugin as the NEXT boot will read it — what an install
   * or update is judged against (inspect/dependencies.ts). The files on disk,
   * not the code still loaded: right after the pane replaces remote-host
   * 0.9.2 with 0.10.0, the proxmox-terminal it installs next needs ">=0.10"
   * and must find 0.10.0, though 0.9.2 runs until the restart.
   */
  dependencyNodes(): Array<PluginDependencyNode & { name?: string }> {
    return [...this.records.values()].map((r) => this.nodeOf(r, r.installedManifest ?? r.manifest));
  }

  /** Ids in the order the next boot starts them in: {@link ordered}, for the files on disk. */
  installedOrder(): string[] {
    return resolvePluginDependencies(this.dependencyNodes()).order;
  }

  /**
   * Running providers with an update on disk that the update of `rec` needs: it requires
   * them, and the version that runs will not do. Installing both is allowed, because an
   * install is judged against the files ({@link dependencyNodes}).
   */
  waitingUpdatesFor(rec: PluginRecord): PluginRecord[] {
    if (!rec.filesReplaced || !rec.installedManifest) return [];
    const nodes = [...this.records.values()].map((r) => this.nodeOf(r, r === rec ? r.installedManifest : r.manifest));
    return (resolvePluginDependencies(nodes).dependencies.get(rec.id) ?? []).flatMap((d) => {
      const provider = this.records.get(d.id);
      return !d.optional && d.state !== "ok" && provider?.phase === "active" && provider.filesReplaced ? [provider] : [];
    });
  }

  /**
   * Records in activation order: each after everything it depends on,
   * required or optional (ties by id), from the resolution. A record the
   * resolution has not seen (installed since boot) goes last, by id.
   */
  ordered(): PluginRecord[] {
    const out: PluginRecord[] = [];
    const seen = new Set<string>();
    for (const id of this.resolution.order) {
      const rec = this.records.get(id);
      if (!rec) continue;
      out.push(rec);
      seen.add(id);
    }
    const rest = [...this.records.values()].filter((r) => !seen.has(r.id)).sort((a, b) => a.id.localeCompare(b.id));
    return [...out, ...rest];
  }

  /** Each declared dependency of `rec`, the resolver's verdict folded with what is actually running. */
  dependencyInfo(rec: PluginRecord): PluginDependencyInfo[] {
    return (this.resolution.dependencies.get(rec.id) ?? []).map((d) => {
      const p = this.records.get(d.id);
      return liveDependencyState(
        d,
        p && { phase: p.phase, enabled: p.enabled, error: p.phase === "error" ? p.activationError : p.blockedReason },
        p?.exportsSealed ? (p.exports ?? NOTHING_SERVED) : undefined,
      );
    });
  }

  /**
   * The first REQUIRED dependency of `rec` that cannot be used right now, or
   * undefined. A provider that is not `active` yet (still pending — only
   * possible for a built-in waiting on `activateAll`) counts as unmet: the
   * consumer is left for a later pass rather than started early.
   */
  unmetDependency(rec: PluginRecord): PluginDependencyInfo | undefined {
    for (const d of this.dependencyInfo(rec)) {
      if (d.optional) continue;
      if (d.state !== "ok") return d;
      if (this.records.get(d.id)?.phase !== "active") return { ...d, state: "failed", detail: `${d.id} has not started` };
    }
    return undefined;
  }

  /** Mark `rec` blocked by `dep` (it was not, or is no longer, activated). */
  block(rec: PluginRecord, dep: PluginDependencyInfo): void {
    rec.phase = "blocked";
    rec.blockedReason = blockedReason(dep);
  }

  /**
   * Installed plugins that need `id` to run — a REQUIRED dependency on it,
   * directly or through another plugin that has one — deepest first, so a
   * cascade takes each one down before what it stands on.
   */
  requiredDependentsOf(id: string): PluginRecord[] {
    return this.onTopOf(id, (dep) => !dep.optional);
  }

  /** The same with those that only use it when it is there. */
  allDependentsOf(id: string): PluginRecord[] {
    return this.onTopOf(id, () => true);
  }

  private onTopOf(id: string, counts: (dep: { optional?: boolean }) => boolean): PluginRecord[] {
    const needs = new Set<string>();
    const walk = (provider: string): void => {
      for (const r of this.records.values()) {
        if (needs.has(r.id) || r.id === id) continue;
        const spec = r.manifest?.dependencies?.[provider];
        if (!spec || !counts(spec)) continue;
        needs.add(r.id);
        walk(r.id);
      }
    };
    walk(id);
    return this.ordered()
      .filter((r) => needs.has(r.id))
      .reverse();
  }

  /** Every installed plugin that declares a dependency on `id`, required or optional, by id. */
  dependentsOf(id: string): PluginRecord[] {
    return [...this.records.values()]
      .filter((r) => r.id !== id && r.manifest?.dependencies && Object.hasOwn(r.manifest.dependencies, id))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * `recs` grouped for {@link runShutdownHooks}: each wave after every wave
   * holding a plugin that depends on it (required or optional), so a
   * consumer's hook — proxmox-terminal releasing its machines — still finds
   * the provider it calls on its feet. Plugins with no dependency between
   * them share a wave, so a shutdown is no slower than before for them.
   * Depth is measured over every RUNNING plugin, hook or not: in A → B → C
   * with no hook on B, A's hook may still reach C through B.
   */
  shutdownWaves(recs: PluginRecord[]): PluginRecord[][] {
    const running = [...this.records.values()].filter((r) => r.phase === "active");
    const depth = new Map<string, number>();
    const visiting = new Set<string>();
    // How many running plugins stand on top of this one, at most.
    const depthOf = (rec: PluginRecord): number => {
      const known = depth.get(rec.id);
      if (known !== undefined) return known;
      // An optional use that closes a loop: count it once, never forever.
      if (visiting.has(rec.id)) return 0;
      visiting.add(rec.id);
      let d = 0;
      for (const r of running) {
        if (r.id !== rec.id && r.manifest?.dependencies && Object.hasOwn(r.manifest.dependencies, rec.id)) {
          d = Math.max(d, depthOf(r) + 1);
        }
      }
      visiting.delete(rec.id);
      depth.set(rec.id, d);
      return d;
    };
    const waves: PluginRecord[][] = [];
    for (const rec of recs) (waves[depthOf(rec)] ??= []).push(rec);
    return waves.filter((w) => w.length);
  }
}
