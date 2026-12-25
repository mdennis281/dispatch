/** What a caller is told when a request does not parse: the field and the fault, never a zod dump. */
import { describe, expect, it } from "vitest";
import * as z from "zod";
import {
  optionalText,
  parseBody,
  parseContract,
  parseParams,
  parseQuery,
  queryFlag,
  queryNumber,
  requiredText,
  ValidationError,
} from "./validate.js";

const refusal = (run: () => unknown): string => {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).status).toBe(400);
    return (err as Error).message;
  }
  throw new Error("nothing was refused");
};
const body = (schema: z.ZodType, value: unknown): string => refusal(() => parseBody({ body: value }, schema));

describe("the sentence for a refused request", () => {
  const Run = z.object({ chatId: requiredText, name: requiredText, tags: z.array(z.string()).min(1).optional() });

  it("names a missing field the way the hand-written checks did, and groups several", () => {
    expect(body(Run, { chatId: "c1" })).toBe("name required");
    expect(body(Run, { chatId: "c1", name: "  " })).toBe("name required");
    expect(body(Run, { chatId: "c1", name: null })).toBe("name required");
    expect(body(Run, undefined)).toBe("chatId and name required");
    expect(body(Run, { chatId: "c1", name: "x", tags: [] })).toBe("tags required");
  });

  it("says what a field of the wrong kind has to be, down to the element", () => {
    expect(body(Run, { chatId: "c1", name: 7 })).toBe("name must be text");
    expect(body(Run, { chatId: "c1", name: "x", tags: ["a", 2] })).toBe("tags[1] must be text");
    expect(body(z.object({ op: z.enum(["fetch", "pull", "push"]) }), { op: "clone" })).toBe("op must be fetch, pull or push");
    expect(body(z.object({ on: z.boolean() }), { on: "yes" })).toBe("on must be true or false");
    expect(body(z.object({ n: z.number().int().max(5) }), { n: 1.5 })).toBe("n must be a whole number");
    expect(body(z.object({ n: z.number().max(5) }), { n: 9 })).toBe("n must be at most 5");
    expect(body(z.object({ s: z.string().min(12) }), { s: "short" })).toBe("s must be at least 12 characters");
    expect(body(z.object({ u: z.union([z.string(), z.number()]) }), { u: true })).toBe("u is not valid");
    const Op = z.discriminatedUnion("op", [z.object({ op: z.literal("copy") }), z.object({ op: z.literal("move") })]);
    expect(body(Op, { op: "explode" })).toBe("op must be copy or move");
    expect(body(Op, {})).toBe("op required");
    expect(body(z.strictObject({ a: z.string().optional() }), { b: 1 })).toBe("the request body has unknown field b");
    expect(body(Run, "hello")).toBe("the request body must be an object");
  });

  it("reads null as absent, except where the schema takes it", () => {
    const Opt = z.object({ name: requiredText, timeoutMs: z.number().optional(), spec: z.string().nullable() });
    expect(parseBody({ body: { name: "x", timeoutMs: null, spec: null } }, Opt)).toEqual({ name: "x", spec: null });
    expect(body(Opt, { name: null, timeoutMs: null, spec: "a" })).toBe("name required");
    // Inside a field it is a value like any other, and the wrong one.
    expect(body(z.object({ tags: z.array(z.string()) }), { tags: ["a", null] })).toBe("tags[1] must be text");
  });

  it("uses a schema's own words where it has them", () => {
    const Hook = z.object({ url: z.string().refine((v) => v.startsWith("https:"), { error: "must be an https URL" }) });
    expect(body(Hook, { url: "http://x" })).toBe("url must be an https URL");
    const Sha = z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/, { error: "Give the full 40-character commit." }) });
    expect(body(Sha, { sha: "abc" })).toBe("Give the full 40-character commit.");
    const Key = z.object({
      name: z.string().trim().min(1, "Give the key a name.").regex(/^[^\n]+$/, "One line, please."),
      port: z.number().optional(),
    });
    expect(body(Key, { name: " " })).toBe("Give the key a name.");
    expect(body(Key, { name: " ", port: "x" })).toBe("Give the key a name. port must be a number");
    expect(body(Key, {})).toBe("name required");
    const Named = z.object({ sha: z.string().regex(/^x$/, { error: "sha must be a full commit hash" }) });
    expect(body(Named, { sha: "abc" })).toBe("sha must be a full commit hash");
  });

  it("stays a sentence however much is wrong, and never prints zod's JSON", () => {
    const Many = z.object({ a: z.string(), b: z.string(), c: z.string(), d: z.string(), e: z.string() });
    const said = body(Many, { a: 1, b: 2, c: 3, d: 4, e: 5 });
    expect(said).toBe("a must be text; b must be text; c must be text; and 2 more");
    expect(said).not.toMatch(/[{[\n]/);
  });
});

describe("the integration API's reading of a request", () => {
  const Body = z.object({ a: z.string(), b: z.string(), c: z.number(), d: z.boolean(), e: z.string().optional() });
  const read = (input: unknown) => parseContract(input, Body, "the request body");

  it("names every problem, however many", () => {
    expect(refusal(() => read({ a: 1, b: 1, c: "x", d: "x", e: 1 })))
      .toBe("a must be text; b must be text; c must be a number; d must be true or false; e must be text");
    expect(refusal(() => read(undefined))).toBe("a, b, c and d required");
  });

  // Named one by one, 60,000 of them took 14 seconds in which nothing else was served.
  it("stops naming them in a request with thousands", () => {
    const List = z.object({ ids: z.array(z.string()).optional(), rows: z.array(z.object({ a: z.string() })).optional() });
    const said = (input: unknown) => refusal(() => parseContract(input, List, "the request body"));
    const wrong = said({ ids: Array.from({ length: 60_000 }, () => 0) });
    expect(wrong).toMatch(/^ids\[0\] must be text; ids\[1\] must be text; .*; ids\[49\] must be text; and 59950 more$/);
    const missing = said({ rows: Array.from({ length: 60_000 }, () => ({})) });
    expect(missing).toMatch(/^rows\[0\]\.a, rows\[1\]\.a, .*, rows\[49\]\.a and 59950 more required$/);
  });

  it("refuses a null where the app's own routes read one as left out", () => {
    const sent = { a: "a", b: "b", c: 1, d: true, e: null };
    expect(refusal(() => read(sent))).toBe("e must be text");
    expect(parseBody({ body: sent }, Body).e).toBeUndefined();
  });
});

describe("query coercers", () => {
  const Q = z.object({ purge: queryFlag.optional(), limit: queryNumber({ min: 1, int: true }), ref: optionalText });
  const read = (query: Record<string, unknown>) => parseQuery({ query }, Q);

  it("reads a flag as exactly 1, true, 0 or false", () => {
    expect(["1", "true", "0", "false"].map((purge) => read({ purge }).purge)).toEqual([true, true, false, false]);
    expect(read({}).purge).toBeUndefined();
    expect(refusal(() => read({ purge: "yes" }))).toBe("purge must be true or false");
  });

  it("reads a number, treats empty as absent, and refuses what is not one", () => {
    expect(read({ limit: "25" }).limit).toBe(25);
    expect(read({ limit: "" }).limit).toBeUndefined();
    expect(read({}).limit).toBeUndefined();
    expect(refusal(() => read({ limit: "ten" }))).toBe("limit must be a number");
    expect(refusal(() => read({ limit: "0" }))).toBe("limit must be at least 1");
    expect(refusal(() => read({ limit: "1.5" }))).toBe("limit must be a whole number");
  });

  it("refuses a repeated key, which arrives as a list", () => {
    expect(refusal(() => read({ ref: ["a", "b"] }))).toBe("ref must be text");
    expect(read({ ref: "" }).ref).toBeUndefined();
  });

  it("reads path params the same way", () => {
    expect(parseParams({ params: { id: "t1" } }, z.object({ id: requiredText }))).toEqual({ id: "t1" });
  });
});
