/**
 * Test-only: the tape `store-recording.test.ts` writes to, and the wrappers that
 * write to it.
 *
 * Everything the store does to the outside world is put on the tape in order:
 * locks, file operations, SQL. File operations run one at a time, each starting
 * only once whatever the last one set off has settled, so the order on the tape
 * does not depend on the thread pool or on how many `await`s a call goes through.
 *
 * Its own module because `vi.mock` factories run before the test file's body.
 * Only types from the store: this file is loaded WHILE `node:fs` is being
 * mocked, and a module here that imports `node:fs` would wait for itself.
 */
import { isAbsolute } from "node:path";
import type { StateDb } from "./db.js";
import type { KeyedMutex } from "./fsq.js";

type Fn = (...args: never[]) => unknown;
type AnyFn = (...args: unknown[]) => unknown;

/** Which operation fails, counted from the start of a recording, and how. */
export interface Fault {
  nth: number;
  code: "EIO" | "ENOENT";
}

export const tape = {
  on: false,
  lines: [] as string[],
  /** Every operation that could have failed, so far. */
  ops: [] as string[],
  fault: undefined as Fault | undefined,
  /** Rows changed over handles that have since been closed; see {@link rowsChanged}. */
  closedChanges: 0,
  /** Turns a machine path into the same text everywhere. */
  portable: (s: string): string => s,
};

/** `own` is the store's one mutex. A lock on any other says so. */
export function resetTape(own: KeyedMutex, fault?: Fault): void {
  tape.lines = [];
  tape.ops = [];
  tape.fault = fault;
  tape.closedChanges = 0;
  ownMutex = own;
}

export function note(line: string): void {
  if (tape.on) tape.lines.push(line);
}

/** Count one operation, and fail it if it is the one that was asked for. */
function mayFail(what: string): void {
  if (!tape.on || tape.fault?.nth !== tape.ops.push(what) - 1) return;
  note(`^ fails with ${tape.fault.code}`);
  throw Object.assign(new Error(`${tape.fault.code}: injected into ${what}`), { code: tape.fault.code });
}

/* ------------------------------------------------------------------ files */

const nextTurn = (): Promise<void> => new Promise((r) => setImmediate(r));

let last: Promise<unknown> = Promise.resolve();
let gate: Promise<void> = Promise.resolve();

/**
 * Start several calls so that each has got as far as it can without the disk
 * before the next begins. Otherwise which of two writers comes first is decided
 * by the thread pool.
 */
export async function startTogether(calls: Array<() => Promise<void>>): Promise<void> {
  let open!: () => void;
  gate = new Promise((r) => (open = r));
  const running: Promise<void>[] = [];
  for (const call of calls) {
    running.push(call());
    await nextTurn();
  }
  open();
  await Promise.all(running);
}

/**
 * Wait until nothing is reading or writing. A list rejects on its first bad
 * record while the other reads are still queued, and those then turned up in the
 * next recording.
 */
export async function filesIdle(): Promise<void> {
  for (let seen: unknown; seen !== last; ) {
    seen = last;
    await last;
  }
}

/** The contents of a write are on the tape as what the file became, not here. */
const CONTENT_ARG: Record<string, number> = { writeFile: 1, appendFile: 1 };

const nameOf = (entry: string | { name: string }): string => (typeof entry === "string" ? entry : entry.name);

function shownArgs(op: string, args: unknown[]): string {
  return args
    .filter((_, i) => CONTENT_ARG[op] !== i)
    .map((a) => (typeof a === "string" && isAbsolute(a) ? tape.portable(a) : (JSON.stringify(a) ?? "undefined")))
    .join(", ");
}

/**
 * A virus scanner can hold a file for a moment, and the store then tries again.
 * That happened once in 2,857 recordings, and read as a difference in the store.
 */
async function whenFree<T>(run: () => Promise<T>): Promise<T> {
  for (let tries = 0; ; tries++) {
    try {
      return await run();
    } catch (err) {
      if (!["EPERM", "EACCES", "EBUSY"].includes((err as { code?: string }).code ?? "") || tries === 40) throw err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

/**
 * `stamp` sets a written file's time to the test's clock: the store reads a
 * transcript's mtime back as "last active".
 */
export function recordedFile(op: string, real: Fn, stamp: (path: string) => Promise<void>): AnyFn {
  return (...args) => {
    const run = real as unknown as (...a: unknown[]) => Promise<unknown>;
    if (!tape.on) return run(...args);
    const mine = last.then(async () => {
      await gate;
      note(`${op}(${shownArgs(op, args)})`);
      mayFail(op);
      const out = await whenFree(() => run(...args));
      // Windows lists a folder by name and Linux does not; a recording has one order.
      if (op === "readdir") (out as Array<string | { name: string }>).sort((a, b) => (nameOf(a) < nameOf(b) ? -1 : 1));
      const written = op === "copyFile" ? args[1] : op in CONTENT_ARG ? args[0] : undefined;
      if (typeof written === "string") await stamp(written);
      return out;
    });
    last = mine.then(nextTurn, nextTurn);
    return mine;
  };
}

export function recordedSync(op: string, real: Fn): AnyFn {
  return (...args) => {
    note(`${op}(${shownArgs(op, args)})`);
    return (real as unknown as AnyFn)(...args);
  };
}

/* ------------------------------------------------------- locks and the database */

let ownMutex: KeyedMutex | undefined;

/** How many rows a store has inserted, updated or deleted, by SQLite's own count. */
export function rowsChanged(db: StateDb): number {
  if (!db.isOpen) return tape.closedChanges;
  return tape.closedChanges + Number(db.open().prepare("SELECT total_changes() AS n").get()!.n);
}

/**
 * Wrap the lock and the database handle. Two mutexes that use the same key are
 * two locks, and the key alone would not show it, so a lock taken on any but the
 * store's own is named differently. Takes the two PROTOTYPES, for the reason at
 * the top.
 */
export function recordLocksAndSql(mutex: KeyedMutex, db: StateDb): () => void {
  const { run } = mutex;
  const { prepare, tx, open, close } = db;

  mutex.run = function <T>(this: KeyedMutex, key: string, task: () => Promise<T>): Promise<T> {
    if (!tape.on) return run.call(this, key, task) as Promise<T>;
    const name = `${this === ownMutex ? "lock" : "lock on ANOTHER mutex"} ${key}`;
    note(`ask ${name}`);
    return run.call(this, key, async () => {
      note(`${name} {`);
      try {
        return await task();
      } finally {
        note(`} ${name}`);
      }
    }) as Promise<T>;
  };

  db.prepare = function (sql) {
    const stmt = prepare.call(this, sql);
    if (!tape.on) return stmt;
    return new Proxy(stmt, {
      get(target, how) {
        const value = Reflect.get(target, how, target) as unknown;
        if (typeof value !== "function") return value;
        return (...params: unknown[]) => {
          note(`${String(how)} ${sql} ${tape.portable(JSON.stringify(params))}`);
          mayFail("SQL");
          return (value as AnyFn).apply(target, params);
        };
      },
    });
  };
  db.tx = function <T>(this: StateDb, fn: () => T): T {
    note("tx {");
    try {
      const out = tx.call(this, fn) as T;
      note("} commit");
      return out;
    } catch (err) {
      note("} rollback");
      throw err;
    }
  };
  db.open = function () {
    if (this.isOpen) return open.call(this);
    note("open database");
    const handle = open.call(this);
    // Waiting for the disk was most of the full recording's time on Windows.
    handle.exec("PRAGMA synchronous = OFF");
    return handle;
  };
  db.close = function () {
    note(this.isOpen ? "close database" : "close database (not open)");
    tape.closedChanges = rowsChanged(this);
    close.call(this);
  };

  return () => {
    mutex.run = run;
    Object.assign(db, { prepare, tx, open, close });
  };
}
