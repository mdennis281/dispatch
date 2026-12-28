/**
 * Reading a command line roughly the way its shell will: which programs it
 * starts, with which arguments, and which folder it has moved to by then.
 *
 * WHY this exists. The trunk guard used to split the text on `&&`, `;`, `|` and
 * newlines and look at each piece. That knew nothing of folders, so an agent in
 * the primary checkout was refused `cd <its worktree> && git commit` although
 * the commit went to its own branch, and every agent learned to commit through
 * the one tool the guard did not read. And it knew nothing of quotes, so a
 * commit MESSAGE with `git push origin main` on a line of its own was refused as
 * a push.
 *
 * Not a shell, and not meant to become one. It knows quotes, heredocs and
 * here-strings, `$( )`, subshells, `cd` and its cousins, variables set to plain
 * text in the same command, and a script handed to another shell (`bash -c`).
 * It runs nothing and looks nothing up. Whatever it cannot follow it calls
 * unreadable, never guesses, and leaves the caller to decide what that means.
 */

/** Which rules the text follows. Both spell most things alike; quoting and escapes differ. */
export type ShellDialect = "posix" | "powershell";

/**
 * The folder changes made so far, oldest first, each relative to the one before.
 * Empty is where the shell started. Null is a move that could not be read.
 */
export type ShellMoves = readonly string[] | null;

/** One program a command line starts. */
export interface ShellCall {
  /** Lowercased, without its folder or `.exe`. */
  exe: string;
  /** Its arguments, quotes removed. A part only the shell can know stays as written (`$BRANCH`, `$()`). */
  args: string[];
  /** Where it runs. */
  moves: ShellMoves;
}

/** Every program `command` starts, in order, those inside `$( )`, subshells and `bash -c` included. */
export function readShellCalls(command: string, dialect: ShellDialect = "posix"): ShellCall[] {
  const calls: ShellCall[] = [];
  try {
    new ShellReader(command, dialect, { calls, vars: new Map(), place: { moves: [], last: null, stack: [] }, depth: 0 }).read();
    return calls;
  } catch (err) {
    if (!(err instanceof Unreadable)) throw err;
    return roughCalls(command);
  }
}

/** `moves` with one more folder change on the end. An absolute one starts afresh, so it is known again. */
export function moveTo(moves: ShellMoves, target: string): ShellMoves {
  if (!target || /[$`*?%]/.test(target)) return null;
  if (/^(?:[\\/]|[A-Za-z]:|~(?:[\\/]|$))/.test(target)) return [target];
  // `~name`, somebody else's home.
  if (target.startsWith("~")) return null;
  return moves && moves.length < MAX_MOVES ? [...moves, target] : null;
}

/** The text cannot be followed: a quote that never closes, or nesting past any sane depth. */
class Unreadable extends Error {}

/**
 * The split used before this reader, for text it cannot follow. The guard has to
 * go on refusing what it always did there, but which folder it is in is unknown.
 */
function roughCalls(command: string): ShellCall[] {
  return command.split(/\|\||&&|[;\n|]/).flatMap((piece) => {
    const [exe, ...args] = (piece.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((t) => t.replace(/^(["'])(.*)\1$/, "$2"));
    return exe ? [{ exe: programName(exe), args, moves: null }] : [];
  });
}

function programName(word: string): string {
  return (word.split(/[\\/]/).pop() ?? "").replace(/\.exe$/i, "").toLowerCase();
}

/** Where a shell is, and the ways back `cd -` and `popd` know. */
interface Place {
  moves: ShellMoves;
  last: ShellMoves;
  stack: ShellMoves[];
}

/** What a script and the scripts inside it share. `place` is replaced by a copy where a shell has its own. */
interface Shared {
  calls: ShellCall[];
  vars: Map<string, string>;
  place: Place;
  depth: number;
}

const copy = (p: Place): Place => ({ ...p, stack: [...p.stack] });

/** Stands for text only the shell can know. The `$` is what marks a path unreadable. */
const COMPUTED = "$()";

/**
 * This runs on the server's one thread before every command of every chat, so no
 * text may make it slow. A real command comes nowhere near any of these.
 */
const MAX_DEPTH = 24;
const MAX_MOVES = 50;
/** Longest variable kept: it is only ever wanted as a path, and `A=$A$A` doubles. */
const MAX_VALUE = 1000;

/** Words that come before a command without being one. */
const LEAD_INS = new Set([
  "if", "then", "elif", "else", "do", "while", "until", "!", "time",
  "command", "builtin", "exec", "env", "nohup", "sudo", "timeout",
]);

const GO = new Set(["cd", "chdir", "sl", "set-location"]);
const PUSH = new Set(["pushd", "push-location"]);
const POP = new Set(["popd", "pop-location"]);
const EVAL = new Set(["eval", "iex", "invoke-expression"]);
const POSIX_SHELLS = new Set(["bash", "sh", "zsh", "dash"]);
const POWERSHELLS = new Set(["powershell", "pwsh"]);

const ASSIGNMENT = /^([A-Za-z_]\w*)=([\s\S]*)$/;

class ShellReader {
  private i = 0;
  /** The command being read. Replaced, never emptied, so a heredoc can tell whose it is. */
  private words: string[] = [];
  /** The variable this command's result goes to (PowerShell's `$x = …`). */
  private into?: string;
  private heredocs: { end: string; tabs: boolean; owner: string[] }[] = [];
  /** What ends the list being read: `)`, a backtick, or nothing. */
  private close = "";
  private readonly ps: boolean;

  constructor(private readonly src: string, private readonly dialect: ShellDialect, private readonly shared: Shared) {
    this.ps = dialect === "powershell";
    if (shared.depth > MAX_DEPTH) throw new Unreadable();
  }

  /** Commands up to `this.close`, or the end of the text. */
  read(): void {
    for (;;) {
      this.take(this.ps ? /(?:[ \t]|`\r?\n)+/y : /(?:[ \t]|\\\r?\n)+/y);
      const c = this.src[this.i];
      if (c === undefined) {
        if (this.close) throw new Unreadable();
        return this.end();
      }
      if (c === this.close) {
        this.i++;
        return this.end();
      }
      if (c === "\n") {
        this.i++;
        this.end(this.heredocBodies());
      } else if (c === "#") {
        this.take(/[^\n]*/y);
      } else if (this.ps && this.take(/<#/y)) {
        this.i = this.after("#>");
      } else if (this.redirect()) {
        // `2>&1`, `> file`: where output goes, not an argument.
      } else if (c === "(") {
        this.i++;
        this.nested(")");
        this.words.push(COMPUTED);
      } else if (";|&)\r".includes(c) || (this.ps && "{}".includes(c))) {
        this.i++;
        if (c !== "\r") this.end();
      } else if (this.ps && !this.words.length && this.into === undefined && this.assignment()) {
        // What follows is read as a command: `$out = git commit …` runs one.
      } else {
        const word = this.word();
        // `{ …; }` and a function's body. Only a word of its own is a brace to bash.
        if (!this.ps && (word === "{" || word === "}")) this.end();
        else this.words.push(word);
      }
    }
  }

  /** A list inside this one. Bash gives it a shell of its own, so its `cd` ends with it; PowerShell does not. */
  private nested(close: string): void {
    const { words, into, heredocs, close: outer } = this;
    const { place } = this.shared;
    this.words = [];
    this.into = undefined;
    this.heredocs = [];
    this.close = close;
    if (++this.shared.depth > MAX_DEPTH) throw new Unreadable();
    if (!this.ps) this.shared.place = copy(place);
    this.read();
    this.shared.place = place;
    this.shared.depth--;
    Object.assign(this, { words, into, heredocs, close: outer });
  }

  /* ------------------------------------------------------------- words */

  private word(): string {
    const start = this.i;
    let out = "";
    for (;;) {
      const c = this.src[this.i];
      if (c === undefined || " \t\r\n;|&<>()".includes(c) || (this.ps && "{}".includes(c))) return out;
      if (c === "`" && (this.close === "`" || (this.ps && /\r?\n/y.test(this.src.slice(this.i + 1, this.i + 3))))) return out;
      if (this.ps && this.i === start && c === "@") {
        const here = this.hereString();
        if (here !== null) return here;
      }
      if (c === "'") out += this.singleQuoted();
      else if (c === '"') out += this.doubleQuoted();
      else if (c === "$") out += this.dollar(false);
      else if (c === "`" && !this.ps) out += this.backticks();
      else if (c === (this.ps ? "`" : "\\")) {
        const next = this.src[this.i + 1] ?? "";
        if (next !== "\n") out += next;
        this.i += 2;
      } else {
        out += c;
        this.i++;
      }
    }
  }

  private singleQuoted(): string {
    const from = this.i + 1;
    this.i = this.after("'", from);
    const text = this.src.slice(from, this.i - 1);
    // PowerShell writes a quote inside quotes twice.
    return this.ps && this.src[this.i] === "'" ? `${text}'${this.singleQuoted()}` : text;
  }

  private doubleQuoted(): string {
    let out = "";
    this.i++;
    for (;;) {
      const c = this.src[this.i];
      if (c === undefined) throw new Unreadable();
      if (c === "$") {
        out += this.dollar(true);
        continue;
      }
      if (c === "`" && !this.ps) {
        out += this.backticks();
        continue;
      }
      this.i++;
      const next = this.src[this.i] ?? "";
      if (c === '"') {
        if (!this.ps || next !== '"') return out;
        out += '"';
        this.i++;
      } else if (c === (this.ps ? "`" : "\\")) {
        // Bash keeps the backslash before anything it need not escape, so "C:\Users" survives.
        out += this.ps || '"\\$`'.includes(next) ? next : next === "\n" ? "" : `\\${next}`;
        this.i++;
      } else out += c;
    }
  }

  private backticks(): string {
    this.i++;
    this.nested("`");
    return COMPUTED;
  }

  /** `$name`, `${name}`, `$( )` or bash's `$'…'`, from the `$` on. */
  private dollar(quoted: boolean): string {
    if (this.take(/\$\(/y)) {
      this.nested(")");
      return COMPUTED;
    }
    if (!this.ps && !quoted && this.take(/\$(?=')/y)) return this.ansiQuoted();
    const start = this.i;
    let name: string;
    if (this.src[start + 1] === "{") {
      this.i = this.after("}");
      name = this.src.slice(start + 2, this.i - 1);
    } else {
      this.i++;
      name = this.take(this.ps ? /(?:env:)?\w+/iy : /\w+/y)?.[0] ?? "";
      if (!name) return "$";
    }
    const written = this.src.slice(start, this.i);
    // `$x.Path` and `$x[0]` are parts of `$x`, which only PowerShell can take apart.
    if (this.ps && !quoted && /^(?:\.\w|\[)/.test(this.src.slice(this.i, this.i + 2))) return written;
    return this.lookup(name) ?? written;
  }

  private ansiQuoted(): string {
    let out = "";
    for (this.i++; ; this.i++) {
      let c = this.src[this.i];
      if (c === "'") break;
      if (c === "\\") {
        c = this.src[++this.i];
        if (c === "n") c = "\n";
      }
      if (c === undefined) throw new Unreadable();
      out += c;
    }
    this.i++;
    return out;
  }

  private lookup(name: string): string | undefined {
    const known = this.shared.vars.get(this.varKey(name));
    if (known !== undefined) return known;
    if (/^(?:home|env:userprofile)$/i.test(name)) return "~";
    return !this.ps && name === "PWD" ? "." : undefined;
  }

  private varKey(name: string): string {
    return this.ps ? name.toLowerCase() : name;
  }

  private remember(key: string, value: string): void {
    this.shared.vars.set(key, value.length > MAX_VALUE ? COMPUTED : value);
  }

  /** PowerShell's `@'…'@`, or null when this `@` starts something else. */
  private hereString(): string | null {
    const m = this.take(/@(['"])[ \t]*\r?\n/y);
    if (!m) return null;
    const from = this.i;
    // The end mark sits at the start of a line, which may be the very first.
    this.i = this.after(`\n${m[1]}@`, from - 1);
    return this.src.slice(from, Math.max(from, this.i - 3));
  }

  /* -------------------------------------------- redirections, heredocs */

  private redirect(): boolean {
    const m = this.take(/(?:\d{1,3}|\*|&)?(<<<|<<-?|>>|>\||[<>]&|<>|[<>])/y);
    if (!m) return false;
    // `<( … )` is a command; the list above reads it.
    if (this.src[this.i] === "(") return true;
    this.take(/[ \t]+/y);
    const target = this.word();
    if (!this.ps && (m[1] === "<<" || m[1] === "<<-")) {
      this.heredocs.push({ end: target, tabs: m[1] === "<<-", owner: this.words });
    }
    return true;
  }

  /** Step over the bodies of the heredocs this line opened. Returns the one fed to the command still being read. */
  private heredocBodies(): string | undefined {
    let mine: string | undefined;
    for (const { end, tabs, owner } of this.heredocs.splice(0)) {
      const lines: string[] = [];
      while (this.i < this.src.length) {
        const line = (this.take(/[^\n]*\n?/y)?.[0] ?? "").replace(/\r?\n$/, "");
        if ((tabs ? line.replace(/^\t+/, "") : line) === end) break;
        lines.push(line);
      }
      if (owner === this.words) mine = lines.join("\n");
    }
    return mine;
  }

  /* ---------------------------------------------------------- commands */

  private assignment(): boolean {
    const m = this.take(/\$(?:(?:script|global|local):)?((?:env:)?\w+)[ \t]*=(?!=)/iy);
    if (m) this.into = this.varKey(m[1] ?? "");
    return m !== null;
  }

  /** The command read so far is complete. */
  private end(stdin?: string): void {
    const { words, into } = this;
    this.words = [];
    this.into = undefined;
    if (into !== undefined) this.remember(into, words.length === 1 ? (words[0] ?? COMPUTED) : COMPUTED);

    let at = 0;
    for (; at < words.length; at++) {
      const word = words[at] ?? "";
      const set = this.ps ? null : ASSIGNMENT.exec(word);
      if (set) this.remember(set[1] ?? "", set[2] ?? "");
      else if (LEAD_INS.has(word)) {
        while (words[at + 1]?.startsWith("-")) at++;
        if (word === "timeout") at++;
      } else break;
    }
    const [first, ...args] = words.slice(at);
    if (first === undefined) return;
    this.run(programName(first), args, stdin);
  }

  private run(exe: string, args: string[], stdin: string | undefined): void {
    const { place, calls } = this.shared;
    if (GO.has(exe) || PUSH.has(exe) || POP.has(exe)) return this.move(exe, args);
    if (exe === "export") {
      for (const arg of args) {
        const set = ASSIGNMENT.exec(arg);
        if (set) this.remember(set[1] ?? "", set[2] ?? "");
      }
      return;
    }
    if (EVAL.has(exe)) return this.script(args.join(" "), this.dialect, place);
    if (POSIX_SHELLS.has(exe)) {
      const c = args.findIndex((a) => /^-[a-z]*c$/.test(a));
      const text = c >= 0 ? args[c + 1] : args.some((a) => !a.startsWith("-")) ? undefined : stdin;
      if (text !== undefined) this.script(text, "posix", copy(place));
      return;
    }
    if (POWERSHELLS.has(exe) || exe === "cmd") {
      const c = args.findIndex((a) => (exe === "cmd" ? /^\/{1,2}c$/i : /^-c(?:ommand)?$/i).test(a));
      // cmd's own quoting is closer to PowerShell's than to bash's: a backslash is a letter.
      if (c >= 0) this.script(args.slice(c + 1).join(" "), "powershell", copy(place));
      return;
    }
    calls.push({ exe, args, moves: place.moves });
  }

  private script(text: string, dialect: ShellDialect, place: Place): void {
    const { calls, vars, depth } = this.shared;
    new ShellReader(text, dialect, { calls, vars, place, depth: depth + 1 }).read();
  }

  private move(exe: string, args: string[]): void {
    const { place } = this.shared;
    // `cd -`, `Set-Location -LiteralPath X`, and cmd's `cd /d X` (in Git Bash `/d` is a drive).
    const target = args.find((a) => !(this.ps ? /^(?:-.+|\/d)$/i : /^-.+$/).test(a));
    const from = place.moves;
    if (POP.has(exe)) place.moves = place.stack.pop() ?? null;
    else if (target === "-") place.moves = place.last;
    else if (target === undefined) place.moves = this.ps || PUSH.has(exe) ? null : ["~"];
    else place.moves = moveTo(from, target);
    if (PUSH.has(exe)) place.stack.push(from);
    place.last = from;
  }

  /* ----------------------------------------------------------- reading */

  /** Match `re` (sticky) here and step over it. */
  private take(re: RegExp): RegExpExecArray | null {
    re.lastIndex = this.i;
    const m = re.exec(this.src);
    if (m) this.i = re.lastIndex;
    return m;
  }

  /** The position just past the next `mark`. */
  private after(mark: string, from = this.i): number {
    const at = this.src.indexOf(mark, from);
    if (at < 0) throw new Unreadable();
    return at + mark.length;
  }
}
