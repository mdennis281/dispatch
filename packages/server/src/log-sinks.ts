/**
 * Where a line goes: `server.log` (batched, rotated) and the console echo.
 * Split out of log.ts — see that file for the invariants both honour.
 */
import { appendFileSync, renameSync, rmSync, statSync } from "node:fs";
import { appendFile, rename, rm, stat } from "node:fs/promises";
import { formatLogRecord, logLevelRank, type LogRecord } from "@dispatch/shared";
import { serialize } from "./log-serialize.js";

/** Buffered-but-unwritten ceiling. Past it lines are dropped and the loss is recorded. */
const MAX_BUFFER_CHARS = 4 * 1024 * 1024;

/* ------------------------------------------------------------------- sinks */

/**
 * Batched, serialised appends to `server.log`, with rotation.
 *
 * Lines are buffered and written once per macrotask turn (`setImmediate`), so a
 * burst of records is one `appendFile`, not one per line, and nothing on the
 * hot path waits for the disk. A rotation never interleaves with a write
 * because both run on the one promise chain.
 */
export class FileSink {
  private buf: string[] = [];
  private chars = 0;
  private size: number | undefined;
  private chain: Promise<void> = Promise.resolve();
  private scheduled = false;
  /** Lines dropped (buffer full, or a failed write) since the last successful one. */
  private lost = 0;
  private lostWhy = "";

  constructor(
    readonly file: string,
    private readonly maxBytes: number,
    private readonly generations: number,
  ) {}

  write(line: string): void {
    if (this.chars + line.length > MAX_BUFFER_CHARS) {
      this.lost++;
      this.lostWhy ||= "buffer full";
      return;
    }
    this.buf.push(line);
    this.chars += line.length + 1;
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => this.kick());
  }

  private kick(): void {
    this.scheduled = false;
    this.chain = this.chain.then(() => this.drain()).catch(() => undefined);
  }

  /** Everything buffered, with a note of any loss first, as one chunk. */
  private take(): { chunk: string; lines: number } {
    const lines = this.buf;
    this.buf = [];
    this.chars = 0;
    if (this.lost) {
      lines.unshift(serialize({ time: new Date().toISOString(), level: "warn", scope: "log",
        msg: "log lines lost", pid: process.pid, lost: this.lost, why: this.lostWhy }));
    }
    return { chunk: lines.join("\n") + "\n", lines: lines.length };
  }

  private async drain(): Promise<void> {
    if (this.buf.length === 0) return;
    const { chunk, lines } = this.take();
    try {
      this.size ??= await stat(this.file).then((s) => s.size, () => 0);
      if (this.size > 0 && this.size + chunk.length > this.maxBytes) await this.rotate();
      await appendFile(this.file, chunk, "utf8");
      // ASCII only (see `serialize`), so characters are bytes.
      this.size += chunk.length;
      this.lost = 0;
      this.lostWhy = "";
    } catch (err) {
      this.lost += lines;
      this.lostWhy = (err as NodeJS.ErrnoException).code ?? "write failed";
    }
  }

  /**
   * `server.log` → `.1` → … → `.N`, dropping the oldest. `rm` before each
   * `rename` for the reason crash-log.ts gives: a destination held open (a
   * tail, an editor, a scanner) makes the rename fail with EPERM, and a failed
   * rotation is unbounded growth. A rotation that fails anyway still resets the
   * count, so it is retried after another `maxBytes` rather than on every write.
   */
  private async rotate(): Promise<void> {
    for (let g = this.generations; g >= 1; g--) {
      const from = g === 1 ? this.file : `${this.file}.${g - 1}`;
      try {
        await rm(`${this.file}.${g}`, { force: true });
        await rename(from, `${this.file}.${g}`);
      } catch {
        /* absent generation, or a locked file — the append is what matters */
      }
    }
    this.size = 0;
  }

  private rotateSync(): void {
    for (let g = this.generations; g >= 1; g--) {
      const from = g === 1 ? this.file : `${this.file}.${g - 1}`;
      try {
        rmSync(`${this.file}.${g}`, { force: true });
        renameSync(from, `${this.file}.${g}`);
      } catch {
        /* as above */
      }
    }
    this.size = 0;
  }

  /** Resolves once everything buffered so far is on disk (or given up on). */
  flush(): Promise<void> {
    if (this.buf.length) this.kick();
    return this.chain;
  }

  /**
   * Write what is buffered NOW, synchronously — the exit and crash paths, where
   * an async append loses the race against the process ending (the reason
   * crash-log.ts uses `appendFileSync`). An async append already in flight may
   * land after this; order across the two is the one thing given up.
   */
  flushSync(): void {
    if (this.buf.length === 0) return;
    const { chunk } = this.take();
    try {
      if (this.size === undefined) {
        try {
          this.size = statSync(this.file).size;
        } catch {
          this.size = 0;
        }
      }
      if (this.size > 0 && this.size + chunk.length > this.maxBytes) this.rotateSync();
      appendFileSync(this.file, chunk, "utf8");
      this.size += chunk.length;
    } catch {
      /* nothing left to try on the way out */
    }
  }
}

/**
 * Human-readable echo to stdout/stderr — what `pnpm dev` shows and what lands
 * in the installed app's `boot-<port>.log`, whose tail `launch.py` copies into
 * a failed boot's report.
 *
 * Latched dead on the first stream `error`: under a launcher whose pipe has no
 * reader the failure is an ASYNC `error` event, which try/catch never sees and
 * which, unhandled, is an uncaught exception — the loop crash-log.ts documents.
 */
export class ConsoleSink {
  private dead = false;
  private readonly onError = (): void => {
    this.dead = true;
  };
  private readonly streams = [process.stdout, process.stderr];

  constructor(private readonly minRank: number) {
    for (const s of this.streams) s.on("error", this.onError);
  }

  write(record: LogRecord): void {
    if (this.dead) return;
    const rank = logLevelRank(record.level);
    if (rank < this.minRank) return;
    const loud = rank >= logLevelRank("warn");
    try {
      const text = formatLogRecord(record, { time: "short", stack: loud }) + "\n";
      (loud ? process.stderr : process.stdout).write(text);
    } catch {
      this.dead = true;
    }
  }

  close(): void {
    for (const s of this.streams) s.off("error", this.onError);
  }
}
