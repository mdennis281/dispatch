/**
 * Reading a request: `parseBody`, `parseQuery` and `parseParams` take a zod
 * schema and return its output, or throw a {@link ValidationError} the central
 * handler answers as a 400 that says which field and what was wrong with it.
 *
 *     const { chatId, name } = parseBody(req, z.object({ chatId: requiredText, name: requiredText }));
 *
 * No try/catch and no `safeParse` in the route. Fastify's `<{ Body: … }>`
 * generic is not a check: it says what the author hoped for, and
 * `POST /api/terminals/run` with a numeric `name` reached `.trim()` and came
 * back a 500.
 *
 * ── The words ───────────────────────────────────────────────────────────────
 * Never zod's own. About 50 routes answered with `error.message`, which is the
 * issue list as pretty-printed JSON, and the client puts `error` in a toast.
 * A missing or empty required field reads `name required`, the phrase the
 * hand-written checks already used. A schema's own message wins where it has
 * one. Write it as a predicate (`"must be an https URL"`) and it is read after
 * the field's name, or as a whole sentence, which is used as it stands.
 */
import * as z from "zod";
import { HttpError } from "@dispatch/shared";

export class ValidationError extends HttpError {
  constructor(message: string) {
    super(400, message);
  }
}

/* ---------------------------------------------------------- building blocks */

/** Text that must be there: absent, empty and all-blank are all "required". Keeps the text as sent. */
export const requiredText = z.string().refine((v) => v.trim() !== "", { error: "required" });

/** {@link requiredText} without the blanks around it: a name, or a path somebody typed. */
export const trimmedText = requiredText.transform((v) => v.trim());

/** Optional text, where the empty string means "not given": what `?ref=` and an unfilled field send. */
export const optionalText = z.string().optional().transform((v) => v || undefined);

/**
 * A yes/no query flag: `1`, `true`, `0` or `false`, and nothing else.
 *
 * Not `z.coerce.boolean()`, which is `Boolean("false")`, i.e. true: that is how
 * `?archived=false` once INCLUDED archived chats. And not "anything else is
 * false": a mistyped `?purge=yes` that quietly kept the transcript answers a
 * request nobody made. There were five readings of this in the routes.
 *
 * `queryFlag.optional()` for a flag that may be absent.
 */
export const queryFlag = z.enum(["true", "false", "1", "0"], { error: "must be true or false" })
  .transform((v) => v === "true" || v === "1");

/**
 * A number in a query string, or undefined when absent or empty. Rejects what
 * is not a number instead of dropping it: `Number(req.query.limit)` turned a
 * typo into the default without a word.
 */
export function queryNumber(bounds: { min?: number; max?: number; int?: boolean } = {}) {
  return z.string().optional().transform((raw, ctx): number | undefined => {
    if (raw === undefined || raw.trim() === "") return undefined;
    const n = Number(raw);
    const fault = !Number.isFinite(n) ? "must be a number"
      : bounds.int && !Number.isInteger(n) ? "must be a whole number"
      : bounds.min !== undefined && n < bounds.min ? `must be at least ${bounds.min}`
      : bounds.max !== undefined && n > bounds.max ? `must be at most ${bounds.max}`
      : null;
    if (fault === null) return n;
    ctx.addIssue({ code: "custom", message: fault });
    return z.NEVER;
  });
}

/* ------------------------------------------------------------------ parsing */

export function parseBody<S extends z.ZodType>(req: { body: unknown }, schema: S): z.output<S> {
  // An absent body is an empty one, so a bodyless POST is told which field it
  // left out and not that "undefined" is no object.
  return parse(schema, req.body ?? {}, "the request body");
}

export function parseQuery<S extends z.ZodType>(req: { query: unknown }, schema: S): z.output<S> {
  return parse(schema, req.query ?? {}, "the query");
}

export function parseParams<S extends z.ZodType>(req: { params: unknown }, schema: S): z.output<S> {
  return parse(schema, req.params ?? {}, "the path");
}

/**
 * A stored record with a request's fields laid over it, checked as a whole:
 *
 *     const fields = parseBody(req, AnyFields);
 *     parseMerged({ ...existing, ...fields, id }, ProjectSchema);
 *
 * Here a null is refused and not read as absent. The merge has already put it
 * over the stored value, so dropping it would not leave that value alone, it
 * would delete it: `{ subApps: null }` saved a project with no sub-apps.
 */
export function parseMerged<S extends z.ZodType>(merged: Record<string, unknown>, schema: S): z.output<S> {
  return parseAsSent(merged, schema);
}

/**
 * A body that changes only what it names, where null is how a field is cleared.
 * One the schema will not clear is refused: read as absent, it would be left
 * alone and the caller told that it worked.
 */
export function parsePatch<S extends z.ZodType>(req: { body: unknown }, schema: S): z.output<S> {
  return parseAsSent(req.body ?? {}, schema);
}

/**
 * For the integration API, which other people's code is written against. A null
 * is refused as it always was there, and every problem is named, as far as
 * {@link MAX_LISTED}: the answer it replaced was zod's whole list.
 */
export function parseContract<S extends z.ZodType>(input: unknown, schema: S, whole: string): z.output<S> {
  return parseAsSent(input ?? {}, schema, whole, MAX_LISTED);
}

function parseAsSent<S extends z.ZodType>(input: unknown, schema: S, whole = "the request body", maxNamed = MAX_NAMED): z.output<S> {
  const read = schema.safeParse(input);
  if (read.success) return read.data;
  throw new ValidationError(describeIssues(read.error, input, whole, maxNamed));
}

/** Any object, for a body whose fields are checked once they are merged. */
export const AnyFields = z.record(z.string(), z.unknown());

function parse<S extends z.ZodType>(schema: S, input: unknown, whole: string): z.output<S> {
  const first = schema.safeParse(input);
  if (first.success) return first.data;
  // A field that does not take null reads one as absent: it is what a script
  // gets from serialising an unset value, and what `body.x ?? fallback` always
  // accepted. Asked of the schema by trying, because null means something to
  // others (a settings patch clears a key with it).
  const given = withoutRefusedNulls(first.error, input);
  const again = given === input ? first : schema.safeParse(given);
  if (again.success) return again.data;
  throw new ValidationError(describeIssues(again.error, given, whole));
}

/** `input` without the top-level fields that are null and were refused for it. */
function withoutRefusedNulls(error: z.ZodError, input: unknown): unknown {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return input;
  const given = input as Record<string, unknown>;
  const nulls = new Set(error.issues.map((i) => String(i.path[0] ?? "")).filter((key) => given[key] === null));
  return nulls.size ? Object.fromEntries(Object.entries(given).filter(([key]) => !nulls.has(key))) : input;
}

/* ---------------------------------------------------------------- the words */

type Issue = z.core.$ZodIssue;

/** Problems named before the rest are left out: past this it is a dump again. */
const MAX_NAMED = 3;

/**
 * And the most of anything that is ever listed. A list of 60,000 bad ids has
 * 60,000 problems, and an answer that names each is larger than the request.
 */
const MAX_LISTED = 50;

/** One short sentence for a failed parse. `input` is what was parsed, `whole` what to call all of it. */
export function describeIssues(error: z.ZodError, input: unknown, whole = "the request", maxNamed = MAX_NAMED): string {
  const missing: string[] = [];
  const wrong: string[] = [];
  const named = new Set<string>();
  for (const issue of error.issues) {
    // One reason per field, the first: a blank name fails "give it a name" and
    // "on one line" alike, and only one of those is worth being told.
    if (issue.path.length > 0) {
      const field = fieldName(issue.path);
      if (named.has(field)) continue;
      named.add(field);
    }
    if (issue.path.length > 0 && isMissing(issue, input) && !isSentence(issue.message)) missing.push(fieldName(issue.path));
    else wrong.push(sentence(issue, whole));
  }
  const parts = [...(missing.length ? [`${list(missing, "and")} required`] : []), ...wrong];
  const shown = parts.slice(0, maxNamed);
  if (parts.length > shown.length) shown.push(`and ${parts.length - shown.length} more`);
  // Each part is asked how it ends, never the text so far: that is a copy of all
  // of it every time, and 60,000 parts held the server for 14 seconds.
  return shown.map((part, i) => (i === shown.length - 1 || part.endsWith(".") ? part : `${part};`)).join(" ");
}

/** Words that already are the whole answer: "Give the key a name." and not "must be a number". */
const isSentence = (message: string): boolean => /^[A-Z].*\.$/s.test(message);

/** Absent or empty where something was needed. */
function isMissing(issue: Issue, input: unknown): boolean {
  if (issue.code === "custom") return issue.message === "required";
  const value = valueAt(input, issue.path);
  if (value === undefined) return true;
  return issue.code === "too_small" && Number(issue.minimum) === 1 && (value === "" || (Array.isArray(value) && value.length === 0));
}

function sentence(issue: Issue, whole: string): string {
  const name = issue.path.length ? fieldName(issue.path) : whole;
  // zod's defaults all open with one of these. Anything else is the schema's
  // author speaking, who knows more than a generic phrase does.
  if (!/^(Invalid|Too small|Too big|Unrecognized)\b/.test(issue.message)) {
    if (isSentence(issue.message) || issue.message.startsWith(`${name} `)) return issue.message;
    if (/^(must|is|has|have|cannot|can't|should|needs?|may)\b/.test(issue.message)) return `${name} ${issue.message}`;
    return issue.path.length ? `${name}: ${issue.message}` : issue.message;
  }
  switch (issue.code) {
    case "invalid_type":
      return `${name} must be ${typeWord(issue.expected)}`;
    case "invalid_value":
      return `${name} must be ${list(issue.values.map(String), "or")}`;
    case "too_small":
      return `${name} must ${bound(issue.origin, "at least", issue.minimum, issue.inclusive)}`;
    case "too_big":
      return `${name} must ${bound(issue.origin, "at most", issue.maximum, issue.inclusive)}`;
    case "invalid_union": {
      // Only a DISCRIMINATED union can say what it would have taken. A plain
      // one has a list of failures per branch, and none of them is the reason.
      const { options } = issue as { options?: readonly unknown[] };
      return options?.length ? `${name} must be ${list(options.map(String), "or")}` : `${name} is not valid`;
    }
    case "unrecognized_keys":
      return `${name} has unknown ${issue.keys.length === 1 ? "field" : "fields"} ${list(issue.keys, "and")}`;
    default:
      return `${name} is not valid`;
  }
}

function typeWord(expected: string): string {
  switch (expected) {
    case "string": return "text";
    case "boolean": return "true or false";
    case "int": return "a whole number";
    case "array": return "a list";
    case "object":
    case "record": return "an object";
    default: return `a ${expected}`;
  }
}

function bound(origin: string, word: "at least" | "at most", limit: number | bigint, inclusive?: boolean): string {
  const n = String(limit);
  if (origin === "string") return `be ${word} ${n} characters`;
  if (origin === "array" || origin === "set") return `have ${word} ${n} ${n === "1" ? "item" : "items"}`;
  if (inclusive === false) return `be ${word === "at least" ? "more" : "less"} than ${n}`;
  return `be ${word} ${n}`;
}

/** `paths[2]`, `filter.status`. */
function fieldName(path: readonly PropertyKey[]): string {
  let out = "";
  for (const key of path) out += typeof key === "number" ? `[${key}]` : `${out ? "." : ""}${String(key)}`;
  return out;
}

function valueAt(input: unknown, path: readonly PropertyKey[]): unknown {
  let at = input;
  for (const key of path) {
    if (at === null || typeof at !== "object") return undefined;
    at = (at as Record<PropertyKey, unknown>)[key];
  }
  return at;
}

/** `a`, `a and b`, `a, b and c`, and past {@link MAX_LISTED} `a, b, … and 9 more`. */
function list(all: readonly string[], word: "and" | "or"): string {
  const items = all.length > MAX_LISTED ? [...all.slice(0, MAX_LISTED), `${all.length - MAX_LISTED} more`] : all;
  if (items.length < 2) return items.join("");
  return `${items.slice(0, -1).join(", ")} ${word} ${items[items.length - 1]}`;
}
