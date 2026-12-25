/**
 * Reads a chat's transcript: the newest page when it is opened, older pages on
 * scroll, full rows on demand. Owns which transcripts are loaded and which are
 * recent enough to keep.
 */
import { api, ApiError } from "../lib/api.js";
import { useMessages } from "./messages.js";
import { useCheckpoints } from "./checkpoints.js";
import { usePendingSends } from "./pendingSends.js";
import { restorePendingPermissions } from "./liveSession.js";

/** Chats whose transcript we've already fetched this session (reset on hydrate). */
const loadedChats = new Set<string>();

/** The next open of any chat reads its transcript again. For a connect, after which every one may be behind. */
export function forgetLoadedTranscripts(): void {
  loadedChats.clear();
}

/**
 * How many rows an initial transcript open pulls. The transcript is a WINDOW, not
 * the whole history: a long chat runs to thousands of rows / megabytes, and both
 * the fetch and the resulting DOM scale with it. Older rows page in on scroll.
 */
export const TRANSCRIPT_PAGE_SIZE = 150;

/** How many chats' transcripts stay resident (LRU) before older ones are evicted. */
const TRANSCRIPT_CACHE_SIZE = 3;

/**
 * Attempts (1 try + 2 retries) and the backoff between them: ~0.3s, then ~0.9s.
 *
 * Sized against what actually goes wrong. The server stalls its event loop for
 * whole seconds under load — `perf.log` on a busy box records single stalls of
 * 3.7–5.1 s — and a transcript read is the most expensive route it serves, so
 * the failures this recovers from are transient by construction: a request that
 * lost a race with a stall, a reverse proxy that gave up, a file momentarily
 * locked by a scanner. Two retries spans about 1.2 s of that, which is long
 * enough to outlast the common case and short enough that a genuinely broken
 * server still reaches the error state promptly rather than spinning.
 */
const TRANSCRIPT_RETRY_ATTEMPTS = 3;
const TRANSCRIPT_RETRY_BASE_MS = 300;

/**
 * Is this failure worth trying again?
 *
 * A 4xx is the server's considered answer — a deleted chat (404), a rejected
 * token (401) — and will say the same thing three times. A 5xx or a bare
 * network rejection is the box being overwhelmed, which is precisely the case
 * that resolves on its own. Retrying the first kind would turn a crisp "this
 * chat is gone" into a three-second hang.
 */
function isRetryable(err: unknown): boolean {
  return !(err instanceof ApiError) || err.status >= 500;
}

/**
 * One transcript fetch, retried through transient failure.
 *
 * The server half of this bug got the same treatment (`retryOnContention` in
 * `store/fsq.ts`), and both are needed: the server can only retry what reaches
 * it, and a request lost to a stalled loop or a proxy timeout never did.
 */
async function withTranscriptRetry<T>(fetchPage: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetchPage();
    } catch (err) {
      if (attempt >= TRANSCRIPT_RETRY_ATTEMPTS - 1 || !isRetryable(err)) throw err;
      await new Promise((r) => setTimeout(r, TRANSCRIPT_RETRY_BASE_MS * 3 ** attempt));
    }
  }
}

/** Most-recently-opened chat ids, newest first (drives transcript eviction). */
let recentChats: string[] = [];

/** Record a chat open and drop transcripts beyond the LRU window. */
function touchChat(chatId: string): void {
  recentChats = [chatId, ...recentChats.filter((id) => id !== chatId)].slice(
    0,
    TRANSCRIPT_CACHE_SIZE,
  );
  const keep = new Set(recentChats);
  // A chat that's been evicted must re-fetch on its next open, so drop its
  // "already loaded" mark in lockstep with the store eviction.
  for (const id of loadedChats) if (!keep.has(id)) loadedChats.delete(id);
  useMessages.getState().evictExcept(recentChats);
}

/**
 * Lazily fetch the NEWEST page of a chat's transcript + its rollback anchors
 * (once per session, until evicted). Older rows load on demand via
 * {@link loadOlderMessages}.
 */
export async function ensureChatMessages(chatId: string): Promise<void> {
  touchChat(chatId);
  if (loadedChats.has(chatId)) return;
  loadedChats.add(chatId);
  useMessages.getState().setPage(chatId, { load: "loading" });
  try {
    const messages = await withTranscriptRetry(() =>
      api.chats.messages(chatId, { limit: TRANSCRIPT_PAGE_SIZE }),
    );
    // A FULL page means the window is capped, so assume there's more above; a
    // short page proves we already hold the whole transcript.
    // A send whose live echo fell into a reconnect gap is in this page; its
    // ghost goes now, in the same tick, rather than sitting beside its own row.
    usePendingSends.getState().reconcile(chatId, messages);
    useMessages.getState().setForChat(chatId, messages, {
      hasMore: messages.length >= TRANSCRIPT_PAGE_SIZE,
      load: "ready",
    });
    // The snapshot never contains a still-open permission card, so re-open of a
    // chat blocked on one has to put it back explicitly.
    void restorePendingPermissions(chatId);
    const checkpoints = await api.chats.checkpoints(chatId).catch(() => []);
    useCheckpoints.getState().hydrate(chatId, checkpoints.map((c) => c.messageId));
  } catch {
    loadedChats.delete(chatId); // allow a retry on the next open
    // Say so. Leaving this `idle` is what rendered a failed load as "No messages
    // yet" — see {@link ChatPage.load}.
    useMessages.getState().setPage(chatId, { load: "failed" });
  }
}

/**
 * Re-run a transcript load the user is already looking at (the error state's
 * "Retry", and the reconnect path).
 *
 * Clears the "already loaded" mark first: without that, `ensureChatMessages`
 * returns immediately and the button does nothing. Separate from the automatic
 * retries inside the fetch because this one is a deliberate human act — it
 * starts a fresh budget rather than continuing a spent one.
 */
export async function reloadChatMessages(chatId: string): Promise<void> {
  loadedChats.delete(chatId);
  await ensureChatMessages(chatId);
}

/**
 * Page in the rows ABOVE the current window (the user scrolled to the top of the
 * transcript). No-op when there's nothing older or a page is already in flight.
 */
export async function loadOlderMessages(chatId: string): Promise<void> {
  const store = useMessages.getState();
  const page = store.pages[chatId];
  if (!page?.hasMore || page.loadingOlder) return;
  const oldest = store.byChat[chatId]?.[0];
  if (!oldest) return;

  store.setPage(chatId, { loadingOlder: true });
  try {
    const older = await api.chats.messages(chatId, {
      limit: TRANSCRIPT_PAGE_SIZE,
      beforeId: oldest.id,
    });
    useMessages.getState().prependForChat(chatId, older, {
      hasMore: older.length >= TRANSCRIPT_PAGE_SIZE,
      loadingOlder: false,
    });
  } catch {
    // Keep `hasMore` so the sentinel can retry on the next scroll.
    useMessages.getState().setPage(chatId, { loadingOlder: false });
  }
}

/**
 * Fetch the verbatim rows behind lean (clipped) ones — the transcript ships tool
 * payloads as previews, and expanding a card needs the real thing. Best-effort:
 * on failure the card keeps showing its preview.
 */
export async function hydrateFullRows(chatId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  try {
    const rows = await api.chats.messagesFull(chatId, ids);
    useMessages.getState().replaceRows(chatId, rows);
  } catch {
    /* the preview stays; expanding again retries */
  }
}

/**
 * Hydrate whichever half of a tool call the transcript clipped: the call's
 * input, its result, or both. Four run-group cards built this id list by hand
 * before opening their detail view.
 */
export function hydrateToolCall(
  use: { id: string; chatId: string; inputOmitted?: boolean },
  result?: { id: string; contentOmitted?: boolean },
): Promise<void> {
  const ids: string[] = [];
  if (use.inputOmitted) ids.push(use.id);
  if (result?.contentOmitted) ids.push(result.id);
  return hydrateFullRows(use.chatId, ids);
}
