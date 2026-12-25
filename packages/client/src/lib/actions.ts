/**
 * The typed action layer — the ONE way features mutate live state.
 *
 * Every WsClientAction has a named function here that sends a validated frame
 * over the singleton `ws` client (queued while the socket is down, so a click
 * during a blip still lands). REST-only affordances (image upload, file/diff
 * reads for Monaco) live here too, so a feature component never touches `fetch`,
 * `ws.send`, or a raw wire shape directly.
 *
 * Feature components: import `actions` and call e.g.
 *   actions.sendMessage(chat.id, { text, images, effort })
 *   actions.answerPermission(chat.id, req.id, "allow")
 *   const ref = await uploadChatImage(chat.id, file)
 */
import type {
  Effort,
  HarnessKind,
  ImageRef,
  MessagePart,
  PermissionDecision,
  SendMode,
} from "@dispatch/shared";
import { ws } from "./ws.js";
import { api, ApiError } from "./api.js";
import { useChats } from "../stores/chats.js";
import { newClientId, usePendingSends } from "../stores/pendingSends.js";
import { loadPrsOfAllChats } from "../stores/prs.js";

type Priority = "now" | "next" | "later";

/** Answer options for a permission card (allow with edited input / deny reason). */
export interface AnswerPermissionOptions {
  updatedInput?: Record<string, unknown>;
  /** Deny reason. */
  message?: string;
  /** Persist an "always allow" rule. */
  remember?: boolean;
}

/** The full client→server action surface. One function per WsClientAction. */
export const actions = {
  /* ------------------------------------------------------------ chats */

  createChat(input: {
    projectId: string;
    title?: string;
    modeId?: string;
    agentId?: string;
    effort?: Effort;
    harness?: HarnessKind;
    model?: string;
  }): void {
    ws.send({ type: "create-chat", ...input });
  },

  /** Subscribe/unsubscribe a chat's fine-grained stream (server fans out all). */
  subscribe(chatId: string): void {
    ws.send({ type: "subscribe", chatId });
  },
  unsubscribe(chatId: string): void {
    ws.send({ type: "unsubscribe", chatId });
  },

  /**
   * Send a user message (starts a turn, or acts on a running one per `sendMode`).
   *
   * `sendMode` is the ONE knob for a mid-turn send — steer into the live turn,
   * queue behind it, or interrupt it — and the server ignores it when nothing is
   * running. Omitted means steer, which is what this did before the field
   * existed.
   *
   * Pass `ghost: true` (the composer does) to draw the message in the
   * transcript at once as a pending row until the server answers for it — see
   * stores/pendingSends. Returns the send's `clientId` either way.
   */
  sendMessage(
    chatId: string,
    opts: {
      text?: string;
      images?: ImageRef[];
      parts?: MessagePart[];
      effort?: Effort;
      priority?: Priority;
      sendMode?: SendMode;
      ghost?: boolean;
    } = {},
  ): string {
    const clientId = newClientId();
    // Added BEFORE the frame goes out: in the mock and on a loopback socket the
    // server's echo can be reduced before `ws.send` even returns, and a ghost
    // added after its own row would never be cleared.
    if (opts.ghost) {
      usePendingSends.getState().add({
        clientId,
        chatId,
        text: opts.text,
        images: opts.images,
        effort: opts.effort,
        sendMode: opts.sendMode,
        ts: Date.now(),
        state: "sending",
      });
    }
    const epoch = ws.send({
      type: "send-message",
      chatId,
      text: opts.text,
      images: opts.images,
      parts: opts.parts,
      effort: opts.effort,
      priority: opts.priority,
      sendMode: opts.sendMode,
      clientId,
    });
    if (opts.ghost && epoch !== undefined) usePendingSends.getState().sentOn(chatId, clientId, epoch);
    return clientId;
  },

  /**
   * Send a failed ghost again, under the SAME `clientId` — so if the first
   * attempt did reach the server after all, the server drops this one as a
   * repeat instead of the agent getting the message twice.
   */
  retrySend(chatId: string, clientId: string): void {
    const ghost = usePendingSends.getState().byChat[chatId]?.find((p) => p.clientId === clientId);
    if (!ghost) return;
    usePendingSends.getState().resend(chatId, clientId, undefined);
    const epoch = ws.send({
      type: "send-message",
      chatId,
      text: ghost.text,
      images: ghost.images,
      effort: ghost.effort,
      sendMode: ghost.sendMode,
      clientId,
    });
    if (epoch !== undefined) usePendingSends.getState().sentOn(chatId, clientId, epoch);
  },

  /** Queue a steering message while a turn is running. */
  steer(chatId: string, text: string, priority?: Priority): void {
    ws.send({ type: "steer", chatId, text, priority });
  },

  /* ----------------------------------------------------- attention/answers */

  answerPermission(
    chatId: string,
    requestId: string,
    decision: PermissionDecision,
    opts: AnswerPermissionOptions = {},
  ): void {
    ws.send({
      type: "answer-permission",
      chatId,
      requestId,
      decision,
      updatedInput: opts.updatedInput,
      message: opts.message,
      remember: opts.remember,
    });
  },

  answerQuestion(
    chatId: string,
    requestId: string,
    opts: {
      optionId?: string;
      answer?: string;
      /** Extra instructions carried alongside the chosen option. */
      notes?: string;
      /** Images pasted into those notes, already uploaded as chat assets. */
      images?: ImageRef[];
      /** Per-question answers for a multi-question ask (supersedes optionId/answer). */
      answers?: {
        questionIndex: number;
        optionId?: string;
        answer?: string;
        notes?: string;
        images?: ImageRef[];
      }[];
    } = {},
  ): void {
    ws.send({
      type: "answer-question",
      chatId,
      requestId,
      optionId: opts.optionId,
      answer: opts.answer,
      notes: opts.notes,
      images: opts.images,
      answers: opts.answers,
    });
  },

  /** Keep an agent-configured question timeout alive while the human answers. */
  questionActivity(chatId: string, requestId: string): void {
    ws.send({ type: "question-activity", chatId, requestId });
  },

  /** Decline an AskUserQuestion prompt without answering it. */
  declineQuestion(chatId: string, requestId: string): void {
    ws.send({ type: "decline-question", chatId, requestId });
  },

  /* ------------------------------------------------ mode / agent / effort */

  /** `null` clears the chat's pin: it inherits project → app from then on. */
  setMode(chatId: string, modeId: string | null): void {
    ws.send({ type: "set-mode", chatId, modeId });
  },
  setAgent(chatId: string, agentId: string | null): void {
    ws.send({ type: "set-agent", chatId, agentId });
  },
  /** `null` clears the pin, as in {@link setMode}. */
  setEffort(chatId: string, effort: Effort | null): void {
    ws.send({ type: "set-effort", chatId, effort });
  },
  /** Switch the model backing the chat's session (applies live + persists). `null` clears the pin. */
  setModel(chatId: string, model: string | null): void {
    ws.send({ type: "set-model", chatId, model });
  },
  /** Continue this transcript on another runtime through a neutral handoff. */
  setHarness(chatId: string, harness: HarnessKind): void {
    ws.send({ type: "set-harness", chatId, harness });
  },
  /**
   * Move this chat to another login account. Same provider keeps the native
   * session when the server can carry it; another provider's account is a
   * provider move.
   */
  setSubscription(chatId: string, subscriptionId: string): void {
    ws.send({ type: "set-subscription", chatId, subscriptionId });
  },

  /* ---------------------------------------------------------------- title */

  /** (Re)generate the chat's AI title from its recent messages. */
  regenerateTitle(chatId: string): void {
    ws.send({ type: "regenerate-title", chatId });
  },

  /** Rename the chat to an explicit title (persists + emits chat-update). */
  setTitle(chatId: string, title: string): void {
    ws.send({ type: "set-title", chatId, title });
  },

  /* --------------------------------------------------- run control / rollback */

  interrupt(chatId: string): void {
    ws.send({ type: "interrupt", chatId });
  },
  /** Compact the model's context in place, optionally telling the summary what to keep. */
  compactContext(chatId: string, focus?: string): void {
    const trimmed = focus?.trim();
    ws.send({ type: "compact-context", chatId, ...(trimmed ? { focus: trimmed } : {}) });
  },
  /** Clear the model's context (native SDK `/clear`); the transcript is kept. */
  clearContext(chatId: string): void {
    ws.send({ type: "clear-context", chatId });
  },
  /** Settle a `failed`/`error` chat back to idle without sending a message. */
  clearError(chatId: string): void {
    ws.send({ type: "clear-error", chatId });
  },
  rollback(chatId: string, messageId: string): void {
    ws.send({ type: "rollback", chatId, messageId });
  },

  /* ---------------------------------------------------------- runners */

  startRunner(input: {
    subAppId: string;
    /** Explicit dir to run in, or omit and pass `branch` to resolve one. */
    worktreePath?: string;
    /** Branch to run on (resolves to / creates a worktree server-side). */
    branch?: string;
    projectId?: string;
    chatId?: string;
  }): void {
    ws.send({ type: "start-runner", ...input });
  },
  stopRunner(runnerId: string): void {
    ws.send({ type: "stop-runner", runnerId });
  },

  /* --------------------------------------------------------- worktrees */

  createWorktree(input: {
    chatId: string;
    projectId: string;
    branch: string;
  }): void {
    ws.send({ type: "create-worktree", ...input });
  },
  removeWorktree(input: { worktreePath: string; chatId?: string }): void {
    ws.send({ type: "remove-worktree", ...input });
  },
  /** Unlink a worktree from a chat's attribution (keeps it on disk) — fixes a
   *  worktree wrongly shown under this chat. */
  detachWorktree(input: { chatId: string; worktreePath: string }): void {
    ws.send({ type: "detach-worktree", ...input });
  },

  /**
   * Cancel the auto-resume scheduled after a usage limit. REST (not the socket)
   * because the caller awaits the outcome to un-busy its button; the resulting
   * `chat-update` is what actually re-renders every tab.
   */
  async cancelResume(chatId: string): Promise<void> {
    const chat = await api.chats.cancelResume(chatId);
    useChats.getState().upsertChat(chat);
  },

  /* ---------------------------------------------- github control plane */

  ghAction(input: {
    op:
      | "ship"
      | "refresh"
      | "merge"
      | "hold"
      | "unhold"
      | "label"
      | "unlabel"
      | "rerun"
      | "resolve-thread"
      | "review"
      | "dispatch";
    chatId?: string;
    projectId?: string;
    prNumber?: number;
    label?: string;
    threadId?: string;
    workflow?: string;
    ref?: string;
    inputs?: Record<string, string>;
  }): void {
    ws.send({ type: "gh-action", ...input });
  },
};

export type Actions = typeof actions;

/* ------------------------------------------------------- REST-only helpers */

/** Read a Blob/File as a `data:` URL (for image upload). */
function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsDataURL(blob);
  });
}

/**
 * Upload a pasted/dropped image (File/Blob or a data URL) to a chat's assets and
 * return an ImageRef ready to hand to `actions.sendMessage({ images: [ref] })`.
 */
export async function uploadChatImage(
  chatId: string,
  source: File | Blob | string,
  meta?: { alt?: string; width?: number; height?: number },
): Promise<ImageRef> {
  let data: string;
  let mimeType: string | undefined;
  let filename: string | undefined;
  if (typeof source === "string") {
    data = source;
  } else {
    data = await blobToDataUrl(source);
    mimeType = source.type || undefined;
    filename = source instanceof File ? source.name : undefined;
  }
  return api.chats.uploadAsset(chatId, {
    data,
    mimeType,
    filename,
    alt: meta?.alt,
    width: meta?.width,
    height: meta?.height,
  });
}

/**
 * Load every chat of one project, past the load cap.
 *
 * What the sidebar's "N older" footer calls. Merges rather than replaces, and
 * marks the project loaded so the footer stops offering — until the next
 * hydrate, which re-applies the cap and brings it back.
 *
 * Their PRs come first, so that no chat appears without its own. When those cannot
 * be read the chats still appear, and each row asks for what it shows.
 */
export async function loadOlderChats(projectId: string): Promise<number> {
  const [chats] = await Promise.all([
    api.chats.list(projectId, { all: true }),
    loadPrsOfAllChats(projectId).catch(() => {}),
  ]);
  useChats.getState().mergeChats(chats, { fullyLoadedProject: projectId });
  return chats.length;
}

/**
 * Make sure one chat is in the store, fetching it by id if the cap left it out.
 *
 * The cap's one real hazard: a chat reached by something that does NOT go
 * through the loaded list — a `#chat=` deep link, a `chat_find` result, an
 * Attention item for a chat whose project is capped — would select an id the
 * store has never seen, and `visibleChat` renders the empty state for it. One
 * `GET /api/chats/:id` is cheap and makes "every chat is still reachable" true
 * rather than nearly true.
 *
 * Resolves false ONLY when the server says the chat does not exist (deleted, or
 * a stale link), so a caller can tell "not loaded" from "not there". Any other
 * failure rejects: a server that is restarting knows nothing about the chat, and
 * answering false for it would report a chat as deleted that is still there.
 */
export async function ensureChatLoaded(chatId: string): Promise<boolean> {
  if (useChats.getState().byId[chatId]) return true;
  try {
    const chat = await api.chats.get(chatId);
    useChats.getState().mergeChats([chat]);
    return true;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return false;
    throw err;
  }
}

/**
 * Delete a chat server-side (DELETE /api/chats/:id): stops its live broker
 * session, clears its Attention Queue items, and removes the transcript +
 * checkpoints on disk. The caller purges the client stores + reselects a chat
 * (see `useChats.removeChat`) — deletion is REST-only, with no bus broadcast.
 */
export function deleteChat(chatId: string): Promise<void> {
  return api.chats.remove(chatId);
}

// Re-export the read helpers features use for Monaco so they import from one place.
// (`assetUrl` is deliberately NOT re-exported: it is not a usable `<img src>` —
// see lib/assetSrc.ts.)
export type {
  WorktreeFileContent,
  WorktreeImageContent,
  ServerWorktreeDiff,
  ServerFileDiff,
} from "./api.js";

/**
 * Read a worktree file (working tree, or at `ref` for the base side of a diff).
 * Pass `mergeBase` for a branch diff: it reads the fork point rather than the
 * ref's tip, matching the changed-file list.
 */
export const readWorktreeFile = (
  worktreePath: string,
  relPath: string,
  ref?: string,
  mergeBase?: boolean,
) => api.worktrees.file(worktreePath, relPath, ref, mergeBase);

/** Fetch an image preview; closing the viewer aborts this request if still live. */
export const readWorktreeImage = (
  worktreePath: string,
  relPath: string,
  signal?: AbortSignal,
) => api.worktrees.image(worktreePath, relPath, signal);

/** Save edited working-tree file content (editable Monaco config editor). */
export const writeWorktreeFile = (
  worktreePath: string,
  relPath: string,
  content: string,
) => api.worktrees.writeFile(worktreePath, relPath, content);
