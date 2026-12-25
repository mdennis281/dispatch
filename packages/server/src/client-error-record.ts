/**
 * From what a browser sent to what the log may keep.
 *
 * The log's rule is ids and metadata only (log.ts), and an error's message is the one
 * part of a crash report that can break it: an engine quotes what it choked on. A chat
 * that fails to parse comes back as `Unexpected token 'x', ..."the chat"... is not valid
 * JSON`, a half-typed search as `Invalid regular expression: /the search/`. So quoted
 * text is kept only where it reads as an identifier (`reading 'status'` is the most
 * useful word in most crashes), an address loses its query, and a stack is rebuilt from
 * its locations instead of being copied.
 *
 * Done here and not in the browser, because this is the side that must hold: anybody
 * signed in may post.
 */
import type { ClientErrorReport } from "@dispatch/shared";
import { logger, type LogFields } from "./log.js";

const log = logger("client");

const MAX_MESSAGE = 300;
const MAX_LINE = 500;
const MAX_COMPONENTS = 6;

/** What may stay between quotation marks: a name in the code, the kind of an object, or nothing. */
const quotable = (text: string) => text === "" || IDENTIFIER.test(text) || OBJECT_KIND.test(text);
/** How V8 names an object it will not print. */
const OBJECT_KIND = /^(?:#<[\w$]{1,40}>|\[object [\w$]{1,40}\])$/;
const IDENTIFIER = /^[A-Za-z_$][\w$]{0,39}(?:[.-][A-Za-z_$][\w$]{0,39}){0,4}$/;
const QUOTES = ['"', "'", "`"];
const wordy = (c: string | undefined) => c !== undefined && /\w/.test(c);

/** Replace what `quote` encloses, unless every piece of it is an identifier. */
function unquote(line: string, quote: string): string {
  const marks: number[] = [];
  for (let i = 0; i < line.length; i++) {
    // The one in "can't" is an apostrophe.
    if (line[i] === quote && !(wordy(line[i - 1]) && wordy(line[i + 1]))) marks.push(i);
  }
  const first = marks[0];
  if (first === undefined) return line;
  const odd = marks.length % 2 === 1;
  const plain = !odd && marks.every((at, k) => k % 2 === 1 || quotable(line.slice(at + 1, marks[k + 1])));
  if (plain) return line;
  // All of it, first mark to last: which marks pair up is a guess once the text has
  // quotes of its own. A mark with no partner opened something that was cut off.
  const end = odd ? line.length : marks[marks.length - 1]! + 1;
  return `${line.slice(0, first)}${quote}…${quote}${line.slice(end)}`;
}

/**
 * The two faults whose message holds the input itself, with no marks around it that
 * can be trusted. Looked for in the WHOLE message and under any name: V8 puts the input
 * first, line breaks included, and `is not valid JSON` after it, so the first line alone
 * read as an ordinary sentence and `..."ubtitle": <the text>` went into the log.
 */
function inputFault(name: string, message: string): string | null {
  if (/regular expression/i.test(message)) return "Invalid regular expression";
  const json = name === "SyntaxError" ? /\bJSON\b/ : /is not valid JSON|\bin JSON at\b|\bJSON input\b|\bJSON\.parse:|\bJSON Parse error/;
  if (!json.test(message)) return null;
  const where = /\b(?:position \d{1,9}|line \d{1,9} column \d{1,9})\b/.exec(message)?.[0];
  return where ? `Invalid JSON at ${where}` : "Invalid JSON";
}

/** The errors the language itself throws, with messages filled in from templates. */
const ENGINE_ERRORS = new Set(["TypeError", "RangeError", "SyntaxError"]);
/** A piece of source as an engine prints it, `a.b.c` or `(intermediate value).d`. No spaces, so no sentence. */
const CODE = String.raw`(?:\(intermediate value\)|[\w$.[\]()]){1,80}`;
/**
 * The templates that hold no value, or hold one between quotes, where {@link unquote}
 * has been already. All others are withheld. Listing the bad ones instead is a losing
 * game: `Iterator value <text> is not an entry object` and some 25 more print what they
 * were given with nothing around it.
 */
const VALUE_FREE = [
  new RegExp(`^${CODE} is (?:null|undefined|not (?:a function|a constructor|iterable|defined|an object|an Object))`
    + String.raw`(?: or its return value is not iterable)?\.?(?: \((?:In|evaluating|near|cannot read property) [^\n]{1,200}\))?$`),
  new RegExp(`^can't access property "[^"]*", ${CODE} is (?:null|undefined)$`),
  /^Cannot (?:read|set) properties of (?:undefined|null)(?: \((?:reading|setting) '[^']*'\))?$/,
  /^Cannot destructure (?:property )?'[^']*'(?: of '[^']*')? as it is (?:undefined|null)\.$/,
  /^Cannot convert (?:undefined or null to object|a Symbol value to a \w+|object to primitive value)$/,
  /^Cannot (?:assign to read only|delete|create) property '[^']*' (?:of|on) [\w#<>]{1,40}(?: '[^']*')?$/,
  /^Class constructor \w{1,60} cannot be invoked without 'new'$/,
  /^(?:Maximum call stack size exceeded|too much recursion|Invalid (?:array|string) length|Invalid time value)\.?$/,
  /^(?:Assignment to constant variable|Illegal (?:invocation|constructor)|Reduce of empty array with no initial value)\.?$/,
  /^(?:Converting circular structure to JSON|cyclic object value)$/,
  /^Failed to (?:execute '[^']*' on|construct|read the '[^']*' property from) '[^']*': (?!Failed to parse URL)/,
  /^(?:Failed to fetch|error loading)(?: dynamically imported module: \S+)?$/,
  /^(?:Load failed|Importing a module script failed\.|NetworkError when attempting to fetch resource\.)$/,
  /^Unexpected (?:end of input|(?:token|identifier) '[^']*')$/,
  /^The requested module '[^']*' does not provide an export named '[^']*'$/,
];
const WITHHELD = "message withheld, it may hold a value";

export function scrubMessage(name: string, message: string): string {
  const fault = inputFault(name, message);
  if (fault) return fault;
  const line = message.split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, MAX_LINE) ?? "";
  let out = line
    .replace(/\b(data|blob):[^\s"'`)]+/g, "$1:…")
    .replace(/[?#][^\s"'`)=]{1,80}=[^\s"'`)]*/g, "");
  for (const quote of QUOTES) out = unquote(out, quote);
  if (ENGINE_ERRORS.has(name) && !VALUE_FREE.some((known) => known.test(out))) return WITHHELD;
  return out.length > MAX_MESSAGE ? `${out.slice(0, MAX_MESSAGE - 1)}…` : out;
}

/* ------------------------------------------------------------------ frames */

const SCRIPT_URL = /^(?:blob:)?[a-z][a-z0-9+.-]{0,30}:\/\/[^\s()]+$/i;
const FUNCTION_NAME = /^[\w$.<>[\]#*/ -]{1,80}$/;

/**
 * One line of a stack as V8 writes it, or null for a line that names no place in a
 * script. Safari and Firefox write `fn@url:line:col`, which the log's own reader of
 * stacks skips, so every crash on an iPhone would have arrived without one.
 */
function frameOf(raw: string): string | null {
  const line = raw.trim().slice(0, MAX_LINE);
  const place = /:\d{1,7}:\d{1,7}\)?$/.exec(line);
  if (!place) return null;
  const head = line.slice(0, place.index);
  let fn = "";
  let url = head;
  if (head.startsWith("at ")) {
    const open = head.lastIndexOf(" (");
    fn = open < 0 ? "" : head.slice(3, open);
    url = open < 0 ? head.slice(3).replace(/^async /, "") : head.slice(open + 2);
  } else if (!SCRIPT_URL.test(head)) {
    const at = head.indexOf("@");
    if (at < 0) return null;
    fn = head.slice(0, at);
    url = head.slice(at + 1);
  }
  if (!SCRIPT_URL.test(url)) return null;
  // The address of a script needs no query, and the page's own carries what was open.
  const script = url.replace(/[?#].*$/, "") + place[0].replace(")", "");
  return fn ? `${FUNCTION_NAME.test(fn) ? fn : "?"} (${script})` : script;
}

export function framesFrom(stack: string | undefined): string[] {
  return (stack ?? "").split("\n").map(frameOf).filter((f): f is string => f !== null);
}

/* -------------------------------------------------------------- the record */

const TITLES = {
  error: "uncaught error",
  unhandledrejection: "unhandled rejection",
  render: "render failed",
  response: "unexpected response",
} as const;

export function recordClientError(report: ClientErrorReport, about: LogFields): void {
  const name = IDENTIFIER.test(report.name) ? report.name : "Error";
  const failedRequest = report.requestId !== undefined || report.status !== undefined;
  // The server's words for a failed request may quote a title or a path, and its own
  // line under this id has them in the form the log allows.
  const message = failedRequest ? `HTTP ${report.status ?? "error"}` : scrubMessage(name, report.message);
  const stack = framesFrom(report.stack).map((f) => `\n    at ${f}`).join("");
  const components = framesFrom(report.componentStack).slice(0, MAX_COMPONENTS);
  // A rejection nobody handled often costs the person nothing, and a response of another
  // shape may not either. The other two are a broken screen or a click that did nothing.
  const costly = report.kind === "error" || report.kind === "render";
  log.log(costly ? "error" : "warn", TITLES[report.kind], {
    err: { name, message, stack: `${message}${stack}` },
    build: report.build,
    view: report.view,
    where: report.where?.replace(/[^\w .:·-]/g, ""),
    chatId: report.chatId,
    reqId: report.requestId,
    status: report.status,
    ...(components.length ? { components } : {}),
    repeats: report.repeats,
    ...about,
  });
}
