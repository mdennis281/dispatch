/**
 * One key's hour, minute by minute, and how figures are added up: several keys
 * at the same moment into one, and moments into totals. The hourly totals and the
 * reports share this, so a figure comes out the same whichever of them made it.
 */
import type { UsageTotals } from "@dispatch/shared";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
const PER_HOUR = 60;

export const hourOf = (t: number): number => t - (t % HOUR);

/** One group over some stretch of time. */
export interface Tally {
  /** How long it had a process. */
  ms: number;
  coreMs: number;
  parkedMs: number;
  /** KiB × ms: divide by a time for an average. */
  memKbMs: number;
  peakMemKb: number;
  peakMemAt: number;
  peakCores: number;
  peakCoresAt: number;
  procs: number;
}

/** Another moment: times and work add up, peaks compete. Of two equal peaks the earlier is the answer, whichever came in first. */
export function addTally(total: Tally, m: Tally): void {
  total.ms += m.ms;
  total.coreMs += m.coreMs;
  total.parkedMs += m.parkedMs;
  total.memKbMs += m.memKbMs;
  if (beats(m.peakMemKb, m.peakMemAt, total.peakMemKb, total.peakMemAt)) {
    [total.peakMemKb, total.peakMemAt] = [m.peakMemKb, m.peakMemAt];
  }
  if (beats(m.peakCores, m.peakCoresAt, total.peakCores, total.peakCoresAt)) {
    [total.peakCores, total.peakCoresAt] = [m.peakCores, m.peakCoresAt];
  }
  total.procs = Math.max(total.procs, m.procs);
}

const beats = (peak: number, at: number, best: number, bestAt: number): boolean =>
  peak > best || (peak === best && at < bestAt);

export function totalsOf(tally: Tally): UsageTotals {
  const { ms } = tally;
  return {
    coreMs: tally.coreMs,
    parkedCoreMs: tally.parkedMs,
    observedMs: ms,
    avgCores: ms > 0 ? tally.coreMs / ms : 0,
    peakCores: tally.peakCores,
    peakCoresAt: tally.peakCores > 0 ? tally.peakCoresAt : null,
    avgMemBytes: ms > 0 ? (tally.memKbMs / ms) * 1024 : 0,
    peakMemBytes: tally.peakMemKb * 1024,
    peakMemAt: tally.peakMemKb > 0 ? tally.peakMemAt : null,
    peakProcs: tally.procs,
  };
}

/**
 * A minute in 2-second slots, one bit each, saying when a key had a process. Two
 * keys' times cannot be added or compared without it: twenty chats that each ran
 * a command for five seconds were there for anything from 5 s to 60 s.
 */
const SLOT = 2_000;

function slotsBetween(from: number, to: number): number {
  let bits = 0;
  for (let i = Math.floor(from / SLOT); i * SLOT < to; i++) bits |= 1 << i;
  return bits;
}

function slotTime(bits: number): number {
  let n = 0;
  for (let left = bits; left !== 0; left &= left - 1) n++;
  return n * SLOT;
}

/** What a key used in part of one minute. */
export interface Use {
  /** Ms into the minute. */
  from: number;
  to: number;
  coreMs: number;
  parkedMs: number;
  memBytes: number;
  procs: number;
}

const COLUMNS = ["ms", "coreMs", "parkedMs", "memKb", "peakMemKb", "procs", "slots"] as const;

export class Minutes {
  private readonly ms = new Float64Array(PER_HOUR);
  private readonly coreMs = new Float64Array(PER_HOUR);
  private readonly parkedMs = new Float64Array(PER_HOUR);
  private readonly memKbMs = new Float64Array(PER_HOUR);
  private readonly peakMemKb = new Float64Array(PER_HOUR);
  private readonly procs = new Float64Array(PER_HOUR);
  private readonly slots = new Uint32Array(PER_HOUR);

  /** More of the same key's minute. */
  add(minute: number, use: Use): void {
    const memKb = use.memBytes / 1024;
    const ms = use.to - use.from;
    this.ms[minute]! += ms;
    this.slots[minute]! |= slotsBetween(use.from, use.to);
    this.coreMs[minute]! += use.coreMs;
    this.parkedMs[minute]! += use.parkedMs;
    this.memKbMs[minute]! += memKb * ms;
    this.peakMemKb[minute] = Math.max(this.peakMemKb[minute]!, memKb);
    this.procs[minute] = Math.max(this.procs[minute]!, use.procs);
  }

  /** Another key of the same group, over the same hour. */
  join(other: Minutes): void {
    for (let i = 0; i < PER_HOUR; i++) {
      const [a, b] = [this.ms[i]!, other.ms[i]!];
      const together = (this.slots[i]! & other.slots[i]!) !== 0;
      this.slots[i]! |= other.slots[i]!;
      // Slots round up, and the two bounds on what they can mean are exact.
      this.ms[i] = Math.max(a, b, Math.min(a + b, slotTime(this.slots[i]!)));
      this.coreMs[i]! += other.coreMs[i]!;
      this.parkedMs[i]! += other.parkedMs[i]!;
      this.memKbMs[i]! += other.memKbMs[i]!;
      // Never there at the same time, so never that much at once.
      const most = together ? (x: number, y: number): number => x + y : Math.max;
      this.peakMemKb[i] = most(this.peakMemKb[i]!, other.peakMemKb[i]!);
      this.procs[i] = most(this.procs[i]!, other.procs[i]!);
    }
  }

  /** Each recorded minute that starts inside the window. */
  each(hour: number, from: number, to: number, visit: (t: number, minute: Tally) => void): void {
    for (let i = 0; i < PER_HOUR; i++) {
      const t = hour + i * MINUTE;
      const ms = this.ms[i]!;
      if (ms === 0 || t < from || t >= to) continue;
      visit(t, {
        ms,
        coreMs: this.coreMs[i]!,
        parkedMs: this.parkedMs[i]!,
        memKbMs: this.memKbMs[i]!,
        peakMemKb: this.peakMemKb[i]!,
        peakMemAt: t,
        peakCores: this.coreMs[i]! / ms,
        peakCoresAt: t,
        procs: this.procs[i]!,
      });
    }
  }

  /** Undefined when nothing was recorded. */
  total(hour: number): Tally | undefined {
    let total: Tally | undefined;
    this.each(hour, hour, hour + HOUR, (_t, minute) => {
      if (total) addTally(total, minute);
      else total = minute;
    });
    return total;
  }

  /** Column after column of 32-bit numbers, which is 1,680 bytes. */
  encode(): Uint8Array {
    const out = new Uint32Array(COLUMNS.length * PER_HOUR);
    for (let i = 0; i < PER_HOUR; i++) {
      const ms = Math.round(this.ms[i]!);
      if (ms === 0) continue;
      out[i] = ms;
      out[PER_HOUR + i] = Math.round(this.coreMs[i]!);
      out[2 * PER_HOUR + i] = Math.round(this.parkedMs[i]!);
      out[3 * PER_HOUR + i] = Math.round(this.memKbMs[i]! / this.ms[i]!);
      out[4 * PER_HOUR + i] = Math.round(this.peakMemKb[i]!);
      out[5 * PER_HOUR + i] = this.procs[i]!;
      out[6 * PER_HOUR + i] = this.slots[i]!;
    }
    return new Uint8Array(out.buffer);
  }

  static decode(bytes: Uint8Array): Minutes {
    // Copied: a view from SQLite need not start on a 4-byte boundary.
    const n = new Uint32Array(new Uint8Array(bytes).buffer);
    const out = new Minutes();
    for (let i = 0; i < PER_HOUR; i++) {
      out.ms[i] = n[i]!;
      out.coreMs[i] = n[PER_HOUR + i]!;
      out.parkedMs[i] = n[2 * PER_HOUR + i]!;
      out.memKbMs[i] = n[3 * PER_HOUR + i]! * n[i]!;
      out.peakMemKb[i] = n[4 * PER_HOUR + i]!;
      out.procs[i] = n[5 * PER_HOUR + i]!;
      out.slots[i] = n[6 * PER_HOUR + i]!;
    }
    return out;
  }
}

/** Another key of the same group, over the same hour, when only its totals are left. */
export function joinHour(a: Tally, b: Tally, hour: number): void {
  // How far they overlapped is not known any more. Apart is the most time they can
  // have taken, which makes the averages below the least they can have been.
  a.ms = Math.min(HOUR, a.ms + b.ms);
  a.coreMs += b.coreMs;
  a.parkedMs += b.parkedMs;
  a.memKbMs += b.memKbMs;
  // The peaks came at different minutes, so they cannot be added. What is certain
  // is the biggest member's own peak, and that least average of the sum.
  a.procs = Math.max(a.procs, b.procs);
  for (const [mem, at] of [[b.peakMemKb, b.peakMemAt], [a.memKbMs / a.ms, hour]] as const) {
    if (mem > a.peakMemKb) [a.peakMemKb, a.peakMemAt] = [mem, at];
  }
  for (const [cores, at] of [[b.peakCores, b.peakCoresAt], [a.coreMs / a.ms, hour]] as const) {
    if (cores > a.peakCores) [a.peakCores, a.peakCoresAt] = [cores, at];
  }
}
