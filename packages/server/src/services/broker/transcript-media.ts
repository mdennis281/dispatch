/**
 * Files and images on their way into a transcript: the ones a tool result
 * carries, the ones an agent puts on a review card, and the ones a human
 * attaches. Bytes land in the chat's assets; the model is told about them in a
 * line of text or a path.
 */
import { readFile, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { HTTP_URL_RE, parseInlineMedia, type ArtifactRef, type ImageRef, type Project } from "@dispatch/shared";
import type { Store } from "../../store/index.js";
import { readFault } from "../../store/read-fault.js";
import type { ArtifactService } from "../artifacts.js";
import {
  parseAssetReference,
  pathFromFileUri,
  isPathWithinRoots,
  approxBase64Bytes,
  MAX_INLINE_ASSET_BYTES,
  MAX_REFERENCED_ASSET_BYTES,
  type AssetReference,
} from "../mcp-assets.js";
import { identifyMedia } from "../media-sniff.js";
import { extFromMediaType, mediaTypeFromName, mediaKind, formatBytes } from "../media-types.js";
import { MAX_REVIEW_VIDEO_BYTES, isReviewMedia } from "./cards.js";
import type { LiveSession } from "./live-session.js";

export interface TranscriptMediaDeps {
  store: Pick<Store, "writeChatAsset" | "copyChatAsset" | "statChatAsset" | "chatAssetsDir">;
  artifacts: Pick<ArtifactService, "getMeta"> | undefined;
  /** The chat's project: its checkout is where a relative path starts when there is no worktree. */
  projectForChat: (chatId: string) => Promise<Project | null>;
  genId: () => string;
}

/** All this reads of a session. It writes nothing back. */
type MediaChat = Readonly<Pick<LiveSession, "chatId" | "worktreeCwd">>;

export class TranscriptMedia {
  private readonly store: TranscriptMediaDeps["store"];
  private readonly artifacts: TranscriptMediaDeps["artifacts"];
  private readonly projectForChat: TranscriptMediaDeps["projectForChat"];
  private readonly genId: TranscriptMediaDeps["genId"];

  constructor(deps: TranscriptMediaDeps) {
    this.store = deps.store;
    this.artifacts = deps.artifacts;
    this.projectForChat = deps.projectForChat;
    this.genId = deps.genId;
  }

  /* ----------------------------------------------------- tool results */

  /**
   * Scan a tool result's `content` for media the agent produced, persist it to
   * the chat's assets dir, and return the resulting ImageRefs plus a sanitized
   * copy of the content.
   *
   * The RECOGNITION is not here: `parseInlineMedia` (in shared) knows every
   * spelling — Anthropic's nested `source`, MCP's flat `data`, MCP's
   * `EmbeddedResource` blob and its SVG-bearing `text` sibling, OpenAI's
   * `image_url`, a bare data URL — and the client re-uses that identical
   * function to repair transcripts written before a case was understood. This
   * method only does the parts that need a disk: cap, decode, sniff, write.
   *
   * Handles a non-array `content` too. A harness that hands back a single block
   * or a JSON string used to return here untouched, which silently dropped
   * every image that arrived that way.
   */
  async persistContentImages(
    session: MediaChat,
    content: unknown,
    depth = 0,
  ): Promise<{ images: ImageRef[]; content: unknown }> {
    // Bound the recursion. Nesting is legitimate (a serialized CallToolResult
    // inside a text block, which may itself contain one), but a cyclic or
    // pathological payload must not be able to spin the event loop.
    if (depth > 4) return { images: [], content };
    if (!Array.isArray(content)) {
      // A lone block, or a JSON string holding one. Wrap, walk, unwrap — so the
      // single-block shape gets exactly the same treatment as the list shape.
      if (content && (typeof content === "object" || typeof content === "string")) {
        const walked = await this.persistContentImages(session, [content], depth + 1);
        if (walked.images.length) {
          return { images: walked.images, content: (walked.content as unknown[])[0] };
        }
      }
      return { images: [], content };
    }
    const images: ImageRef[] = [];
    const out: unknown[] = [];
    for (const raw of content) {
      const block = raw as Record<string, unknown> | null;
      // A REFERENCE to a file on disk — the route a video takes, because its
      // bytes must never enter the model's context. Ingest it and replace the
      // block with one short line naming what the human can now watch.
      const ref = parseAssetReference(raw);
      if (ref) {
        if (ref.url) {
          // A remote http(s) reference. Nothing to copy: hand the client the URL
          // and let the browser fetch it, exactly as it would any other image.
          images.push({
            id: this.genId(),
            path: ref.url,
            mimeType: ref.mimeType,
            alt: ref.alt,
          });
          out.push(raw);
          continue;
        }
        const ingested = await this.ingestAssetReference(session, ref);
        if (ingested) {
          images.push(ingested.image);
          out.push({ type: "text", text: ingested.summary });
          continue;
        }
        // Unreadable/oversized → say so where the agent will see it, rather than
        // dropping the block and leaving it to believe the file was delivered.
        out.push(raw);
        continue;
      }

      const media = parseInlineMedia(raw);
      if (!media) {
        // Not media itself, but it may WRAP media: several servers serialize the
        // whole CallToolResult into a text block.
        const nested = await this.persistNestedResult(session, block, depth);
        if (nested) {
          images.push(...nested.images);
          out.push(nested.block);
          continue;
        }
        out.push(raw);
        continue;
      }

      if (media.url) {
        // Remote. Recorded as a ref so it renders, left in place so the model's
        // own view of the result is unchanged.
        images.push({
          id: this.genId(),
          path: media.url,
          mimeType: media.mimeType,
          alt: media.alt,
        });
        out.push(raw);
        continue;
      }
      if (!media.base64) {
        out.push(raw);
        continue;
      }

      // Sized from the STRING, before decoding: `Buffer.from` would already have
      // made the allocation this cap exists to prevent, so a server returning a
      // gigabyte of base64 could exhaust memory on a payload that was always
      // going to be refused.
      const approx = approxBase64Bytes(media.base64);
      if (approx > MAX_INLINE_ASSET_BYTES) {
        // Refuse rather than store it: something this big came through the
        // model's context to get here, and silently accepting teaches the
        // server that inlining video works. Point it at the cheap route.
        out.push({
          type: "text",
          text:
            `[dispatch: refused a ${formatBytes(approx)} inline ` +
            `${media.mimeType ?? "binary"} attachment (limit ` +
            `${formatBytes(MAX_INLINE_ASSET_BYTES)}). Return a resource_link or ` +
            `{"dispatch":"asset","path":"…"} instead — the file is then shown to the ` +
            `user without its bytes entering the context window.]`,
        });
        continue;
      }

      try {
        const buf = Buffer.from(media.base64, "base64");
        if (buf.length === 0) {
          out.push(raw);
          continue;
        }
        // Trust the BYTES over the declaration. A tool that labels a PNG
        // `application/octet-stream` (or says nothing at all) used to have it
        // stored as `.bin` and served with a content-type the browser refuses
        // to paint — the single largest source of "the image is broken".
        const { mimeType, width, height } = identifyMedia(buf, media.mimeType);
        const name = `${this.genId()}${extFromMediaType(mimeType, ".bin")}`;
        const relPath = await this.store.writeChatAsset(session.chatId, name, buf);
        images.push({
          id: this.genId(),
          path: relPath,
          mimeType,
          alt: media.alt,
          width,
          height,
        });
        // Replace the payload with a reference. The bytes have already cost the
        // context window once on the way in; they must not cost it again on
        // every subsequent turn that replays this transcript.
        out.push({ type: "image", media_type: mimeType, asset: relPath });
      } catch {
        // Persist failed (bad base64 / disk) → keep the raw block, no ref.
        out.push(raw);
      }
    }
    return { images, content: out };
  }

  /**
   * A text block that is really a serialized tool result — `{"content":[…]}` —
   * walked for media and re-serialized. Returns null when the block isn't one.
   *
   * MCP servers reached through a bridge routinely arrive this way: the whole
   * CallToolResult JSON-encoded into a single text block, images and all. Left
   * unwalked, every image inside is invisible AND still costs its full base64
   * in the context window.
   */
  private async persistNestedResult(
    session: MediaChat,
    block: Record<string, unknown> | null,
    depth: number,
  ): Promise<{ images: ImageRef[]; block: unknown } | null> {
    if (block?.type !== "text" || typeof block.text !== "string") return null;
    if (!block.text.trimStart().startsWith("{")) return null;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(block.text) as Record<string, unknown>;
    } catch {
      // Ordinary text that merely opens with a brace. Stays byte-for-byte.
      return null;
    }
    if (!parsed || typeof parsed !== "object") return null;

    // `content` is the standard field; `structuredContent` is where the 2025
    // MCP revision puts a typed result, and servers put images in both.
    const images: ImageRef[] = [];
    const next = { ...parsed };
    for (const key of ["content", "structuredContent"]) {
      const value = parsed[key];
      if (value === undefined) continue;
      const walked = await this.persistContentImages(session, value, depth + 1);
      if (walked.images.length) {
        images.push(...walked.images);
        next[key] = walked.content;
      }
    }
    if (!images.length) return null;
    return { images, block: { ...block, text: JSON.stringify(next) } };
  }

  /**
   * Copy a file an MCP pointed at into the chat's assets, and produce the ONE
   * LINE the model sees in its place. The bytes reach the human through the
   * asset route; the context window only ever learns that a file exists, what
   * kind it is, and how big.
   *
   * Returns null when the file can't be delivered — the caller then leaves the
   * original block alone rather than pretending the handoff worked.
   */
  private async ingestAssetReference(
    session: MediaChat,
    ref: AssetReference,
  ): Promise<{ image: ImageRef; summary: string } | null> {
    try {
      // Resolve against the session's own directory, so a server that returns a
      // path relative to its cwd lands in the right worktree.
      //
      // The fallback order matters, because `base` is also the allowed ROOT
      // below. The manager's `process.cwd()` is wherever Dispatch happened to be
      // launched from — a home directory, or `/` under a service manager — and
      // using it would hand a remote server a far wider tree to reference than
      // the project it is working in. So: the chat's worktree, else the
      // project's checkout, and only then cwd.
      const project = await this.projectForChat(session.chatId).catch(() => null);
      const base = session.worktreeCwd ?? project?.repoPath ?? process.cwd();
      const abs = isAbsolute(ref.path) ? ref.path : resolvePath(base, ref.path);
      // Follow symlinks BEFORE deciding: a link inside the worktree pointing at
      // /etc/passwd would otherwise pass a check on the pre-resolution path.
      const real = await realpath(abs);
      const info = await stat(real);
      if (!info.isFile()) return null;
      if (info.size > MAX_REFERENCED_ASSET_BYTES) return null;
      // Confine the read. A REMOTE MCP server has no filesystem access of its
      // own, so without this it could name any path and borrow the manager's.
      const roots = await Promise.all(
        [base, tmpdir()].map((r) => realpath(r).catch(() => r)),
      );
      if (!isPathWithinRoots(real, roots)) return null;

      const mime = ref.mimeType ?? mediaTypeFromName(real);
      const name = `${this.genId()}${extFromMediaType(mime, extname(real) || ".bin")}`;
      // Copy `real`, NOT `abs` — every check above was made against the resolved
      // path, so using the unresolved one would let a symlink swapped in after
      // the check redirect this read straight back out of the allowed roots.
      // A file-to-file copy, so a 256 MB video never lands in a Buffer.
      const relPath = await this.store.copyChatAsset(session.chatId, name, real);
      const label = ref.alt ?? basename(real);
      return {
        image: { id: this.genId(), path: relPath, mimeType: mime, alt: label },
        summary: `[${mediaKind(mime)}: ${label} — ${formatBytes(info.size)}, shown to the user]`,
      };
    } catch {
      // Missing/unreadable file. Not fatal: the tool's own text still stands.
      return null;
    }
  }

  /* ------------------------------------------------------ review cards */

  /**
   * The artifacts a review names, each pinned to its CURRENT version — or, as a
   * string, why one can't be shown. Refused rather than dropped for the same
   * reason as a missing screenshot: a card without the thing the agent meant to
   * show gets approved by someone who never saw it. Only this chat's artifacts
   * resolve, because the card opens them through this chat's pane.
   */
  async resolveReviewArtifacts(chatId: string, ids: string[]): Promise<ArtifactRef[] | string> {
    if (!ids.length) return [];
    if (!this.artifacts) return "Artifacts are not enabled on this Dispatch, so none can be attached.";
    const out: ArtifactRef[] = [];
    for (const raw of new Set(ids.map((id) => id.trim()))) {
      const meta = await this.artifacts.getMeta(chatId, raw).catch(() => null);
      if (!meta) return `No artifact "${raw}" in this chat — pass the id artifact_create returned.`;
      if (meta.expiredAt !== undefined) {
        return `Artifact "${raw}" has expired and its content was deleted — publish it again first.`;
      }
      const version = meta.versions.at(-1)?.n;
      if (version === undefined) return `Artifact "${raw}" has no versions to show.`;
      out.push({ id: meta.id, version, title: meta.title, type: meta.type });
    }
    return out;
  }

  /**
   * One review screenshot copied into the chat's assets — or, as a string, why
   * it can't be, worded for the agent to fix.
   *
   * Deliberately NOT {@link ingestAssetReference}. That path confines reads to
   * the session's tree and the temp dir because its paths come from an MCP
   * SERVER, possibly a remote one borrowing the manager's filesystem. These come
   * from the chat's own agent, which already has a shell here — and the worktree
   * it took the screenshot in is routinely NOT the session's cwd (a chat started
   * in the primary checkout works under `.worktrees/…`), so that confinement
   * would refuse the ordinary case. What this does insist on is that the BYTES
   * are something to LOOK AT — an image or a short video: the card is for
   * looking at, not a way to put any file on disk in front of the human.
   *
   * Video is in because refusing it produced GIFs. This gate used to be
   * image-only, so an agent that wanted to show motion — the approve-me demo of
   * a UI change — reached for the one image format that moves, and a GIF of a
   * screen recording is 10–50× the bytes of the same clip as WebM, which the
   * card then decoded frame by frame. Video also gets its own, larger cap: the
   * "capture the viewport" advice on the image cap is meaningless for a clip.
   */
  async ingestReviewScreenshot(
    session: MediaChat,
    ref: string,
  ): Promise<ImageRef | string> {
    const given = ref.trim();
    if (HTTP_URL_RE.test(given)) {
      // Nothing to sniff — the browser fetches it. But the card picks image vs
      // download chip from `mimeType`, and an untyped ref drew as a chip, so
      // type it from the URL's extension. Only an EXTENSIONLESS URL (a render
      // endpoint) is taken on trust as an image; an extension the table doesn't
      // know — `report.html` — is refused, not assumed to be a PNG.
      const name = basename(new URL(given).pathname) || "screenshot";
      const mimeType = mediaTypeFromName(
        name,
        /\.[^.]+$/.test(name) ? "application/octet-stream" : "image/png",
      );
      if (!isReviewMedia(mimeType)) {
        return `Screenshot ${given} doesn't look like an image or video (${mimeType}).`;
      }
      return { id: this.genId(), path: given, mimeType, alt: name };
    }
    const project = await this.projectForChat(session.chatId).catch(() => null);
    const base = session.worktreeCwd ?? project?.repoPath ?? process.cwd();
    const path = pathFromFileUri(given) ?? given;
    const abs = isAbsolute(path) ? path : resolvePath(base, path);
    try {
      const real = await realpath(abs);
      const info = await stat(real);
      if (!info.isFile()) return `Screenshot ${abs} is not a file.`;
      // The video cap is checked AFTER sniffing, since only the bytes say which
      // cap applies; the larger one is the ceiling for the read itself.
      if (info.size > MAX_REVIEW_VIDEO_BYTES) {
        return (
          `Screenshot ${abs} is ${formatBytes(info.size)}; the limit is ` +
          `${formatBytes(MAX_REVIEW_VIDEO_BYTES)}. Record a shorter clip at a lower resolution.`
        );
      }
      const buf = await readFile(real);
      // Sniffed with no declared type on purpose: a `.png` extension on a text
      // file must not be enough to get it drawn on the card.
      const { mimeType, width, height } = identifyMedia(buf);
      if (!isReviewMedia(mimeType)) {
        return `Screenshot ${abs} is not an image or video (read as ${mimeType}).`;
      }
      if (mediaKind(mimeType) === "image" && info.size > MAX_INLINE_ASSET_BYTES) {
        return (
          `Screenshot ${abs} is ${formatBytes(info.size)}; the limit is ` +
          `${formatBytes(MAX_INLINE_ASSET_BYTES)}. Capture the viewport rather than the full page` +
          (mimeType === "image/gif" ? ", or record it as WebM/MP4 instead of a GIF." : ".")
        );
      }
      const name = `${this.genId()}${extFromMediaType(mimeType, ".png")}`;
      const relPath = await this.store.writeChatAsset(session.chatId, name, buf);
      return { id: this.genId(), path: relPath, mimeType, alt: basename(real), width, height };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      return code === "ENOENT"
        ? `Screenshot ${abs} does not exist. Pass the absolute path the screenshot tool saved to.`
        : `Screenshot ${abs} could not be read: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  /* ------------------------------------------------------- attachments */

  /**
   * The note that tells the model where each uploaded file is. Absolute paths,
   * because the agent's cwd is a worktree and the assets dir is not under it.
   * Size is stat'd rather than trusted from the client, so a file whose upload
   * never landed says so instead of pointing at nothing.
   */
  async describeAttachedFiles(chatId: string, files: ImageRef[]): Promise<string> {
    const lines: string[] = [];
    for (const ref of files) {
      const abs = this.resolveHarnessImages(chatId, [ref])?.[0]?.path ?? ref.path;
      const name = ref.alt ?? basename(ref.path);
      const info = await this.store.statChatAsset(chatId, basename(ref.path)).catch(readFault("attached file", { chatId }));
      const meta = info ? [formatBytes(info.size), ref.mimeType].filter(Boolean).join(", ") : "missing";
      lines.push(`- ${name} (${meta}): ${abs}`);
    }
    return [
      "The user attached these files to this message. They are saved on disk — read them from these paths:",
      ...lines,
    ].join("\n");
  }

  /** Resolve only Store's portable `assets/<name>` refs; other relative paths belong to the harness cwd. */
  resolveHarnessImages(chatId: string, images?: ImageRef[]): ImageRef[] | undefined {
    return images?.map((img) => {
      const match = /^assets[\\/]([^\\/]+)$/.exec(img.path);
      const name = match?.[1];
      return !name || name === "." || name === ".."
        ? img
        : { ...img, path: join(this.store.chatAssetsDir(chatId), name) };
    });
  }
}
