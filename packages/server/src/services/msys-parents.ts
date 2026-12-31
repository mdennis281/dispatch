/**
 * Reconnecting Git Bash subtrees to the process that started them.
 *
 * THE PROBLEM. Everything Dispatch attributes — a chat's CPU, its process
 * count, what its kill button reaches — is a walk down Windows parent pids.
 * Git Bash breaks that chain. MSYS emulates `exec` by starting a NEW Windows
 * process and letting the forked one exit, so running any script by shebang
 * (`npx`, `tsc`, `timeout …` from an agent's Bash tool) leaves a `bash.exe`
 * whose Windows parent is already dead, with the actual work underneath it.
 * Measured live: `tsc` and vitest runs in four agent worktrees, about 11 points
 * of the machine, in no chat and not in Dispatch's tree at all.
 *
 * THE FIX. MSYS keeps its own process table, in which the parent survives the
 * exec. Its `ps -l` prints both numberings (PID/PPID and WINPID) in ~60 ms, so
 * an orphaned row can be handed back the Windows pid of its real parent. Done
 * where the table is READ, so every consumer agrees.
 *
 * ONLY ORPHANS ARE TOUCHED. A row whose Windows parent is alive already has a
 * right answer. What stays unresolved is a job whose shell has itself exited
 * (`cmd &`): MSYS has no parent for it either.
 */
import { join } from "node:path";
import { execBinary } from "./exec-binary.js";
import { findGitUsrBin } from "./git-usr-bin.js";
import type { ProcRow } from "./processes.js";

/** Generous: 60 ms on a quiet box, measured at 4.7 s on a pegged one. */
const PS_TIMEOUT_MS = 15_000;

/** Windows pid → Windows pid of its MSYS parent, from `ps -l` output. */
export function parseMsysParents(output: string): Map<number, number> {
  const winOf = new Map<number, number>();
  const parentOf = new Map<number, number>();
  for (const line of output.split(/\r?\n/)) {
    // A leading state letter (S stopped, I/O blocked on a tty) is optional, and
    // must be matched as a LETTER: the pid column is flush left when wide, so
    // "any character" eats its first digit.
    const m = /^[A-Z]?\s*(\d+)\s+(\d+)\s+\d+\s+(\d+)\s/.exec(line);
    if (!m) continue;
    winOf.set(Number(m[1]), Number(m[3]));
    parentOf.set(Number(m[3]), Number(m[2]));
  }
  const out = new Map<number, number>();
  for (const [win, msysParent] of parentOf) {
    const parent = winOf.get(msysParent);
    if (parent && parent !== win) out.set(win, parent);
  }
  return out;
}

/** `rows` with each orphan's `ppid` replaced by its MSYS parent, where known. */
export function adoptOrphans(rows: ProcRow[], parents: Map<number, number>): ProcRow[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  return rows.map((row) => {
    if (byPid.has(row.ppid)) return row;
    const parent = byPid.get(parents.get(row.pid) ?? -1);
    // The two tables are read moments apart, so either pid may have been
    // recycled in between. A parent younger than its child is that stranger,
    // and this answer decides what a kill reaches: unproven means unadopted.
    if (parent?.startedAt === undefined || row.startedAt === undefined) return row;
    if (parent.startedAt > row.startedAt) return row;
    return { ...row, ppid: parent.pid };
  });
}

/** pid + start time: a pid alone is whoever holds it now. */
const identity = (r: ProcRow): string => `${r.pid}:${r.startedAt}`;

/**
 * Reconnects each table read, REMEMBERING the links it has proven.
 *
 * `ps` is slowest exactly when the box is busiest, and a read where it failed
 * would otherwise drop every Git Bash subtree for one sweep: a figure that
 * halves and comes back while nothing changed.
 */
export class MsysReconnector {
  /** Child identity → parent identity, for children still in the table. */
  private links = new Map<string, string>();

  constructor(private readonly ps: () => Promise<string> = runMsysPs) {}

  async reconnect(rows: ProcRow[]): Promise<ProcRow[]> {
    const byPid = new Map(rows.map((r) => [r.pid, r]));
    const orphans = rows.filter((r) => !byPid.has(r.ppid));
    if (orphans.length === 0) return rows;
    const parents = parseMsysParents(await this.ps().catch(() => ""));
    for (const row of orphans) {
      const known = this.links.get(identity(row));
      if (known === undefined || parents.has(row.pid)) continue;
      const pid = Number(known.split(":")[0]);
      const parent = byPid.get(pid);
      if (parent && identity(parent) === known) parents.set(row.pid, pid);
    }
    const out = adoptOrphans(rows, parents);
    this.links = new Map();
    out.forEach((row, i) => {
      if (row === rows[i]) return;
      this.links.set(identity(row), identity(byPid.get(row.ppid)!));
    });
    return out;
  }
}

/**
 * `ps -l` from Git for Windows, or "" without one. Not located from the
 * orphans' own command lines, though those name the right directory: that
 * would run a path chosen by whatever process happens to be in the table.
 */
async function runMsysPs(): Promise<string> {
  if (msysPs === undefined) {
    const bin = findGitUsrBin();
    msysPs = bin && join(bin, "ps.exe");
  }
  if (msysPs === null) return "";
  const res = await execBinary(msysPs, ["-l"], {
    reject: false,
    buffer: true,
    windowsHide: true,
    timeout: PS_TIMEOUT_MS,
  });
  return res.stdout ?? "";
}

let msysPs: string | null | undefined;
