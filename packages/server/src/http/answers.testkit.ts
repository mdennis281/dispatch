/**
 * What a list of requests is answered with, one line each, for an inline
 * snapshot:
 *
 *     400 GET /api/fs/list | path required
 *
 * Record it on the code as it is, then change the code: the diff of the
 * recording is the list of statuses and sentences the change altered. A table
 * of hand-written expectations says what its author believed the old code did.
 *
 * Only failures show their words. A success is `ok`, because its shape belongs
 * to the tests about that route.
 */
import type { FastifyInstance, InjectOptions } from "fastify";

/** `"GET /path"`, or that with a body and headers. */
export type Ask = string | [line: string, body?: unknown, headers?: Record<string, string>];

/**
 * @param scrub replacements for what differs between runs: ids, and folders,
 *   which are found in every spelling (`{ [tempDir]: "<dir>" }`).
 */
export async function answers(app: FastifyInstance, asks: Ask[], scrub: Record<string, string> = {}): Promise<string> {
  const clean = scrubber(scrub);
  const lines: string[] = [];
  // One at a time: a table may create something in one line and use it in the next.
  for (const ask of asks) {
    const [line, body, headers] = typeof ask === "string" ? [ask] : ask;
    const space = line.indexOf(" ");
    const res = await app.inject({
      method: line.slice(0, space) as InjectOptions["method"],
      url: line.slice(space + 1),
      ...(headers ? { headers } : {}),
      ...(body === undefined ? {} : { payload: body as InjectOptions["payload"] }),
    });
    // Scrubbed BEFORE it is cut to length, or where the cut falls depends on
    // how long this machine's temp folder is.
    const sent = body === undefined ? "" : ` ${clip(clean(JSON.stringify(body)))}`;
    lines.push(`${res.statusCode} ${clean(line)}${sent} | ${words(res.statusCode, res.body, clean)}`);
  }
  return lines.join("\n");
}

function scrubber(scrub: Record<string, string>): (text: string) => string {
  const pairs = Object.entries(scrub).flatMap(([from, to]) => {
    const wire = from.replace(/\\/g, "/");
    return [...new Set([from, JSON.stringify(from).slice(1, -1), wire, encodeURIComponent(wire)])].map((f) => [f, to] as const);
  });
  // Longest first, so a path is not cut up by the scrub of its own parent.
  pairs.sort(([a], [b]) => b.length - a.length);
  return (text) => {
    const out = pairs.reduce((said, [from, to]) => said.replaceAll(from, to), text);
    // What follows a scrubbed folder: `<dir>\\x` here is `<dir>/x` on CI.
    return out.replace(/(<\w+>)((?:\\{1,2}[\w.-]+)+)/g, (_, tag: string, rest: string) => tag + rest.replace(/\\+/g, "/"));
  };
}

function words(status: number, body: string, clean: (text: string) => string): string {
  if (status < 400) return "ok";
  if (body === "") return "(no body)";
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return clip(clean(body));
  }
  if (!parsed || typeof parsed !== "object") return clip(clean(body));
  const { error, requestId: _requestId, ...detail } = parsed as Record<string, unknown>;
  const said = clip(clean(typeof error === "string" ? error.replace(/\s+/g, " ") : JSON.stringify(error) ?? "(no error field)"));
  return Object.keys(detail).length ? `${said} + ${clean(JSON.stringify(detail))}` : said;
}

const clip = (text: string): string => (text.length > 160 ? `${text.slice(0, 160)}…` : text);
