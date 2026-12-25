/** Answering with a file, whole or the part of it that was asked for. */
import type { FastifyReply } from "fastify";

/**
 * Parse a single-range `Range: bytes=…` header against a known size.
 *
 * `<video>` will not let you SEEK unless the server answers 206 — without this
 * a chat recording plays from the start and nowhere else. Only the single-range
 * form is honored; a multi-range request falls back to the whole file, which is
 * a legal (if unhelpful) response and far simpler than multipart/byteranges.
 */
export function parseByteRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null | "unsatisfiable" {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (rawStart === "" && rawEnd === "") return null;
  let start: number;
  let end: number;
  if (rawStart === "") {
    // `bytes=-N` — the LAST n bytes, not a range starting at zero.
    const n = Number(rawEnd);
    if (n <= 0) return "unsatisfiable";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start >= size || start > end) return "unsatisfiable";
  return { start, end };
}

/**
 * Send what `asked` (the request's `range` header) names of a file of `size`.
 *
 * `open` is called once the range is known to exist, and may throw. What it
 * throws is then the answer, so a header that fits only the file (its type, how
 * long to keep it) is best set in there, once the file has opened.
 */
export function sendRanged(
  reply: FastifyReply,
  asked: string | undefined,
  size: number,
  open: (range?: { start: number; end: number }) => NodeJS.ReadableStream,
): FastifyReply {
  // Advertised unconditionally: a browser decides whether to seek by looking
  // for this on the FIRST (rangeless) response, so omitting it here means it
  // never asks for a range at all.
  reply.header("accept-ranges", "bytes");
  const range = parseByteRange(asked, size);
  if (range === "unsatisfiable") {
    reply.header("content-range", `bytes */${size}`);
    return reply.code(416).send();
  }
  const stream = open(range ?? undefined);
  if (range) {
    reply.header("content-range", `bytes ${range.start}-${range.end}/${size}`);
    reply.header("content-length", String(range.end - range.start + 1));
    return reply.code(206).send(stream);
  }
  reply.header("content-length", String(size));
  return reply.send(stream);
}
