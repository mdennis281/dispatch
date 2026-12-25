/**
 * A route whose body is newline-delimited JSON, written frame by frame as the
 * work produces it — the palette's transcript search and the growth walk. The
 * client half is `stream()` in the SPA's lib/api/http.ts.
 *
 * Call it only once the request has been accepted: every refusal before it is
 * an ordinary JSON reply, so a 400/404 stays a 400/404 to the client instead
 * of a 200 whose only frame is an error.
 */
import type { FastifyReply } from "fastify";

export interface NdjsonErrorFrame {
  type: "error";
  error: string;
}

export async function streamNdjson<F>(
  reply: FastifyReply,
  run: (send: (frame: F | NdjsonErrorFrame) => void, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, {
    "content-type": "application/x-ndjson; charset=utf-8",
    "cache-control": "no-store",
    // A buffering proxy would hold every frame to the end, which turns a list
    // that grows — or a progress bar — back into one late lump.
    "x-accel-buffering": "no",
  });
  const send = (frame: F | NdjsonErrorFrame): void => {
    if (!raw.writableEnded && !raw.destroyed) raw.write(`${JSON.stringify(frame)}\n`);
  };

  // The socket closing IS the cancel: nobody is left to read the rest, and
  // without this a dropped search or walk keeps scanning behind the client.
  const abort = new AbortController();
  raw.once("close", () => abort.abort());

  try {
    await run(send, abort.signal);
  } catch (err) {
    // A cancel surfaces as a throw from the work; there is nobody to tell.
    if (!abort.signal.aborted) {
      send({ type: "error", error: err instanceof Error ? err.message : String(err) });
    }
  } finally {
    if (!raw.writableEnded) raw.end();
  }
}
