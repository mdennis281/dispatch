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

/** A line this long is cut where the cap falls instead of being kept or dropped whole. */
const OVERSIZED_CHARS = 64 * 1024;

/** `at`, moved so a cut there does not land between the halves of a surrogate pair. */
function between(text: string, at: number): number {
  return (text.charCodeAt(at - 1) & 0xfc00) === 0xd800 ? at + 1 : at;
}

export class RunOutput {
  /** Both hold pieces of the stream, newline included; one without is a line still going. */
  private readonly head: string[] = [];
  private headChars = 0;
  /** Live from `start`; what precedes it is dropped and swept out in batches. */
  private tail: string[] = [];
  private start = 0;
  private tailChars = 0;
  private droppedLines = 0;
  private droppedChars = 0;
  /** The kept end begins partway through a line. */
  private resumesMidLine = false;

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

  /** Add a line, or with `ended: false` a piece of one whose rest is still to come. */
  push(text: string, ended = true): void {
    let piece = ended ? `${text}\n` : text;
    if (this.tail.length === 0) {
      const room = this.max.headChars - this.headChars;
      if (piece.length <= room) {
        this.head.push(piece);
        this.headChars += piece.length;
        return;
      }
      if (room > 1 && piece.length > OVERSIZED_CHARS) {
        const at = between(piece, room - 1);
        this.head.push(piece.slice(0, at));
        this.headChars += at;
        piece = piece.slice(at);
      }
    }
    this.tail.push(piece);
    this.tailChars += piece.length;
    this.trim();
  }

  private trim(): void {
    for (;;) {
      const over = this.tailChars - this.max.tailChars;
      const count = this.tail.length - this.start;
      if (over <= 0 && count <= this.max.tailLines) break;
      const first = this.tail[this.start]!;
      // An oversized line gives up only the excess. Dropped whole, a 1.3M line
      // that arrived in two pieces came back as its last 186K.
      const partial = first.length > over && over > 0 && (count === 1 || first.length > OVERSIZED_CHARS);
      const gone = partial ? between(first, over) : first.length;
      if (partial) this.tail[this.start] = first.slice(gone);
      else this.tail[this.start++] = ""; // released now, not at the next sweep
      this.tailChars -= gone;
      this.droppedChars += gone;
      const endedLine = !partial && first.endsWith("\n");
      if (endedLine) this.droppedLines += 1;
      this.resumesMidLine = !endedLine;
    }
    // Batched: a `shift()` per line is quadratic on an array this long.
    if (this.start > 1024 && this.start * 2 > this.tail.length) {
      this.tail = this.tail.slice(this.start);
      this.start = 0;
    }
  }

  /** The whole result. Word for word what was printed unless something was dropped, and then it says so. */
  text(): string {
    const head = this.head.join("");
    const tail = this.tail.slice(this.start).join("");
    const all = this.droppedChars ? `${head}${head && !head.endsWith("\n") ? "\n" : ""}${this.gap()}\n${tail}` : head + tail;
    return all.endsWith("\n") ? all.slice(0, -1) : all;
  }

  private gap(): string {
    const lines = this.droppedLines ? `${this.droppedLines} lines, ` : "";
    return (
      `[… ${lines}${this.droppedChars} characters left out here: more output than one result keeps. ` +
      (this.resumesMidLine ? "The text below starts PARTWAY THROUGH A LINE. " : "") +
      `To see all of it, send the output to a file.]`
    );
  }

  /** The last `n` lines, fewer if fewer were kept. */
  last(n: number): string[] {
    return [...this.head, ...this.tail.slice(this.start)].slice(-n).map((l) => l.replace(/\n$/, ""));
  }
}

/**
 * Split buffered stream text into whole lines and the unfinished rest.
 *
 * The rest is bounded by `limit`: past it, the front comes back as `cut`, a piece
 * of a line that is still going. The last `marker.length` characters stay behind
 * so a sentinel arriving in two chunks is never cut in half, and a rest already
 * holding the marker is left alone — its newline is the next thing coming.
 */
export function takeLines(
  text: string,
  limit: number,
  marker = "",
): { lines: string[]; cut?: string; rest: string } {
  const lines = text.split("\n");
  const rest = lines.pop() ?? "";
  for (let i = 0; i < lines.length; i++) lines[i] = lines[i]!.replace(/\r$/, "");
  if (rest.length <= limit || (marker && rest.includes(marker))) return { lines, rest };
  const at = between(rest, rest.length - marker.length - 1);
  return { lines, cut: rest.slice(0, at), rest: rest.slice(at) };
}
