/** What of a browser's crash report reaches the log, and what must not. */
import { afterEach, describe, expect, it } from "vitest";
import { ClientErrorReportSchema } from "@dispatch/shared";
import { framesFrom, recordClientError, scrubMessage } from "./client-error-record.js";
import { captureLogs, resetLoggingForTest } from "./log.js";

afterEach(() => resetLoggingForTest({}));

describe("scrubMessage", () => {
  it("keeps the words of an engine, and the identifiers it quotes", () => {
    for (const message of [
      "Cannot read properties of undefined (reading 'status')",
      "Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.",
      "can't access property \"foo\", x is undefined",
      "Cannot read properties of null (reading '')",
      "Maximum call stack size exceeded",
    ]) expect(scrubMessage("TypeError", message)).toBe(message);
  });

  it("drops whatever else is quoted", () => {
    const text = "buy milk and call the bank";
    for (const message of [
      `Unexpected value "${text}" here`,
      `Unexpected value '${text}' here`,
      `Unexpected value "${text}`,
      `No row for \`it's ${text}\``,
      `Bad pair 'a' and '${text}'`,
      `Bad pair "${text} "and" more ${text}"`,
    ]) {
      const kept = scrubMessage("Error", message);
      expect(kept).not.toMatch(/milk|bank/);
      expect(kept).toContain("…");
    }
  });

  it("names a parse fault without the text that failed to parse", () => {
    expect(scrubMessage("SyntaxError", `Unexpected token 'b', ..."tle":"buy milk"... is not valid JSON`)).toBe("Invalid JSON");
    expect(scrubMessage("SyntaxError", "Expected ',' or '}' after property value in JSON at position 71 (line 1 column 72)"))
      .toBe("Invalid JSON at position 71");
    expect(scrubMessage("SyntaxError", `JSON Parse error: Unexpected identifier "milk"`)).toBe("Invalid JSON");
    expect(scrubMessage("SyntaxError", "Invalid regular expression: /buy (milk/gi: Unterminated group")).toBe("Invalid regular expression");
  });

  it("keeps nothing of the input when the fault spans lines, or was wrapped in another error", () => {
    const inputs = [
      '{"subtitle": milk\n, "more": "xxxxxxxxxxxxxxxxxxxx"}', '{\n  "a": "b",\n  "note": milk\n}', '["milk"\n"milk"]', "milk\nmilk",
      '{"k": 1,\n milk: 2}', '{"milk": tru\n}',
    ];
    for (const input of inputs) {
      let message = "";
      try { JSON.parse(input); } catch (e) { message = (e as Error).message; }
      expect(message).not.toBe("");
      expect(scrubMessage("SyntaxError", message)).toMatch(/^Invalid JSON(?: at [\w ]+)?$/);
      expect(scrubMessage("Error", `Could not read the draft: ${message}`)).toMatch(/^Invalid JSON(?: at [\w ]+)?$/);
    }
    let message = "";
    try { new RegExp(["buy", "(milk"].join("\n")); } catch (e) { message = (e as Error).message; }
    expect(scrubMessage("SyntaxError", message)).toBe("Invalid regular expression");
    // A sentence about JSON that is no parse fault keeps its words.
    expect(scrubMessage("TypeError", "Converting circular structure to JSON")).toBe("Converting circular structure to JSON");
  });

  it("withholds what an engine says when it prints a value with nothing around it", () => {
    const t = "buy milk and call the bank";
    const thrown = (run: () => unknown): Error => {
      try { run(); } catch (e) { return e as Error; }
      throw new Error("expected it to throw");
    };
    const any = t as never;
    // Run and not quoted: the words are the engine's, and change with it.
    for (const run of [
      () => "status" in any, () => t in any, () => BigInt(t), () => new Map([any]), () => Map.prototype.get.call(any, 1),
      () => class extends (any as new () => object) {}, () => new Promise(any), () => Object.create(any), () => Object.setPrototypeOf({}, any),
      () => new Intl.DateTimeFormat("en", { timeZone: t }), () => new Intl.NumberFormat(t),
      () => new Intl.NumberFormat("en", { style: "currency", currency: t }), () => new Intl.NumberFormat("en", { style: any }),
      () => Object.defineProperty({}, "a", any), () => Object.defineProperty(Object.freeze({}), t, { value: 1 }),
      () => Object.defineProperty({}, "a", { get: any }), () => Reflect.construct(any, []), () => new RegExp("a", t),
      () => [1, 2].sort(any), () => [1].forEach(any), () => new Request(t), () => new Headers({ a: `\u0100\n${t}` }),
    ]) {
      const { name, message } = thrown(run);
      expect(scrubMessage(name, message)).not.toMatch(/milk|bank/);
    }
    expect(scrubMessage("TypeError", "Failed to execute 'fetch' on 'Window': Failed to parse URL from buy milk")).not.toContain("milk");
  });

  it("keeps the engine's words for the crashes that matter", () => {
    const o = {} as { a: { b: number; c: () => void }; list: number[]; x: () => void };
    for (const [run, want] of [
      [() => o.a.c(), "Cannot read properties of undefined (reading 'c')"],
      [() => { o.a.b = 1; }, "Cannot set properties of undefined (setting 'b')"],
      [() => o.x(), "o.x is not a function"],
      [() => [...o.list], /^o\.list is not iterable|^Spread syntax/],
      [() => new Array(-1), "Invalid array length"],
      [() => new Date(NaN).toISOString(), "Invalid time value"],
      [() => { const loop: { me?: unknown } = {}; loop.me = loop; JSON.stringify(loop); }, "Converting circular structure to JSON"],
      [() => { (Object.freeze({ a: 1 }) as { a: number }).a = 2; }, "Cannot assign to read only property 'a' of object '#<Object>'"],
    ] as Array<[() => unknown, string | RegExp]>) {
      let kept = "";
      try { run(); } catch (e) { kept = scrubMessage((e as Error).name, (e as Error).message); }
      if (typeof want === "string") expect(kept).toBe(want);
      else expect(kept).toMatch(want);
    }
    for (const safari of [
      "undefined is not an object (evaluating 'a.b.c')", "o.x is not a function. (In 'o.x()', 'o.x' is undefined)", "Load failed", "Maximum call stack size exceeded.",
    ]) expect(scrubMessage("TypeError", safari)).not.toContain("withheld");
  });

  it("cuts an address at its query, drops inlined data, and keeps one short line", () => {
    expect(scrubMessage("Error", "Minified React error #31; visit https://react.dev/errors/31?args[]=buy%20milk for the full message"))
      .toBe("Minified React error #31; visit https://react.dev/errors/31 for the full message");
    expect(scrubMessage("Error", "cannot load data:text/plain;base64,YnV5IG1pbGs= now")).toBe("cannot load data:… now");
    expect(scrubMessage("Error", "first\nbuy milk")).toBe("first");
    expect(scrubMessage("Error", "x".repeat(5_000)).length).toBe(300);
  });
});

describe("framesFrom", () => {
  it("reads the stacks of Chrome, Safari and Firefox alike, without queries", () => {
    const want = ["render (https://d.example/assets/index-1a.js:1:2345)", "https://d.example/assets/index-1a.js:2:9"];
    expect(framesFrom("Error: x\n    at render (https://d.example/assets/index-1a.js?t=1:1:2345)\n    at https://d.example/assets/index-1a.js:2:9")).toEqual(want);
    expect(framesFrom("render@https://d.example/assets/index-1a.js:1:2345\n@https://d.example/assets/index-1a.js:2:9")).toEqual(want);
    expect(framesFrom("render@http://127.0.0.1:4319/@fs/C:/src/App.tsx:3:4")).toEqual(["render (http://127.0.0.1:4319/@fs/C:/src/App.tsx:3:4)"]);
    expect(framesFrom("    at async load (https://d.example/a.js:1:2)")).toEqual(["async load (https://d.example/a.js:1:2)"]);
  });

  it("keeps no line that is not a place in a script", () => {
    expect(framesFrom("Error: buy milk\nat the shop at 10:30:15\nmilk@shop:1:2\n    at div\n[native code]")).toEqual([]);
    expect(framesFrom(undefined)).toEqual([]);
  });
});

describe("recordClientError", () => {
  const record = (report: Record<string, unknown>) => {
    const logs = captureLogs({ level: "debug" });
    recordClientError(ClientErrorReportSchema.parse(report), { role: "viewer" });
    logs.restore();
    expect(logs.records).toHaveLength(1);
    return logs.records[0]!;
  };

  it("writes a crash with its stack, its place in the app and the components above it", () => {
    expect(record({
      kind: "render", name: "TypeError", message: "x is undefined", stack: "Row@https://d.example/a.js:1:2",
      componentStack: "\n    at Row (https://d.example/a.js:1:2)\n    at div\n    at List (https://d.example/a.js:3:4)",
      where: "row m_12", build: "2026.12.24.1", view: "chat", chatId: "c1", repeats: 4,
    })).toMatchObject({
      level: "error", scope: "client", msg: "render failed",
      err: { name: "TypeError", message: "x is undefined", stack: "at Row (https://d.example/a.js:1:2)" },
      components: ["Row (https://d.example/a.js:1:2)", "List (https://d.example/a.js:3:4)"],
      where: "row m_12", build: "2026.12.24.1", view: "chat", chatId: "c1", repeats: 4, role: "viewer",
    });
  });

  it("files a failed request under that request's id, without the server's words", () => {
    const line = record({ kind: "unhandledrejection", name: "ApiError", message: "No chat called buy milk", requestId: "3f9a2b1c0d", status: 500 });
    expect(line).toMatchObject({ level: "warn", msg: "unhandled rejection", reqId: "3f9a2b1c0d", status: 500, err: { name: "ApiError", message: "HTTP 500" } });
    expect(JSON.stringify(line)).not.toContain("milk");
  });

  it("keeps the endpoint and the fields of a response that was not the expected shape, as a warning", () => {
    const message = "GET /api/chats/:/messages [].ts: invalid_type, [].parts[].kind: invalid_value, and 2 more";
    expect(record({ kind: "response", name: "UnexpectedResponse", message, view: "chat" })).toMatchObject({
      level: "warn", scope: "client", msg: "unexpected response", err: { name: "UnexpectedResponse", message }, view: "chat",
    });
  });

  it("drops what claims to be an id and is not, instead of refusing the report", () => {
    const line = record({ kind: "error", name: "buy milk", chatId: "buy milk", view: "buy milk", build: 7e99.toString().repeat(40), requestId: "a b", status: 7 });
    expect(line).not.toHaveProperty("chatId");
    expect(line).not.toHaveProperty("reqId");
    expect(JSON.stringify(line)).not.toContain("milk");
  });
});
