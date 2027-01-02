/** Chats: the list, transcripts, artifacts, images, and what a chat's composer offers. */
import type {
  Chat,
  ChatMediaItem,
  ArtifactContent,
  ArtifactHead,
  ArtifactMeta,
  ArtifactStorage,
  ArtifactStoragePatch,
  ChatMessage,
  ImageRef,
  Checkpoint,
  SlashCommandCatalog,
  ContextUsage,
  WorkflowExemption,
  ChatSearchFrame,
  ChatWake,
  BrowserPreviewStatus,
} from "@dispatch/shared";
import {
  ArtifactMetaSchema,
  BrowserPreviewStatusSchema,
  ChatMessageSchema,
  ChatSchema,
  ChatWakeSchema,
  CheckpointSchema,
  ImageRefSchema,
  SlashCommandCatalogSchema,
  WorkflowExemptionSchema,
} from "@dispatch/shared";
import { sessionFetch } from "../../stores/auth.js";
import { failureOf } from "../apiError.js";
import { BASE, request, get, stream, post, put, del, qs, route } from "./http.js";

/** The pins on a chat that `null` un-sets — see `api.chats.update`. */
export type ChatTriState =
  | "shellFilter"
  | "showInjectedContext"
  | "effort"
  | "model"
  | "modeId"
  | "terminalBackend";

export type ChatPatch = Omit<Partial<Chat>, ChatTriState> & {
  [K in ChatTriState]?: Chat[K] | null;
};

/** Body accepted by POST /api/chats/:id/assets. */
export interface UploadAssetBody {
  /** Base64 or a `data:<mime>;base64,<…>` URL. */
  data: string;
  mimeType?: string;
  alt?: string;
  width?: number;
  height?: number;
  filename?: string;
}

/**
 * Resolve an ImageRef to its serve endpoint. `data:`/`http(s)`/`blob:` pass
 * through; a stored relative asset path maps to `/api/chats/:id/assets/:name`.
 *
 * NOT a `src=` you can hand to an `<img>`: that endpoint is behind the bearer
 * auth gate and a subresource request carries no token. Use `useAssetSrc` /
 * `AssetImage` (lib/assetSrc.ts), which fetch it through the session.
 */
export function assetUrl(chatId: string, image: { path: string }): string {
  const p = image.path;
  if (/^(https?:|data:|blob:)/i.test(p)) return p;
  const name = p.split(/[\\/]/).pop() ?? p;
  return `${BASE}/api/chats/${chatId}/assets/${encodeURIComponent(name)}`;
}

/**
 * The endpoint that serves a file from the PROJECT filesystem — what an agent's
 * `![chart](out/chart.png)` resolves to.
 *
 * Separate from `assetUrl` because the two answer different questions.
 * `assets/<name>` is content-addressed and immutable; a working-tree path is
 * live, relative to the chat's worktree, and confined server-side. Conflating
 * them would mean either caching a live file forever or re-fetching an
 * immutable one on every scroll.
 */
export function fsAssetUrl(chatId: string, path: string): string {
  return `${BASE}/api/chats/${chatId}/fs-asset?path=${encodeURIComponent(path)}`;
}

/* chats + transcript */
export const chats = {
  /**
   * Chats, newest activity first, CAPPED per project (see the server's
   * `services/chat-load-cap.ts`). `all` fetches past the cap — what the
   * sidebar's "show older" does — and is the only way to get the whole set.
   * Four optional fields are never sent (`chatRow` in that file).
   */
  list: (projectId?: string, opts?: { all?: boolean }) =>
    // Unchecked for its cost: see check.ts.
    get<Chat[]>(`/api/chats${qs({ projectId, all: opts?.all ? 1 : undefined })}`),
  /**
   * How many chats each project HAS, against the cap that is loading them.
   * Both numbers, because a project sitting exactly at its cap is otherwise
   * indistinguishable from one that has nothing more to show.
   */
  totals: () =>
    get<{ totals: Record<string, number>; limit: number }>("/api/chats/totals"),
  /**
   * Search every chat's transcript, newest first, a day at a time — one frame
   * per page as the server's walk reaches it. Abort `signal` to stop it: the
   * server cancels its scan when the connection closes.
   */
  search: (q: string, onFrame: (frame: ChatSearchFrame) => void, signal?: AbortSignal) =>
    stream<ChatSearchFrame>(`/api/chats/search${qs({ q })}`, onFrame, signal),
  get: (id: string) => get<Chat>(route`/api/chats/${id}`, ChatSchema),
  create: (body: { projectId: string; title?: string; modeId?: string; agentId?: string }) =>
    post<Chat>("/api/chats", body, ChatSchema),
  /**
   * Merge metadata onto a chat. Every tri-state field — the pins that inherit
   * project → app when absent — takes `null` to CLEAR the pin; JSON has no
   * `undefined`, so absence alone can only mean "leave it".
   */
  update: (id: string, body: ChatPatch) => put<Chat>(route`/api/chats/${id}`, body, ChatSchema),
  remove: (id: string) => del<void>(`/api/chats/${id}`),
  /**
   * Every image in the chat, in transcript order.
   *
   * Deliberately NOT derived from `messages` above: that is a 150-row window,
   * so a gallery built from it silently reports a total that measures how far
   * the human scrolled rather than how many pictures the chat holds.
   */
  media: async (id: string) =>
    (await get<{ items: ChatMediaItem[] }>(`/api/chats/${id}/media`)).items,
  /** The chat's artifacts, most recently edited first. */
  /**
   * The browser live preview probe — which bundled browser servers have a
   * browser up for this chat, and their pages. See shared/browser-preview.ts.
   */
  browser: (id: string) => get<BrowserPreviewStatus>(
    route`/api/chats/${encodeURIComponent(id)}/browser`,
    BrowserPreviewStatusSchema,
  ),
  artifacts: (id: string) => get<ArtifactMeta[]>(route`/api/chats/${id}/artifacts`, ArtifactMetaSchema.array()),
  /**
   * One version of an artifact (default: the newest). Content comes back as
   * JSON on purpose — it is rendered into a sandboxed `srcdoc`, never loaded
   * from a URL on this origin. A 410 means retention deleted it.
   */
  artifact: (id: string, artifactId: string, version?: number) =>
    get<ArtifactContent>(
      `/api/chats/${id}/artifacts/${encodeURIComponent(artifactId)}${qs({ version })}`,
    ),
  /**
   * Which version "latest" is right now, plus project and expiry — no
   * content. The browser cache asks this first and only downloads a version
   * it does not already hold. A 410 means retention deleted it.
   */
  artifactHead: (id: string, artifactId: string, version?: number) =>
    get<ArtifactHead>(`/api/chats/${id}/artifacts/${encodeURIComponent(artifactId)}/head${qs({ version })}`),
  /** The artifact's persisted `localStorage` (per artifact, every version). */
  artifactStorage: (id: string, artifactId: string) =>
    get<ArtifactStorage>(`/api/chats/${id}/artifacts/${encodeURIComponent(artifactId)}/storage`),
  /**
   * One batch of the page's writes: `clear` first, then `set` (null removes).
   * `keepalive` for the flush on `pagehide`, the one call that must outlive
   * the page it was made from.
   */
  artifactStoragePatch: (
    id: string,
    artifactId: string,
    body: ArtifactStoragePatch,
    opts?: { keepalive?: boolean },
  ) =>
    request<{ chars: number }>(
      "PATCH",
      `/api/chats/${id}/artifacts/${encodeURIComponent(artifactId)}/storage`,
      body,
      opts?.keepalive ? { keepalive: true } : undefined,
    ),
  /**
   * One asset's bytes, by content hash, as a Blob of `type` — reporting bytes
   * as they arrive, since a 200 MB bundle is a long wait and a bar beats a
   * spinner for it. A Blob, not an ArrayBuffer: it crosses `postMessage` into
   * the frame by reference, where a buffer would be copied or, transferred,
   * gone for the next Reload. Immutable, so the browser cache serves a re-open.
   */
  artifactBlob: async (
    id: string,
    sha256: string,
    type: string,
    onBytes?: (n: number) => void,
    signal?: AbortSignal,
  ): Promise<Blob> => {
    const res = await sessionFetch(`${BASE}/api/chats/${id}/artifact-blobs/${sha256}`, { signal });
    if (!res.ok) throw await failureOf(res, { message: `Asset download failed (HTTP ${res.status}).` });
    if (!res.body || !onBytes) return new Blob([await res.arrayBuffer()], { type });
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      onBytes(value.byteLength);
    }
    return new Blob(chunks as BlobPart[], { type });
  },
  /** Runtime errors the viewer caught, so `artifact_read` can tell the agent. */
  artifactErrors: (id: string, artifactId: string, version: number, errors: string[]) =>
    post<void>(`/api/chats/${id}/artifacts/${encodeURIComponent(artifactId)}/errors`, { version, errors }),
  /**
   * A WINDOW of a chat's transcript, newest-first-biased and LEAN: bulky tool
   * payloads the collapsed cards don't render arrive clipped + flagged (see
   * `messagesFull` for hydrate-on-expand). Page backwards with `beforeId`.
   */
  messages: (
    id: string,
    opts?: { limit?: number; afterId?: string; beforeId?: string },
  ) =>
    get<ChatMessage[]>(
      route`/api/chats/${id}/messages${qs({
        limit: opts?.limit,
        afterId: opts?.afterId,
        beforeId: opts?.beforeId,
      })}`,
      ChatMessageSchema.array(),
    ),
  /** Verbatim rows by id — the full payload behind a clipped (lean) row. */
  messagesFull: (id: string, ids: string[]) =>
    get<ChatMessage[]>(
      route`/api/chats/${id}/messages/full${qs({ ids: ids.join(",") })}`,
      ChatMessageSchema.array(),
    ),
  /**
   * OS processes held per chat — its runtime subprocess, every MCP server
   * under it, and its background shells. One answer for every chat, because
   * the sidebar labels every row from one poll.
   */
  processes: () =>
    get<{ byChat: Record<string, { session: number; shells: number }>; at: number }>(
      "/api/chats/processes",
    ),
  /**
   * Reap those processes for a BRANCH — a chat plus the reviewer chats folded
   * under it, which is what the row's number counts. The session records
   * survive; each chat simply starts a fresh subprocess on its next message.
   * `keepQueued` also keeps a message that is still waiting for its turn to start.
   */
  killProcesses: (chatIds: string[], keepQueued = false) =>
    post<{ chatIds: string[]; freed: number; spared: number }>("/api/chats/processes/kill", { chatIds, keepQueued }),
  checkpoints: (id: string) => get<Checkpoint[]>(route`/api/chats/${id}/checkpoints`, CheckpointSchema.array()),
  /**
   * Human-approved guard lifts live on this chat's session. Live-session
   * state, so a chat that isn't running answers `[]` — there is nowhere for an
   * exemption to persist, by design.
   */
  exemptions: (id: string) => get<WorkflowExemption[]>(
    route`/api/chats/${id}/exemptions`,
    WorkflowExemptionSchema.array(),
  ),
  /** Revoke one (the header chip's action). 404 when it's already gone. */
  revokeExemption: (id: string, exemptionId: string) =>
    del<void>(`/api/chats/${id}/exemptions/${exemptionId}`),
  /** Messages queued to wake this chat at a set time, soonest first. */
  wakes: (id: string) => get<ChatWake[]>(route`/api/chats/${id}/wakes`, ChatWakeSchema.array()),
  /** Take one back. 404 when it has already been delivered or cancelled. */
  cancelWake: (id: string, wakeId: string) => del<void>(route`/api/chats/${id}/wakes/${wakeId}`),
  /** Cancel the auto-resume scheduled after a usage limit (409 if none). */
  cancelResume: (id: string) => post<Chat>(route`/api/chats/${id}/resume/cancel`, undefined, ChatSchema),
  /** Newest session start that recorded its sent context (lean), or null. */
  sentContext: (id: string) =>
    get<{ row: ChatMessage | null }>(`/api/chats/${id}/sent-context`),
  /** Live context-window breakdown (null when the subprocess isn't live). */
  contextUsage: (id: string) =>
    get<{ usage: ContextUsage | null }>(`/api/chats/${id}/context-usage`),
  /** Upload a pasted/dropped image; returns an ImageRef usable in send-message. */
  uploadAsset: (id: string, body: UploadAssetBody) =>
    post<ImageRef>(route`/api/chats/${id}/assets`, body, ImageRefSchema),
};

/**
 * The composer's `/` menu for one chat: every skill it can run plus the
 * runtime's built-ins. Per-chat because it depends on the chat's working
 * directory — see `routes/commands.ts`.
 */
export const commands = (chatId: string) =>
  get<SlashCommandCatalog>(route`/api/chats/${chatId}/commands`, SlashCommandCatalogSchema);
