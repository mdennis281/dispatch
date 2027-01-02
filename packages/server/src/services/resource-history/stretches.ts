/**
 * One process's history: a list of stretches of time, each with what it used.
 *
 * BOUNDED, AND STILL ITS WHOLE LIFE. About 400 processes are live at once, and a
 * reading each every sweep would be 3 million a day. Two things keep a list
 * short: an idle process extends its last stretch instead of adding one, and a
 * full list halves the detail of its older half. So the last quarter of an hour
 * is always one stretch per sweep, and last week is there, coarser.
 */

/** What a process used between two moments. Consecutive stretches that do not touch were not recorded between. */
export interface Stretch {
  from: number;
  to: number;
  coreMs: number;
  parkedCoreMs: number;
  /** Average. */
  memBytes: number;
  peakMemBytes: number;
  peakMemAt: number;
  peakCores: number;
  peakCoresAt: number;
}

export const MAX_STRETCHES = 120;
/** Memory this close to the last stretch's is the same. */
const SAME_MEMORY = 0.02;

export function addStretch(list: Stretch[], next: Stretch): void {
  const last = list.at(-1);
  if (last && last.to === next.from && idleAlike(last, next)) {
    list[list.length - 1] = merge(last, next);
    return;
  }
  list.push(next);
  if (list.length <= MAX_STRETCHES) return;
  const older = list.splice(0, MAX_STRETCHES / 2);
  const halved: Stretch[] = [];
  for (let i = 0; i < older.length; i++) {
    const a = older[i]!;
    const b = older[i + 1];
    // Never across a gap, which would claim the time between was measured.
    if (b && a.to === b.from) {
      halved.push(merge(a, b));
      i++;
    } else halved.push(a);
  }
  list.unshift(...halved);
}

function idleAlike(a: Stretch, b: Stretch): boolean {
  return a.coreMs === 0 && b.coreMs === 0 && Math.abs(a.memBytes - b.memBytes) <= SAME_MEMORY * a.memBytes;
}

function merge(a: Stretch, b: Stretch): Stretch {
  const ms = b.to - a.from;
  const memory = b.peakMemBytes > a.peakMemBytes ? b : a;
  const cores = b.peakCores > a.peakCores ? b : a;
  return {
    from: a.from,
    to: b.to,
    coreMs: a.coreMs + b.coreMs,
    parkedCoreMs: a.parkedCoreMs + b.parkedCoreMs,
    memBytes: ms > 0 ? (a.memBytes * (a.to - a.from) + b.memBytes * (b.to - b.from)) / ms : b.memBytes,
    peakMemBytes: memory.peakMemBytes,
    peakMemAt: memory.peakMemAt,
    peakCores: cores.peakCores,
    peakCoresAt: cores.peakCoresAt,
  };
}

/**
 * The part of a stretch inside a window, or undefined when none is. CPU is shared
 * out evenly over the stretch. A peak outside the window is replaced by the
 * average, which is the most the part inside is known to have reached.
 */
export function clip(s: Stretch, from: number, to: number): Stretch | undefined {
  const start = Math.max(s.from, from);
  const end = Math.min(s.to, to);
  if (end <= start) return undefined;
  if (start === s.from && end === s.to) return s;
  const share = (end - start) / (s.to - s.from);
  const within = (t: number): boolean => t >= start && t < end;
  return {
    from: start,
    to: end,
    coreMs: s.coreMs * share,
    parkedCoreMs: s.parkedCoreMs * share,
    memBytes: s.memBytes,
    ...(within(s.peakMemAt)
      ? { peakMemBytes: s.peakMemBytes, peakMemAt: s.peakMemAt }
      : { peakMemBytes: s.memBytes, peakMemAt: start }),
    ...(within(s.peakCoresAt)
      ? { peakCores: s.peakCores, peakCoresAt: s.peakCoresAt }
      : { peakCores: s.coreMs / (s.to - s.from), peakCoresAt: start }),
  };
}

/* ---------------------------------------------------------------- on disk */

/** 32-bit numbers per stretch. Times are in tenths of a second from `base`, which reaches 13 years. */
const FIELDS = 9;
const TICK = 100;

export function encodeStretches(list: readonly Stretch[], base: number): Uint8Array {
  const out = new Uint32Array(list.length * FIELDS);
  const at = (t: number): number => Math.max(0, Math.round((t - base) / TICK));
  list.forEach((s, i) => {
    out.set([
      at(s.from), at(s.to),
      Math.round(s.coreMs / 10), Math.round(s.parkedCoreMs / 10),
      Math.round(s.memBytes / 1024), Math.round(s.peakMemBytes / 1024), at(s.peakMemAt),
      Math.round(s.peakCores * 1000), at(s.peakCoresAt),
    ], i * FIELDS);
  });
  return new Uint8Array(out.buffer);
}

export function decodeStretches(bytes: Uint8Array, base: number): Stretch[] {
  // Copied: a view from SQLite need not start on a 4-byte boundary.
  const n = new Uint32Array(new Uint8Array(bytes).buffer);
  const out: Stretch[] = [];
  for (let i = 0; i + FIELDS <= n.length; i += FIELDS) {
    out.push({
      from: base + n[i]! * TICK,
      to: base + n[i + 1]! * TICK,
      coreMs: n[i + 2]! * 10,
      parkedCoreMs: n[i + 3]! * 10,
      memBytes: n[i + 4]! * 1024,
      peakMemBytes: n[i + 5]! * 1024,
      peakMemAt: base + n[i + 6]! * TICK,
      peakCores: n[i + 7]! / 1000,
      peakCoresAt: base + n[i + 8]! * TICK,
    });
  }
  return out;
}
