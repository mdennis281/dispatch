/**
 * What a human put in a chat: storing a pasted picture or an attached file, and
 * finding every picture there is. Serving one is `http/ranged.ts`; a file the
 * AGENT wrote is `fs-assets.ts`.
 */
import { basename, extname } from "node:path";
import { nanoid } from "nanoid";
import {
  MEDIA_ROW_KINDS,
  collectChatMedia,
  type ChatMediaItem,
  type ImageRef,
  type MediaScanRow,
} from "@dispatch/shared";
import { ValidationError } from "../http/validate.js";
import type { Store } from "../store/index.js";
import { FileTooLargeError } from "./git-errors.js";
import { identifyMedia, sniffMediaType } from "./media-sniff.js";
import { extFromMediaType, mediaKind, mediaTypeFromName, mediaTypeFromPath } from "./media-types.js";

/** Cap a single upload so a runaway paste can't fill the disk / RAM. */
const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;

export interface AssetUpload {
  /** Base64, or a data: URL. */
  data: string;
  mimeType?: string;
  alt?: string;
  filename?: string;
  /** As sent. One nobody could measure is dropped (`posInt`). */
  width?: unknown;
  height?: unknown;
}

/**
 * Is this upload a picture? The bytes decide first; failing that a declared
 * `image/*` type; failing that the filename. A declared NON-image type is never
 * trusted on its own: browsers report a TypeScript `.ts` as `video/mp2t`.
 */
function isImageUpload(buf: Buffer, declared: string | undefined, filename: string | undefined): boolean {
  const sniffed = sniffMediaType(buf);
  if (sniffed) return mediaKind(sniffed) === "image";
  if (declared?.startsWith("image/")) return true;
  if (filename) return mediaKind(mediaTypeFromPath(filename)) === "image";
  // No name, no type, no recognisable bytes: the composer's paste path, where
  // an image is the overwhelmingly likely truth (and the historic default).
  return !declared;
}

/**
 * The on-disk name for an uploaded file: an id (so two `notes.txt` uploads
 * never collide) plus the original name made safe, so the path the agent is
 * handed still says what it is.
 */
function storedFileName(
  filename: string | undefined,
  declared: string | undefined,
): { name: string; display: string; mimeType: (buf: Buffer) => string } {
  const display = basename((filename ?? "").replace(/\\/g, "/")).trim() || "file";
  let safe = display
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._]+/, "")
    .slice(-80);
  if (!safe) safe = "file";
  if (!extname(safe)) {
    const ext = extFromMediaType(declared, "");
    if (/^\.[a-z0-9]+$/.test(ext)) safe += ext;
  }
  return {
    name: `${nanoid(8)}-${safe}`,
    display,
    // Name before declared type, for the same `.ts` → `video/mp2t` reason.
    mimeType: (buf) =>
      sniffMediaType(buf) ??
      mediaTypeFromPath(safe) ??
      (declared && !declared.startsWith("video/") ? declared : undefined) ??
      "application/octet-stream",
  };
}

/** Only keep a positive integer dimension (`ImageRefSchema` is strict, and the transcript is read through it). */
function posInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
}

/** Write an upload into the chat, as what its bytes say it is. */
export async function storeUpload(
  store: Pick<Store, "writeChatAsset">,
  chatId: string,
  upload: AssetUpload,
): Promise<ImageRef> {
  let mime = upload.mimeType;
  let b64 = upload.data;
  const dataUrl = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(upload.data);
  if (dataUrl) {
    mime = mime ?? dataUrl[1] ?? undefined;
    b64 = dataUrl[3]!;
  }

  const buf = Buffer.from(b64, "base64");
  if (buf.length === 0) throw new ValidationError("empty file");
  if (buf.length > MAX_UPLOAD_BYTES) {
    throw new FileTooLargeError(`file too large (max ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB)`);
  }

  // Anything that isn't a picture is a FILE the agent will read by path.
  // Decided before the image path below, which would otherwise name a
  // `notes.md` with no declared type `<id>.png`.
  const { filename } = upload;
  if (!isImageUpload(buf, mime, filename)) {
    const file = storedFileName(filename, mime);
    const relPath = await store.writeChatAsset(chatId, file.name, buf);
    const ref: ImageRef = {
      id: nanoid(),
      path: relPath,
      mimeType: file.mimeType(buf),
      // The original name, which is what the chip shows and what the
      // model is told — the stored name carries an id prefix.
      alt: upload.alt ?? file.display,
    };
    return ref;
  }

  // Prefer the declared type's canonical extension; fall back to the
  // uploaded filename's, then to .png (this route is the composer's paste
  // path, so an image is the overwhelmingly likely truth).
  const ext = extFromMediaType(
    mime,
    filename ? extname(filename).toLowerCase() : ".png",
  );
  const safeExt = /^\.[a-z0-9]+$/.test(ext) ? ext : ".png";
  mime = mime ?? mediaTypeFromName(safeExt);

  // The bytes get the final say on type and size. A composer paste carries
  // whatever the OS clipboard claimed, and a drop carries whatever the
  // filename implied — both are routinely wrong, and a wrong content-type
  // is a picture the browser refuses to paint.
  const sniffed = identifyMedia(buf, mime);
  const realExt = extFromMediaType(sniffed.mimeType, safeExt);
  const name = `${nanoid()}${/^\.[a-z0-9]+$/.test(realExt) ? realExt : safeExt}`;
  const relPath = await store.writeChatAsset(chatId, name, buf);

  const ref: ImageRef = {
    id: nanoid(),
    path: relPath,
    mimeType: sniffed.mimeType,
    alt: upload.alt,
    // A caller-supplied dimension wins: the composer measures the decoded
    // image, which is authoritative for formats this can't parse.
    width: posInt(upload.width) ?? sniffed.width,
    height: posInt(upload.height) ?? sniffed.height,
  };
  return ref;
}

/** Every picture in the chat, in transcript order. */
export async function chatMedia(store: Pick<Store, "scanMessages">, chatId: string): Promise<ChatMediaItem[]> {
  // `scanMessages`, NOT `readMessages`: the gallery is the WHOLE transcript,
  // and zod is 77% of the cost of reading one (343ms of validation on an
  // 8,235-row chat, on the main thread). This reads six fields per row and
  // `collectChatMedia` narrows every one of them itself, so validating the
  // discriminated union first would buy nothing and stall the event loop —
  // the same trade the WorktreeDetector already made.
  //
  // Filtering by kind first means the heavy rows a transcript is mostly made
  // of (assistant prose, system payloads) are skipped without being touched.
  const rows: MediaScanRow[] = [];
  await store.scanMessages(chatId, (row) => {
    if (MEDIA_ROW_KINDS.has(String(row.kind))) rows.push(row);
  });
  // The same function the client runs over its window, so the two cannot
  // disagree about what counts as an image.
  return collectChatMedia(rows);
}
