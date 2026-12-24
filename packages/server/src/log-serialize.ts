/**
 * How a record becomes a line: redaction, error and field serialisation, the
 * size caps. Split out of log.ts — see that file for the why of all of it;
 * the rules that live here are the privacy half (ids and metadata only).
 */
import { LOG_RESERVED_FIELDS, asciiSafe, type LogError, type LogLevel, type LogRecord } from "@dispatch/shared";

export type LogFields = Record<string, unknown>;

/** A record serialising past this is cut down to its core fields. */
const MAX_LINE_CHARS = 16 * 1024;
const MAX_STRING = 1_000;
const MAX_MSG = 500;
const MAX_FRAMES = 12;
const MAX_DEPTH = 3;
const MAX_KEYS = 50;

/* --------------------------------------------------------------- redaction */

/**
 * Credential SHAPES, scrubbed from every string the log keeps. Defence in
 * depth, not the policy: the policy is that call sites log ids. These catch
 * what slips through inside an error message — a remote URL with its token in
 * the userinfo, an `Authorization` header echoed by a failed fetch.
 */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // https://user:token@host → https://***@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]+@/gi, "$1***@"],
  // An Authorization scheme and its credential. NOT a bare "token <word>": the
  // first version of this matched the message "token backfill imported rows".
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***"],
  // `token=…`, `password: …`, `"secret":"…"` inside a message.
  [/\b(token|secret|password|api[_-]?key)(["']?\s*[:=]\s*["']?)[^\s"'&,;]{6,}/gi, "$1$2***"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, "***"],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, "***"],
  // Dispatch's own integration tokens (`dsp_…`, see INTEGRATION_TOKEN_PREFIX).
  [/\bdsp_[A-Za-z0-9_-]{8,}/g, "***"],
  // JWTs — the session access tokens.
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "***"],
  [/([?&](?:access_token|token|key|secret|password|ticket|code|sig|signature)=)[^&\s'"]+/gi, "$1***"],
];

function redact(text: string): string {
  let out = text;
  for (const [re, to] of SECRET_PATTERNS) out = out.replace(re, to);
  return out;
}

/** A field whose NAME says it holds a credential is blanked whatever its value looks like. */
const SECRET_KEY = /(?:token|secret|password|passphrase|authorization|cookie|api_?key|credentials?)$/i;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

/* -------------------------------------------------------------- serialising */

/**
 * The frames, and nothing of the message V8 puts above them. The message goes
 * first, as a block: picked over line by line, a commit body with a stack trace
 * pasted into it had its own `at …` lines kept as frames, in front of the real ones.
 */
function framesOf(stack: unknown, message: unknown): string | undefined {
  if (typeof stack !== "string") return undefined;
  const head = typeof message === "string" ? stack.indexOf(message) : -1;
  const below = head < 0 ? stack : stack.slice(head + (message as string).length);
  const frames = below.split("\n").filter((l) => /^\s+at /.test(l)).slice(0, MAX_FRAMES).map((l) => l.trim());
  return frames.length ? redact(frames.join("\n")) : undefined;
}

/** git options whose value is the NEXT word — skipped when naming the subcommand. */
const VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

/**
 * `git status`, `gh pr` — the program and first verb of an execa error's
 * command line, never its arguments. Kept local rather than reusing
 * exec-binary's `subcommandOf`: that module logs through this one.
 */
function commandLabel(command: string): string {
  // The program is often an absolute path with a space in it — `C:\Program
  // Files\Git\cmd\git.exe`, which a plain split labelled `Program Files\Git…`.
  // execa's `escapedCommand` quotes every word with a space (so a quoted
  // `-C "C:\my repo"` stays one word too); the unquoted `command` is cut at
  // the first executable extension instead.
  let words: string[];
  if (command.includes('"')) {
    words = [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? "");
  } else {
    const ext = /\.(?:exe|cmd|bat|com)(?=\s|$)/i.exec(command);
    const cut = ext ? ext.index + ext[0].length : command.indexOf(" ");
    words = cut > 0
      ? [command.slice(0, cut), ...command.slice(cut).trim().split(" ")]
      : command.split(" ");
  }
  const program = (words[0] ?? "").split(/[\\/]/).pop()!.replace(/\.(exe|cmd|bat|com)$/i, "");
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (VALUE_OPTS.has(w)) {
      i++;
      continue;
    }
    if (!w.startsWith("-")) return `${program} ${w}`;
  }
  return program;
}

function firstLine(text: unknown): string {
  if (typeof text !== "string") return "";
  return text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
}

function isExecaError(e: Record<string, unknown>): boolean {
  return typeof e.command === "string" && ("exitCode" in e || "shortMessage" in e || "isCanceled" in e);
}

/** An error as a record field: name, message, code, frames, cause — never the payload around it. */
export function serializeError(err: unknown, depth = 0): LogError {
  try {
    if (!err || typeof err !== "object") {
      return { name: typeof err, message: clip(redact(String(err)), MAX_MSG) };
    }
    const e = err as Record<string, unknown>;
    const name = typeof e.name === "string" ? e.name : (err.constructor?.name ?? "Object");
    let message: string;
    const out: LogError = { name, message: "" };
    if (isExecaError(e)) {
      // The execa message embeds the full argv and ALL of stdout/stderr: a
      // `git commit -m …`, a `gh pr create --body …`. Keep what diagnoses.
      const why = e.timedOut ? "timed out" : e.signal ? `killed by ${String(e.signal)}`
        : typeof e.exitCode === "number" ? `exit ${e.exitCode}` : "could not start";
      const detail = firstLine(e.stderr) || (typeof e.code === "string" ? e.code : "");
      const line = typeof e.escapedCommand === "string" ? e.escapedCommand : String(e.command);
      message = `${commandLabel(line)} failed: ${why}${detail ? `: ${detail}` : ""}`;
      if (typeof e.exitCode === "number") out.exitCode = e.exitCode;
      if (e.timedOut) out.timedOut = true;
    } else if (typeof e.logMessage === "string") {
      // An HttpError whose own words quote user content says what to keep instead.
      message = e.logMessage;
    } else if (typeof e.message === "string") {
      // V8 quotes the text around a JSON fault: `Unexpected token 'x', ..."tle":"Fix x"... is
      // not valid JSON`. For a corrupt chat.json that text is the chat, so only the fault is kept.
      message = name === "SyntaxError"
        ? e.message.replace(/, (?:\.\.\.)?"[\s\S]*(?= is not valid JSON$)/, ", the input")
        : e.message;
    } else {
      let shown: string;
      try {
        shown = JSON.stringify(err) ?? String(err);
      } catch {
        shown = String(err);
      }
      message = shown;
    }
    out.message = clip(redact(message), MAX_MSG);
    if (typeof e.code === "string" || typeof e.code === "number") out.code = e.code;
    if (typeof e.statusCode === "number") out.statusCode = e.statusCode;
    const stack = framesOf(e.stack, e.message);
    if (stack) out.stack = stack;
    if (Array.isArray(e.errors)) out.errors = e.errors.length;
    if (e.cause !== undefined && depth < MAX_DEPTH) out.cause = serializeError(e.cause, depth + 1);
    return out;
  } catch {
    return { name: "Unserializable", message: "the thrown value could not be described" };
  }
}

function sanitize(key: string, value: unknown, depth: number): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "string") return SECRET_KEY.test(key) ? "[redacted]" : clip(redact(value), MAX_STRING);
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return undefined; // functions, symbols, undefined
  if (SECRET_KEY.test(key)) return "[redacted]";
  if (value instanceof Error) return serializeError(value);
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : String(value);
  if (depth >= MAX_DEPTH) return Array.isArray(value) ? `[array(${value.length})]` : "[object]";
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_KEYS).map((v) => sanitize(key, v, depth + 1));
    if (value.length > MAX_KEYS) items.push(`...${value.length - MAX_KEYS} more`);
    return items;
  }
  const out: Record<string, unknown> = {};
  let n = 0;
  for (const [k, v] of Object.entries(value)) {
    if (n++ >= MAX_KEYS) break;
    const clean = sanitize(k, v, depth + 1);
    if (clean !== undefined) out[k] = clean;
  }
  return out;
}

const RESERVED = new Set<string>(LOG_RESERVED_FIELDS);

export function normalizeFields(fields: LogFields | Error | undefined): LogFields | undefined {
  if (fields === undefined) return undefined;
  if (fields instanceof Error) return { err: fields };
  if (typeof fields !== "object" || fields === null) return { detail: fields };
  return fields;
}

export function buildRecord(
  level: LogLevel,
  scope: string,
  msg: string,
  bound: LogFields | undefined,
  fields: LogFields | undefined,
  now: number,
): LogRecord {
  const record: LogRecord = {
    time: new Date(now).toISOString(),
    level,
    scope,
    msg: clip(redact(String(msg)), MAX_MSG),
    pid: process.pid,
  };
  for (const source of [bound, fields]) {
    if (!source) continue;
    for (const [k, v] of Object.entries(source)) {
      if (v === undefined) continue;
      if (k === "err") {
        record.err = serializeError(v);
        continue;
      }
      const clean = sanitize(k, v, 0);
      if (clean !== undefined) record[RESERVED.has(k) ? `_${k}` : k] = clean;
    }
  }
  return record;
}

/** One file line. ASCII-only — the requests.log lesson about PowerShell applies to the raw file too. */
export function serialize(record: LogRecord): string {
  let line: string;
  try {
    line = asciiSafe(JSON.stringify(record));
  } catch {
    line = "";
  }
  if (line && line.length <= MAX_LINE_CHARS) return line;
  // Too big (or cyclic): keep what identifies the record and say so.
  const core: LogRecord = {
    time: record.time,
    level: record.level,
    scope: record.scope,
    msg: record.msg,
    pid: record.pid,
    ...(record.chatId ? { chatId: record.chatId } : {}),
    ...(record.projectId ? { projectId: record.projectId } : {}),
    ...(record.err ? { err: { ...record.err, stack: clip(record.err.stack ?? "", 4_000) } } : {}),
    truncated: true,
  };
  try {
    return asciiSafe(JSON.stringify(core));
  } catch {
    return asciiSafe(JSON.stringify({ time: record.time, level: record.level, scope: record.scope,
      msg: record.msg, pid: record.pid, truncated: true }));
  }
}
