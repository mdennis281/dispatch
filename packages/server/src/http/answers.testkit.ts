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
 * @param scrub replacements for what differs between runs (`{ [tempDir]: "<dir>" }`).
 */
export async function answers(app: FastifyInstance, asks: Ask[], scrub: Record<string, string> = {}): Promise<string> {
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
    const sent = body === undefined ? "" : ` ${clip(JSON.stringify(body))}`;
    lines.push(`${res.statusCode} ${line}${sent} | ${words(res.statusCode, res.body)}`);
  }
  // Longest first, so a path is not cut up by the scrub of its own parent.
  const pairs = Object.entries(scrub).sort(([a], [b]) => b.length - a.length);
  return pairs.reduce((text, [from, to]) => text.replaceAll(from, to), lines.join("\n"));
}

function words(status: number, body: string): string {
  if (status < 400) return "ok";
  if (body === "") return "(no body)";
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return clip(body);
  }
  if (!parsed || typeof parsed !== "object") return clip(body);
  const { error, requestId: _requestId, ...detail } = parsed as Record<string, unknown>;
  const said = clip(typeof error === "string" ? error.replace(/\s+/g, " ") : JSON.stringify(error) ?? "(no error field)");
  return Object.keys(detail).length ? `${said} + ${JSON.stringify(detail)}` : said;
}

const clip = (text: string): string => (text.length > 160 ? `${text.slice(0, 160)}…` : text);
