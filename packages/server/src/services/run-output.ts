/**
 * What one terminal run printed, held until somebody asks — BOUNDED.
 *
 * This was a bare `string[]` every line was pushed onto. A backgrounded command
 * has no deadline and may never end, so a chatty dev server left up for days
 * grew that array for its whole life, to hand over its last 12 lines once.
 * Scrollback and the persisted transcript are separate and have their own caps.
 */

/** A foreground result keeps this much of its start… */
export const RUN_HEAD_CHARS = 256 * 1024;
/**
 * …and this much of its end, which is where a build says what went wrong.
 * Together ~1.25M characters: about ten times what an agent's tool result can
 * carry, so no result anyone could have read in full is shortened.
 */
export const RUN_TAIL_CHARS = 1024 * 1024;

/** A foreground line may grow this long before its newline arrives. */
export const RUN_PARTIAL_CHARS = 1024 * 1024;
/**
 * The same for output nobody is waiting on as one result. Smaller because a
 * progress bar that redraws with a bare `\r` never sends a newline at all, and
 * each piece cut off it becomes a scrollback line of this size.
 */
export const IDLE_PARTIAL_CHARS = 64 * 1024;

export class RunOutput {
  private readonly head: string[] = [];
  private headChars = 0;
  /** Live from `start`; what precedes it is dropped and swept out in batches. */
  private tail: string[] = [];
  private start = 0;
  private tailChars = 0;
  private droppedLines = 0;
  private droppedChars = 0;

  private constructor(
    private readonly max: { headChars: number; tailChars: number; tailLines: number },
    /** Longest unterminated line to buffer for this run. */
    readonly partialChars: number,
  ) {}

  /** For a run whose caller gets the output back. */
  static foreground(): RunOutput {
    return new RunOutput(
      { headChars: RUN_HEAD_CHARS, tailChars: RUN_TAIL_CHARS, tailLines: Infinity },
      RUN_PARTIAL_CHARS,
    );
  }

  /** For a run nobody waits on: only its last `lines` are ever asked for. */
  static background(lines: number): RunOutput {
    return new RunOutput({ headChars: 0, tailChars: Infinity, tailLines: lines }, IDLE_PARTIAL_CHARS);
  }

  push(line: string): void {
    const size = line.length + 1; // the newline it is joined back with
    if (this.tail.length === 0 && this.headChars + size <= this.max.headChars) {
      this.head.push(line);
      this.headChars += size;
      return;
    }
    this.tail.push(line);
    this.tailChars += size;
    // Never the line just pushed, however long: an empty tail would claim the
    // command ended in silence.
    while (
      this.tail.length - this.start > 1 &&
      (this.tailChars > this.max.tailChars || this.tail.length - this.start > this.max.tailLines)
    ) {
      const gone = this.tail[this.start]!.length + 1;
      this.tail[this.start++] = ""; // released now, not at the next sweep
      this.tailChars -= gone;
      this.droppedLines += 1;
      this.droppedChars += gone;
    }
    // Batched: a `shift()` per line is quadratic on an array this long.
    if (this.start > 1024 && this.start * 2 > this.tail.length) {
      this.tail = this.tail.slice(this.start);
      this.start = 0;
    }
  }

  /** The whole result. Word for word what was printed unless something was dropped, and then it says so. */
  text(): string {
    const gap = this.droppedLines
      ? [
          `[… ${this.droppedLines} lines (${this.droppedChars} characters) left out here: more output than one ` +
            `result keeps. Everything above and below this line is complete; to see the rest, send the output to a file.]`,
        ]
      : [];
    return [...this.head, ...gap, ...this.tail.slice(this.start)].join("\n");
  }

  /** The last `n` lines, fewer if fewer were kept. */
  last(n: number): string[] {
    const tail = this.tail.slice(this.start).slice(-n);
    return tail.length < n ? [...this.head.slice(tail.length - n), ...tail] : tail;
  }
}

/**
 * Split buffered stream text into whole lines and the unfinished rest.
 *
 * The rest is bounded by `limit`: past it, the front is cut off as a line of its
 * own. The last `marker.length` characters stay behind so a sentinel arriving in
 * two chunks is never cut in half, and a rest already holding the marker is left
 * alone — its newline is the next thing coming.
 */
export function takeLines(
  text: string,
  limit: number,
  marker = "",
): { lines: string[]; rest: string } {
  const lines = text.split("\n");
  let rest = lines.pop() ?? "";
  for (let i = 0; i < lines.length; i++) lines[i] = lines[i]!.replace(/\r$/, "");
  if (rest.length > limit && !(marker && rest.includes(marker))) {
    let cut = rest.length - marker.length;
    // Not between the halves of a surrogate pair: that prints two broken characters.
    if ((rest.charCodeAt(cut - 1) & 0xfc00) === 0xd800) cut -= 1;
    lines.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  return { lines, rest };
}
