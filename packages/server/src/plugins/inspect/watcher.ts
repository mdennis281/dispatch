/**
 * Background update checks for git-installed plugins, and the `auto` policy.
 *
 * Every pass runs the SAME `checkUpdate` / `update` the Settings pane's buttons
 * do — nothing here decides what an update is, only when to ask and what to do
 * with the answer, per `AppSettings.plugins[id].autoUpdate`:
 *
 *   off     — skipped
 *   notify  — checked; a NEW available update (one this process has not
 *             announced at that commit) becomes a notice
 *   auto    — checked; installed when it asks for nothing new and is
 *             installable, otherwise treated as `notify`
 *
 * An auto-installed update starts by itself once nobody is using the plugin: at
 * once, or at the first look (`IDLE_CHECK_MS`) that finds it idle. Halting a chat
 * for it is the owner's to decide, with Apply now.
 *
 * Like `ReleaseService`: the first pass is deferred so an unreachable git host
 * delays no boot, timers are unref'd, and a failed check is a row result, so
 * one dead remote never stops the pass.
 */
import {
  DEFAULT_PLUGIN_AUTO_UPDATE,
  type PluginAutoApplied,
  type PluginAutoUpdate,
  type PluginInfo,
  type PluginUpdateCheck,
  type PluginUpdateStatus,
} from "@dispatch/shared";
import type { PluginInspector } from "./index.js";
import { startDelayedSweep } from "../../services/sweep-timer.js";

const HOUR = 3_600_000;
/** How often an installed update that waits for its plugin to be idle is looked at again. */
const IDLE_CHECK_MS = 60_000;

export interface PluginUpdateWatcherOptions {
  inspector: Pick<PluginInspector, "checkUpdate" | "update">;
  /** Every plugin row; only `origin: "url"` ones are checked. */
  list: () => PluginInfo[];
  /** Start the update that is on disk if nobody is using the plugin. Undefined when somebody is. */
  applyWhenIdle: (id: string) => Promise<PluginInfo | undefined>;
  /** A toast for whoever has a tab open. */
  notice: (level: "info" | "warn", text: string) => void;
  /** 0 switches background checks off. */
  intervalHours: number;
  firstCheckMs?: number;
  now?: () => number;
}

/**
 * Bounds on a non-zero interval. The top one is not taste: `setInterval` takes
 * at most 2^31-1 ms (~596 h), and past it Node clamps the delay to 1 ms — a
 * "monthly" 720 would `ls-remote` and fetch tarballs from every plugin's
 * remote in a loop. The bottom one keeps a typo like 0.0001 from doing the same.
 */
export const MIN_PLUGIN_UPDATE_HOURS = 0.25;
export const MAX_PLUGIN_UPDATE_HOURS = 24 * 21;

/** 0 stays 0 (off); anything else is clamped into range. */
export function clampPluginUpdateHours(hours: number): number {
  if (hours <= 0) return 0;
  return Math.min(MAX_PLUGIN_UPDATE_HOURS, Math.max(MIN_PLUGIN_UPDATE_HOURS, hours));
}

/** `DISPATCH_PLUGIN_UPDATE_HOURS`, defaulting to 6; anything unparseable is the default, not "off". */
export function pluginUpdateHours(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DISPATCH_PLUGIN_UPDATE_HOURS;
  if (raw === undefined || raw.trim() === "") return 6;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? clampPluginUpdateHours(n) : 6;
}

/**
 * Would `auto` install this? Nothing new asked for, the same plugin,
 * installable — which includes having what it needs of other plugins — and
 * breaking no installed plugin that uses it. A breaking update needs the
 * owner's typed confirmation, which a background pass never has.
 */
export function autoApplicable(check: PluginUpdateCheck): boolean {
  return (
    check.status === "available" &&
    !!check.target &&
    !!check.diff &&
    check.diff.escalations.length === 0 &&
    !!check.inspection?.installable &&
    !check.inspection.breaks?.length &&
    check.inspection.id === check.id
  );
}

/**
 * Rows with each provider moved ahead of what uses it, otherwise in the
 * order given, so a pass that auto-installs remote-host 0.11 checks
 * proxmox-terminal after it — and judges proxmox's update against the
 * remote-host it will meet. A loop is walked once, where it is first met.
 */
export function providersFirst(rows: readonly PluginInfo[]): PluginInfo[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out: PluginInfo[] = [];
  const placed = new Set<string>();
  const visiting = new Set<string>();
  const place = (r: PluginInfo): void => {
    if (placed.has(r.id) || visiting.has(r.id)) return;
    visiting.add(r.id);
    for (const d of r.dependencies ?? []) {
      const provider = byId.get(d.id);
      if (provider) place(provider);
    }
    visiting.delete(r.id);
    placed.add(r.id);
    out.push(r);
  };
  for (const r of rows) place(r);
  return out;
}

export class PluginUpdateWatcher {
  /** Cancels the armed sweep; null while none is (never started, or stopped). */
  private cancelSweep: (() => void) | null = null;
  private inFlight: Promise<void> | null = null;
  private stopped = false;
  private lastRunAt?: number;
  private nextRunAt?: number;
  private checks: Record<string, PluginUpdateCheck> = {};
  private applied: Record<string, PluginAutoApplied> = {};
  /** `id@sha` already announced, so a pass every six hours does not re-toast the same update. */
  private announced = new Set<string>();
  /** `id@sha` that was installed and did not start: not installed again unasked. */
  private failed = new Set<string>();
  private cancelIdleCheck: (() => void) | null = null;
  private idleCheck: Promise<void> | null = null;
  private readonly now: () => number;

  constructor(private opts: PluginUpdateWatcherOptions) {
    this.now = opts.now ?? Date.now;
    // Clamped here too, not only when read from the environment: a caller
    // passing hours directly must not be able to arm a 1 ms interval either.
    this.opts = { ...opts, intervalHours: clampPluginUpdateHours(opts.intervalHours) };
  }

  start(): void {
    if (this.opts.intervalHours <= 0 || this.cancelSweep || this.stopped) return;
    const first = this.opts.firstCheckMs ?? 2 * 60_000;
    this.nextRunAt = this.now() + first;
    this.cancelSweep = startDelayedSweep(() => this.run(), first, this.opts.intervalHours * HOUR, "plugin update check");
    this.cancelIdleCheck = startDelayedSweep(() => this.applyWaiting(), IDLE_CHECK_MS, IDLE_CHECK_MS, "plugin updates waiting to start");
  }

  stop(): void {
    this.stopped = true;
    this.cancelSweep?.();
    this.cancelSweep = null;
    this.cancelIdleCheck?.();
    this.cancelIdleCheck = null;
  }

  /** Let a pass that is mid-update land before the host goes away under it. */
  async drain(): Promise<void> {
    await this.inFlight?.catch(() => {});
    await this.idleCheck?.catch(() => {});
  }

  /** Start the auto-installed updates whose plugins have come to rest. */
  applyWaiting(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.idleCheck ??= this.applyWaitingNow().finally(() => {
      this.idleCheck = null;
    });
    return this.idleCheck;
  }

  private async applyWaitingNow(): Promise<void> {
    this.noteFailed(this.opts.list());
    const waiting = this.opts.list().filter((p) => p.updateReady && p.autoUpdate === "auto");
    for (const p of providersFirst(waiting)) {
      if (this.stopped) return;
      const now = await this.opts.applyWhenIdle(p.id);
      // `source` is already that of the update.
      if (now) this.sayStarted(now, { sha: p.source?.type === "git" ? p.source.sha : "", version: p.updateReady?.version });
    }
  }

  /** Also those that failed when the owner applied them. Only the row of the version put back has it, and not for long. */
  private noteFailed(rows: readonly PluginInfo[]): void {
    for (const p of rows) if (p.updateErrorSha) this.failed.add(`${p.id}@${p.updateErrorSha}`);
  }

  private sayStarted(now: PluginInfo, { sha, version }: Pick<PluginAutoApplied, "sha" | "version">): void {
    const to = version ? `v${version}` : sha.slice(0, 7);
    if (now.status === "error" && !now.updateError) {
      this.failed.add(`${now.id}@${sha}`);
      this.opts.notice("warn", `${to} of plugin ${now.name} did not start: ${now.error ?? "see Settings → Plugins"}`);
      return;
    }
    if (now.updateError) {
      this.failed.add(`${now.id}@${sha}`);
      delete this.applied[now.id];
      this.opts.notice("warn", `${to} of plugin ${now.name} did not start, and the version before it was put back: ${now.updateError}`);
    } else if (now.updateReady) {
      this.opts.notice("info", `Installed ${to} of plugin ${now.name}. It starts when nothing is using the plugin, or with Apply now in Settings → Plugins.`);
    } else {
      this.opts.notice("info", `Updated plugin ${now.name} to ${to}.`);
    }
  }

  status(): PluginUpdateStatus {
    return {
      intervalHours: this.opts.intervalHours,
      running: !!this.inFlight,
      ...(this.lastRunAt ? { lastRunAt: this.lastRunAt } : {}),
      ...(this.nextRunAt && this.cancelSweep ? { nextRunAt: this.nextRunAt } : {}),
      checks: { ...this.checks },
      applied: { ...this.applied },
    };
  }

  /** One pass now; joins a pass already running rather than starting a second. */
  run(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.inFlight ??= this.pass().finally(() => {
      this.inFlight = null;
      this.lastRunAt = this.now();
      if (this.cancelSweep) this.nextRunAt = this.lastRunAt + this.opts.intervalHours * HOUR;
    });
    return this.inFlight;
  }

  private async pass(): Promise<void> {
    this.noteFailed(this.opts.list());
    const rows = providersFirst(this.opts.list().filter((p) => p.origin === "url"));
    const seen = new Set<string>();
    const found: PluginUpdateCheck[] = [];
    for (const p of rows) {
      if (this.stopped) return;
      const policy: PluginAutoUpdate = p.autoUpdate ?? DEFAULT_PLUGIN_AUTO_UPDATE;
      if (policy === "off") continue;
      seen.add(p.id);
      let check: PluginUpdateCheck;
      try {
        check = await this.opts.inspector.checkUpdate(p.id);
      } catch (err) {
        // `checkUpdate` maps network trouble to a row result already; this is
        // the plugin vanishing mid-pass, or a bug — neither may end the pass.
        check = { id: p.id, status: "error", origin: p.origin, message: err instanceof Error ? err.message : String(err), checkedAt: this.now() };
      }
      if (policy === "auto" && autoApplicable(check) && !this.failed.has(`${p.id}@${check.target!.sha}`)) {
        try {
          const res = await this.opts.inspector.update(p.id, check.target!.sha);
          const applied: PluginAutoApplied = {
            fromSha: res.fromSha,
            sha: res.sha,
            ref: res.ref,
            ...(check.diff?.fromVersion ? { fromVersion: check.diff.fromVersion } : {}),
            ...(check.target!.version ? { version: check.target!.version } : {}),
            at: this.now(),
          };
          this.applied[p.id] = applied;
          delete this.checks[p.id];
          this.sayStarted(res.plugin ?? p, applied);
          continue;
        } catch (err) {
          // Refused (the ref moved since the check, a concurrent install…):
          // fall through and announce it like `notify` would.
          check = { ...check, message: [check.message, `auto-update failed: ${err instanceof Error ? err.message : String(err)}`].filter(Boolean).join("; ") };
        }
      }
      this.checks[p.id] = check;
      if (check.status === "available" && check.target) found.push(check);
    }
    // A plugin uninstalled, or switched to `off`, since the last pass.
    for (const id of Object.keys(this.checks)) if (!seen.has(id)) delete this.checks[id];

    const fresh = found.filter((c) => !this.announced.has(`${c.id}@${c.target!.sha}`));
    for (const c of fresh) this.announced.add(`${c.id}@${c.target!.sha}`);
    if (fresh.length) {
      const names = fresh.map((c) => rows.find((r) => r.id === c.id)?.name ?? c.id);
      const asks = fresh.some((c) => (c.diff?.escalations.length ?? 0) > 0);
      this.opts.notice(
        "info",
        `Plugin update${fresh.length === 1 ? "" : "s"} available: ${names.join(", ")}` +
          `${asks ? " — some ask for more access" : ""}. Review in Settings → Plugins.`,
      );
    }
  }
}
