/**
 * What Dispatch is costing this machine — the store behind the header widget
 * and the Resources page.
 *
 * TWO POLLS, NOT ONE, because the two readings cost four orders of magnitude
 * apart on the server:
 *
 *   • `system` is `os.cpus()`/`os.freemem()`, ~0.2 ms, no subprocess. It backs
 *     the header widget and runs WHENEVER THE APP IS OPEN, because a number you
 *     glance at has to already be there.
 *   • `snapshot` needs the OS process table — ~800 ms of `powershell.exe` on
 *     Windows. It runs ONLY while something is subscribed to it, which in
 *     practice means only while the Resources page is on screen.
 *
 * That split is the whole design. The point of this feature is a machine that
 * is running out of headroom; a monitor that polls an 800 ms scan every two
 * seconds to feel "live" would be a meaningful part of the problem it claims to
 * diagnose. So the cheap number is live and the expensive one is deliberate,
 * and the UI says which it is showing.
 *
 * REFERENCE COUNTED rather than mounted-once. Two components can want the
 * snapshot at the same time (the page, and a drill-down inside it), and each
 * starting its own interval would double the scanning. `subscribeSnapshot`
 * hands back a disposer; the timer exists exactly while at least one caller
 * holds one.
 */
import { clampPct } from "../lib/format.js";
import { create } from "zustand";
import {
  privateEstimate,
  type ProcessOwnershipReading,
  type MemoryKind,
  type DispatchResources,
  type ResourceSnapshot,
  type SystemResources,
} from "@dispatch/shared";
import { api } from "../lib/api.js";

/**
 * How often the free system reading refreshes.
 *
 * 2 s rather than 1: it is one cheap HTTP round trip, but it is still a round
 * trip on every open tab, and a header figure does not become more useful for
 * updating twice as often. Fast enough to catch a spike, slow enough to ignore.
 */
const SYSTEM_POLL_MS = 2_000;

/**
 * How often the process-table snapshot refreshes while the page is open.
 *
 * 5 s against a server-side cache TTL of 10 s, so at most every other poll
 * actually scans and the rest are served from the shared table the sidebar's
 * count poll is already paying for. Tightening this would not make the page
 * more current — it would just miss the cache more often.
 */
const SNAPSHOT_POLL_MS = 5_000;

/**
 * How many system readings the header's CPU and memory sparklines keep.
 *
 * 40 at the 2 s poll above is ~80 s of history — long enough to tell "a build
 * is running" from "that was one spike", short enough that the line still
 * reacts to something starting. Kept HERE rather than in the component because
 * the poll is module-scoped and runs whether or not anything is mounted: a
 * buffer owned by the widget would start empty every time the bar re-rendered
 * from scratch (an auth gate, a theme change) and the line would vanish for the
 * next minute and a half.
 */
const HISTORY_SAMPLES = 40;

interface ResourceStore {
  /** The machine. Present as soon as the app has been open a moment. */
  system: SystemResources | null;
  /** The last {@link HISTORY_SAMPLES} busy percentages, oldest → newest. */
  cpuHistory: number[];
  /** The last {@link HISTORY_SAMPLES} memory-in-use percentages, oldest → newest. */
  memHistory: number[];
  /** Everything, including per-chat. `null` until the page asks for it. */
  snapshot: ResourceSnapshot | null;
  /** Every process and its chat, from the same scan. `null` until the page asks. */
  processes: ProcessOwnershipReading | null;
  /** True while the first snapshot is in flight, so the page can say so. */
  loading: boolean;
  /**
   * True while a FORCED rescan is in flight, so the Reload button can spin.
   *
   * Separate from `loading`, which is only the very first fetch: a reload with
   * a table already on screen should keep showing it and just say it is
   * working, not blank the page back to "Scanning…".
   */
  refetching: boolean;

  refreshSystem: () => Promise<void>;
  /** `fresh` forces a server-side rescan — for an explicit Reload only. */
  refreshSnapshot: (fresh?: boolean) => Promise<void>;
  refreshProcesses: () => Promise<void>;
  /** Start the expensive poll; call the disposer when the view goes away. */
  subscribeSnapshot: () => () => void;
  /** The same, for the page that also lists single processes. */
  subscribeProcesses: () => () => void;
}

export const useResources = create<ResourceStore>((set, get) => {
  let snapshotTimer: ReturnType<typeof setInterval> | undefined;
  let subscribers = 0;
  /** The snapshot read currently out, if any — see `refreshSnapshot`. */
  let snapshotInFlight: Promise<void> | undefined;
  /** Forced rescans still out; `refetching` stays up until this is zero. */
  let forcedInFlight = 0;
  let systemInFlight = false;
  let processesInFlight = false;

  return {
    system: null,
    cpuHistory: [],
    memHistory: [],
    snapshot: null,
    processes: null,
    loading: false,
    refetching: false,

    refreshSystem: async () => {
      // Skip a tick while the last one is still out. The read itself is
      // ~0.2 ms, but a metrics batch that holds the event loop for 70 s (the
      // request log has one) lets this 2 s poll queue up to thirty-five
      // requests behind it, each holding a browser connection the page needs
      // for something else.
      if (systemInFlight) return;
      systemInFlight = true;
      // A failed read keeps the last one rather than blanking the widget: a
      // stale figure is off by one poll, an empty one reads as "no data" and
      // sends someone looking for a problem that isn't there.
      const res = await api.resources.system().catch(() => null);
      systemInFlight = false;
      if (!res) return;
      // `cpuPct` is null until the server has two samples to derive a rate
      // from, and a null must not enter the buffer as a zero — the sparkline
      // would open every session with a dip to the floor that never happened.
      //
      // Memory has no such warm-up — `freemem` is a level, not a rate — so every
      // reading goes in, and the two buffers may differ by one sample at the
      // start. Nothing lines them up point for point, so that costs nothing.
      set((s) => ({
        system: res,
        cpuHistory:
          res.cpuPct === null
            ? s.cpuHistory
            : [...s.cpuHistory, res.cpuPct].slice(-HISTORY_SAMPLES),
        memHistory: [...s.memHistory, share(res.usedBytes, res.totalBytes)].slice(-HISTORY_SAMPLES),
      }));
    },

    refreshSnapshot: (fresh = false) => {
      // A poll tick while a read is still out is SKIPPED, not stacked. The
      // interval fired regardless, so whenever the server was slow (a long
      // process scan, or a metrics batch holding the event loop) every 5 s
      // added another request to the queue, each holding one of the browser's
      // six connections to this origin, until the rest of the UI was waiting
      // behind them too. A forced read still goes: it asks for a NEW scan, which
      // the in-flight one may predate, and the Reload button that sends it is
      // disabled while it runs, so those cannot stack either.
      if (!fresh && snapshotInFlight) return snapshotInFlight;
      if (fresh) {
        forcedInFlight += 1;
        set({ refetching: true });
      }
      const req = (async () => {
        const res = await api.resources.snapshot(fresh).catch(() => null);
        if (fresh) forcedInFlight -= 1;
        // `refetching` clears on failure too — a spinner that never stops is a
        // worse lie than a table that did not change. But only once no forced
        // read is left: a poll landing mid-rescan must not stop its spinner.
        const refetching = forcedInFlight > 0;
        set(res ? { snapshot: res, loading: false, refetching } : { loading: false, refetching });
      })().finally(() => {
        if (snapshotInFlight === req) snapshotInFlight = undefined;
      });
      snapshotInFlight = req;
      return req;
    },

    refreshProcesses: async () => {
      if (processesInFlight) return;
      processesInFlight = true;
      const res = await api.resources.processes().catch(() => null);
      processesInFlight = false;
      if (res) set({ processes: res });
    },

    subscribeSnapshot: () => {
      subscribers += 1;
      if (subscribers === 1) {
        if (get().snapshot === null) set({ loading: true });
        void get().refreshSnapshot();
        snapshotTimer = setInterval(() => void get().refreshSnapshot(), SNAPSHOT_POLL_MS);
      }
      let released = false;
      return () => {
        // Guarded because React 18's strict mode runs an effect's cleanup
        // twice in development; a double decrement would drop the count below
        // zero and leave the timer running for the rest of the session.
        if (released) return;
        released = true;
        subscribers -= 1;
        if (subscribers === 0 && snapshotTimer) {
          clearInterval(snapshotTimer);
          snapshotTimer = undefined;
        }
      };
    },

    // Its own timer rather than a third read on the snapshot's: the header's
    // card subscribes to that one, and it has no use for the process list.
    subscribeProcesses: () => {
      const tick = () => void get().refreshProcesses();
      tick();
      const timer = setInterval(tick, SNAPSHOT_POLL_MS);
      return () => clearInterval(timer);
    },
  };
});

/**
 * Start the cheap system poll for the lifetime of the app.
 *
 * Module scope rather than an effect: the header widget is always mounted, so
 * there is nothing to tear down, and hanging it off a component would mean the
 * first reading arrived a render late — with `cpuPct` null, since the server
 * needs two samples before it can report a rate at all.
 */
export function startSystemPolling(): () => void {
  const tick = () => void useResources.getState().refreshSystem();
  tick();
  const timer = setInterval(tick, SYSTEM_POLL_MS);
  return () => clearInterval(timer);
}

/**
 * Share of a total, as a percent, safe when the total is zero or unknown.
 *
 * Zero rather than a division by zero: a bar with no denominator should render
 * as empty, not as `NaN%` or a full bar.
 */
export function share(part: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  return Math.max(0, Math.min(100, (100 * part) / total));
}

/**
 * A per-process CPU figure re-expressed as a share of the WHOLE MACHINE.
 *
 * The server reports process CPU as a percent of ONE core, because that is what
 * a delta of CPU-time over wall-time naturally gives and it is the only form
 * that can exceed 100 for a multi-threaded process. But the system figure
 * beside it is a percent of ALL cores, and rendering both as "11%" put two
 * numbers that differ by 16x under the same label in the same dropdown.
 *
 * Everything the UI SHOWS is therefore machine-relative: a chat's percentage
 * and Dispatch's percentage are directly comparable with the machine's, and
 * with each other, and they add up. `null` survives the conversion, because
 * "not measured" must not become 0 here either.
 */
export function machinePct(cpuPct: number | null, cores: number): number | null {
  if (cpuPct === null) return null;
  if (!Number.isFinite(cores) || cores <= 0) return cpuPct;
  return cpuPct / cores;
}

/**
 * One metric cut three ways: Dispatch, everything else in use, and free.
 *
 * WHY IT LIVES HERE and not in the components. Three surfaces draw this exact
 * split — the header pill's dropdown, the Resources page's hero cards, and
 * (for CPU) the per-chat rows — and each one previously did its own arithmetic
 * inline. Two of the corrections below are subtle enough that having them in
 * one place, tested, is the difference between them being right everywhere and
 * being right wherever somebody last looked.
 *
 * `pct` fields are the bar's GEOMETRY, always a share of the whole machine.
 * The amount fields are in the metric's own unit — bytes for memory, percent-
 * of-machine for CPU — because that is what the legend prints.
 */
export interface ResourceSplit {
  /** Dispatch's slice as a percent of the machine. Zero when unmeasured. */
  dispatchPct: number;
  /** Total in use, Dispatch included, as a percent of the machine. */
  usedPct: number;
  /** Dispatch's amount, or `null` when the process table has not been read. */
  dispatch: number | null;
  /**
   * In use, but by processes too short-lived for the process table to catch,
   * so nobody can say whose. CPU only; `null` when unmeasured or not a thing.
   */
  unseen: number | null;
  /** In use and known not to be Dispatch's (or unknown, before the first scan). */
  other: number;
  /** Not in use. */
  free: number;
  /** False when the machine's own reading is missing — CPU's first poll. */
  measured: boolean;
}

/** Machine memory, split by who is holding it. */
export function memorySplit(
  system: SystemResources,
  dispatch: DispatchResources | null,
  kind: MemoryKind,
): ResourceSplit {
  const used = system.usedBytes;
  // A resident tree sum counts shared pages once per process and runs ~1.9x
  // high — on a live install it EXCEEDED installed RAM. Corrected, it can sit
  // inside a real machine total without the bright segment overflowing the fill
  // it is drawn inside. A private sum is exact and is left alone.
  const ours = dispatch ? Math.min(privateEstimate(dispatch.memBytes, kind), used) : null;
  return {
    dispatchPct: share(ours ?? 0, system.totalBytes),
    usedPct: share(used, system.totalBytes),
    dispatch: ours,
    unseen: null,
    other: Math.max(0, used - (ours ?? 0)),
    free: system.freeBytes,
    measured: true,
  };
}

/** Machine CPU, split the same way. Percentages are of the WHOLE machine. */
export function cpuSplit(
  system: SystemResources,
  dispatch: DispatchResources | null,
): ResourceSplit {
  const used = system.cpuPct;
  const ours = machinePct(dispatch?.cpuPct ?? null, system.logicalCores);
  // CLAMPED to the machine figure, because the two come from different
  // samplers over different windows: `os.cpus()` deltas for the machine, a
  // process-table walk for the tree. They disagree by a point or two routinely,
  // and Dispatch reading ABOVE the machine would draw a bright segment
  // sticking out past the used fill it is supposed to be nested in.
  //
  // A MISSING machine figure takes the slice with it rather than leaving it
  // standing alone: those independent samplers mean one really can have a
  // reading while the other does not, and "Dispatch's share of the machine"
  // with no machine total is not a small number, it is not a number. Left
  // through, it would draw a bright segment inside a zero-width fill —
  // overhanging the entire bar on the one poll the page has nothing to say.
  const capped = ours === null || used === null ? null : Math.min(ours, used);
  // Clamped into what is left, for the same two-samplers reason.
  const unseenRaw = machinePct(dispatch?.unseenCpuPct ?? null, system.logicalCores);
  const unseen =
    capped === null || used === null || unseenRaw === null
      ? null
      : Math.min(unseenRaw, used - capped);
  return {
    dispatchPct: clampPct(capped ?? 0),
    usedPct: clampPct(used ?? 0),
    dispatch: capped,
    unseen,
    other: Math.max(0, (used ?? 0) - (capped ?? 0) - (unseen ?? 0)),
    free: Math.max(0, 100 - clampPct(used ?? 0)),
    measured: used !== null,
  };
}


/**
 * How old a snapshot may be before its Dispatch figures stop being shown.
 *
 * Three poll intervals. Long enough that an open dropdown never blinks back to
 * "measuring" between refreshes, short enough that a reading left behind by a
 * page visit is rejected rather than drawn.
 */
export const SNAPSHOT_STALE_MS = 3 * SNAPSHOT_POLL_MS;

/**
 * The Dispatch half of a snapshot, but only while it is still current.
 *
 * WHY THIS EXISTS. `snapshot` is never cleared — `subscribeSnapshot`'s disposer
 * stops the timer and nothing blanks the value, and `refreshSnapshot`
 * deliberately keeps the last reading when a fetch fails. So the store can hold
 * a Dispatch figure from a Resources page visit an hour ago, indefinitely.
 *
 * On its own that was survivable: the old dropdown showed it in its own
 * "Dispatch's share" section, where a stale number could only be wrong about
 * itself. Nesting it inside a LIVE machine total is what makes it dangerous,
 * because the two halves now age at different rates — `system` polls every 2 s
 * — and {@link memorySplit} clamps our slice to what the machine says is in
 * use. Hover the pill after that build finished and the live `usedBytes` has
 * fallen below the stale `memBytes`; the clamp then pins Dispatch's slice to
 * the WHOLE of it, and the panel confidently reads "Dispatch ≈12 GB · other
 * 0 B" for a tree that is nearly idle.
 *
 * Returning `null` puts it on the "measuring…" path the UI already implements
 * for a first open, which is the honest answer: not zero, not everything — not
 * yet known. It is the same refusal-to-show-an-aging-figure rule the header
 * pill's bars follow.
 *
 * The Resources PAGE deliberately does not need this. It renders `system` out
 * of the same snapshot rather than from the live poll, so its two halves are
 * always of one another even when both are a moment old. The hazard here is
 * specifically mixing a live whole with a stale part.
 */
export function freshDispatch(
  snapshot: ResourceSnapshot | null,
  now: number = Date.now(),
): DispatchResources | null {
  if (!snapshot) return null;
  // `at` is on the wire for exactly this. A snapshot from the future (a clock
  // skew between server and browser) counts as current rather than as stale.
  if (now - snapshot.at > SNAPSHOT_STALE_MS) return null;
  return snapshot.dispatch;
}
