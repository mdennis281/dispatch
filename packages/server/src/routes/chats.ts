/**
 * REST CRUD for chats + their transcript.
 *   GET    /api/chats?projectId=&all=  → Chat[] (newest N per project; see
 *                                     services/chat-load-cap.ts)
 *   GET    /api/chats/totals        → { totals, limit } — chats per project vs cap
 *   GET    /api/chats/search?q=     → NDJSON ChatSearchFrame stream (palette search)
 *   POST   /api/chats               → create (registers a broker session)
 *   GET    /api/chats/:id           → Chat | 404
 *   PUT    /api/chats/:id           → merge metadata (title/mode/agent/effort…)
 *   DELETE /api/chats/:id           → stop + drop session, clear attention, delete
 *                                     record, broadcast chat-deleted
 *   GET    /api/chats/:id/messages?limit=&afterId=&beforeId=&full=
 *                                   → ChatMessage[] (a window; lean unless full=1)
 *   GET    /api/chats/:id/messages/full?ids=a,b → ChatMessage[] (verbatim rows)
 *   GET    /api/chats/:id/sent-context → { row } newest init row with a sent context (lean)
 *   GET    /api/chats/:id/checkpoints → Checkpoint[] (rollback anchors)
 *   GET    /api/chats/:id/exemptions → WorkflowExemption[] (live guard lifts)
 *   DELETE /api/chats/:id/exemptions/:exemptionId → revoke one
 *   GET    /api/chats/:id/wakes     → ChatWake[] (messages queued to wake it)
 *   DELETE /api/chats/:id/wakes/:wakeId → cancel one
 *   GET    /api/chats/processes     → { byChat, at } — OS processes per chat
 *   POST   /api/chats/processes/kill → reap a branch's processes
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import {
  AUTHORED_NAME_RE,
  ChatSchema,
  EffortSchema,
  HarnessKindSchema,
  HttpError,
  type ChatMessage,
  type ChatSearchFrame,
} from "@dispatch/shared";
import { chatOr404 } from "../http/lookups.js";
import {
  AnyFields,
  optionalText,
  parseBody,
  parseMerged,
  parseQuery,
  queryFlag,
  queryNumber,
  requiredText,
  trimmedText,
  ValidationError,
} from "../http/validate.js";
import { createChat } from "../services/chat-creation.js";
import { streamNdjson } from "./ndjson.js";
import { leanRows } from "../services/transcript-lean.js";
import { searchChatsByAge } from "../services/chat-search.js";
import { chatTotalsByProject, listCappedChats, loadCapDeps } from "../services/chat-load-cap.js";
import { deleteChat } from "../services/chat-deletion.js";
import { readFault } from "../store/read-fault.js";

/** Cap on one hydrate request (a card needs 2 — its tool_use + tool_result). */
const MAX_HYDRATE_IDS = 50;

/** Which chats to list. `GET /api/prs/listed` takes the same, for the PRs that go with them. */
export const ChatListQuery = z.object({ projectId: optionalText, all: queryFlag.optional() });
const SearchQuery = z.object({ q: trimmedText });

const CreateBody = z.object({
  projectId: requiredText,
  title: z.string().optional(),
  modeId: z.string().optional(),
  agentId: z.string().optional(),
  personaId: z.string().regex(AUTHORED_NAME_RE, "must be a persona name; omit it for off").optional(),
  effort: EffortSchema.optional(),
  harness: HarnessKindSchema.optional(),
  model: z.string().optional(),
});

const WindowQuery = z.object({
  limit: queryNumber({ min: 0, int: true }),
  afterId: optionalText,
  beforeId: optionalText,
  full: queryFlag.optional(),
});

const HydrateQuery = z.object({
  ids: requiredText
    .transform((raw) => raw.split(",").map((id) => id.trim()).filter(Boolean))
    .refine((ids) => ids.length > 0, { error: "required" })
    .refine((ids) => ids.length <= MAX_HYDRATE_IDS, { error: `must name at most ${MAX_HYDRATE_IDS} messages` }),
});

const KillBody = z.object({ chatIds: z.array(requiredText).min(1), keepQueued: z.boolean().default(false) });

type OneChat = { Params: { id: string } };

export function registerChatRoutes(app: FastifyInstance): void {
  const { store, bus } = app.cm;
  const { broker, chatProcesses } = app.services;

  const capDeps = loadCapDeps(app.services);

  app.get("/api/chats", async (req) => listCappedChats(store, capDeps, parseQuery(req, ChatListQuery)));

  /**
   * What the cap is hiding. Registered before `/api/chats/:id` for readability
   * only — a static segment already beats a parametric one in the router.
   */
  app.get("/api/chats/totals", async () => chatTotalsByProject(store));

  /**
   * The command palette's transcript search, as a stream. One NDJSON frame per
   * page of the age walk (see services/chat-search.ts), so the palette lists
   * today's matches while last month's are still being read.
   *
   * The socket closing IS the cancel. The palette drops it the moment the
   * query changes or the palette closes, and without that every keystroke of a
   * typed query would leave a full-history scan running behind it.
   */
  app.get("/api/chats/search", async (req, reply) => {
    const { q } = parseQuery(req, SearchQuery);

    await streamNdjson<ChatSearchFrame>(reply, async (send, signal) => {
      const walk = searchChatsByAge(
        { listChats: () => store.listChats(), findChats: (fq) => app.services.inspect.findChats(fq) },
        { query: q, signal },
      );
      for await (const frame of walk) send(frame);
    });
  });

  app.post("/api/chats", async (req, reply) => {
    const chat = await createChat(app.services, parseBody(req, CreateBody));
    return reply.code(201).send(chat);
  });

  app.get<OneChat>("/api/chats/:id", async (req) => chatOr404(store, req.params.id));

  app.put<OneChat>("/api/chats/:id", async (req) => {
    const { ext, ...fields } = parseBody(req, AnyFields);
    if ("personaId" in fields) throw new ValidationError("Use the chat persona endpoint to change persona.");
    if (ext !== undefined && (typeof ext !== "object" || Array.isArray(ext))) {
      throw new ValidationError("ext must be an object keyed by plugin id");
    }
    let existing = await chatOr404(store, req.params.id);
    // `ext` is the per-plugin bag (see `Chat.ext`) and merges PER KEY: a
    // plugin writing `{ ext: { voice: {…} } }` must not wipe what another
    // plugin keeps under its own id, and the spread below would. `null`
    // under a key clears that key, the same wire convention as the pins. A
    // top-level `ext: null` goes through the pin loop and clears the lot.
    //
    // The merge runs INSIDE the store's chat lock (`patchChatExt`), not
    // here: two plugins answering the same `chat-update` both read the same
    // cached row, and a merge against that row lets the second write erase
    // the first with a 200. The rest of the body still takes the old path
    // over the row the patch returned.
    if (ext) {
      const patched = await store.patchChatExt(req.params.id, ext as Record<string, unknown>);
      if (!patched) throw new HttpError(404, "chat not found");
      if (Object.keys(fields).length === 0) {
        bus.publish({ type: "chat-update", chat: patched });
        return patched;
      }
      existing = patched;
    }
    // JSON cannot carry `undefined`, so `null` is the wire form of "clear this
    // pin and inherit" — for EVERY tri-state field, not a per-field special
    // case. `shellFilter` alone used to get this treatment, which is why a
    // chat that had once toggled `showInjectedContext` could never go back to
    // inheriting its project's answer. The chain that then applies is
    // `resolveChatPosture` / `resolveLayered`; the row just stops answering.
    const changes: Record<string, unknown> = ext === null ? { ...fields, ext } : fields;
    const merged: Record<string, unknown> = { ...existing, ...changes };
    for (const key of Object.keys(changes)) if (changes[key] === null) delete merged[key];
    const saved = await store.saveChat(parseMerged({
      ...merged,
      id: req.params.id,
      projectId: existing.projectId,
      updatedAt: Date.now(),
    }, ChatSchema));
    bus.publish({ type: "chat-update", chat: saved });
    if (saved.terminalBackend !== existing.terminalBackend) {
      await broker.terminalPinSaved(saved.id, existing.terminalBackend);
    }
    return saved;
  });

  // Through `deleteChat` — the same path the retention sweep uses — because
  // `store.deleteChat` alone strands the session, its processes and its refs.
  app.delete<OneChat>("/api/chats/:id", async (req, reply) => {
    await deleteChat({ ...app.services, store, bus }, req.params.id, "everything");
    return reply.code(204).send();
  });

  /**
   * A WINDOW of the transcript, LEAN by default (see services/transcript-lean.ts):
   * bulky `tool_use.input` / `tool_result.content` payloads the collapsed cards
   * never show are clipped to a preview and flagged, so opening a long chat ships
   * ~200 KB instead of ~10 MB. Pass `full=1` for verbatim rows.
   *
   *   limit    — newest N rows (client pages backwards from there)
   *   beforeId — rows strictly older than this id (the previous page)
   *   afterId  — rows strictly newer than this id (forward tail)
   */
  app.get<OneChat>("/api/chats/:id/messages", async (req) => {
    const { full, ...window } = parseQuery(req, WindowQuery);
    const rows = await store.readMessages(req.params.id, window);
    return full ? rows : leanRows(rows);
  });

  /**
   * Full (un-clipped) rows by id — hydrate-on-expand for the lean transcript. A
   * ToolCallCard built from a clipped row fetches its `tool_use` + `tool_result`
   * here the first time the user opens it.
   */
  app.get<OneChat>("/api/chats/:id/messages/full", async (req) =>
    store.readMessagesByIds(req.params.id, parseQuery(req, HydrateQuery).ids));

  // The newest session start that carried a sent context, lean-projected like
  // any page row. The chat menu's "View sent context" opens it: Claude writes a
  // "Session started" row EVERY turn, so in a long chat the one with the card is
  // hundreds of rows above the loaded window, and scrolling there is not a way
  // to answer "what is this chat carrying right now".
  app.get<{ Params: { id: string } }>("/api/chats/:id/sent-context", async (req) => {
    const lines = await store.readMessageLines(req.params.id).catch(readFault("transcript", { chatId: req.params.id }, [] as string[]));
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      // Substring gate first — parsing every row of a long transcript to find
      // one is the cost readMessageLines exists to avoid.
      if (!line.includes('"sentContext"') || !line.includes('"init"')) continue;
      try {
        const row = JSON.parse(line) as ChatMessage;
        if (row.kind === "system" && row.subtype === "init") return { row: leanRows([row])[0] };
      } catch {
        /* a torn line; keep looking */
      }
    }
    return { row: null };
  });

  app.get<{ Params: { id: string } }>(
    "/api/chats/:id/checkpoints",
    async (req) => store.getCheckpoints(req.params.id),
  );

  /**
   * Cancel a scheduled auto-resume (the chat stays paused until you send).
   * 404 when the chat is gone; 409 when there is nothing pending to cancel —
   * an already-fired or already-cancelled plan must not read as success.
   */
  app.post<OneChat>("/api/chats/:id/resume/cancel", async (req) => {
    await chatOr404(store, req.params.id);
    const saved = await app.services.resume.cancel(req.params.id);
    if (!saved) throw new HttpError(409, "no pending auto-resume");
    return saved;
  });

  /**
   * This chat's live guard exemptions, and the revoke behind the header chip.
   *
   * Live-session state, so it comes from the broker rather than the store — same
   * shape as `context-usage` above, and for the same reason: an exemption
   * deliberately has nowhere persistent to live (see `LiveSession.exemptions`).
   * A chat that isn't live answers `[]`, which is the truth — nothing is being
   * let through.
   *
   * There is deliberately no POST. Granting happens only through the agent's
   * `request_exemption` and the card it raises; an endpoint that minted one
   * would be a second consent path with none of the first one's record.
   */
  app.get<{ Params: { id: string } }>(
    "/api/chats/:id/exemptions",
    async (req) => broker.listExemptions(req.params.id),
  );

  app.delete<{ Params: { id: string; exemptionId: string } }>(
    "/api/chats/:id/exemptions/:exemptionId",
    async (req, reply) => {
      const revoked = broker.revokeExemption(req.params.id, req.params.exemptionId);
      // 404 rather than a cheerful no-op: "revoke" reporting success for a grant
      // that was never dropped is the one wrong answer this endpoint can give.
      if (!revoked) throw new HttpError(404, "no such exemption");
      return reply.code(204).send();
    },
  );

  /** Messages queued to wake this chat at a set time, and taking one back. */
  app.get<OneChat>("/api/chats/:id/wakes", async (req) => app.services.chatWakes.list(req.params.id));

  app.delete<{ Params: { id: string; wakeId: string } }>("/api/chats/:id/wakes/:wakeId", async (req, reply) => {
    // Not a no-op when it has gone: it may be the turn that just started.
    if (!(await app.services.chatWakes.cancel(req.params.wakeId, req.params.id))) throw new HttpError(404, "that wake is no longer queued");
    return reply.code(204).send();
  });

  // Live context-window breakdown (tokens by category + authoritative window),
  // for the composer meter's dropup. `usage` is null when the chat's subprocess
  // isn't live this process — the client falls back to the last result row's
  // stamped tokens/window in that case.
  app.get<{ Params: { id: string } }>(
    "/api/chats/:id/context-usage",
    async (req) => ({ usage: await broker.getContextUsage(req.params.id) }),
  );

  // Every chat's process total, in one answer. GET with no query, deliberately
  // shaped like `/api/metrics/chat-runtime`: the sidebar labels every row from
  // one poll, and a per-chat endpoint would mean one request per row.
  app.get("/api/chats/processes", async () => chatProcesses.counts());

  /**
   * Hand a chat's processes back to the OS.
   *
   * TAKES A LIST, because the row that shows the number is a BRANCH — a chat
   * plus the reviewer chats folded under it — and the button has to reap
   * everything the number counted. Which chats those are is the sidebar's tree,
   * so it says, rather than this route re-deriving a relationship
   * (`Chat.reviewOf` is a PR ref, not a parent id) that already exists there.
   *
   * `broker.stop()` rather than a raw tree-kill on the session root: it drains
   * pending permission prompts, closes the activity spans at a known end, and
   * keeps the chat record so the session simply starts again on the next
   * message. A tree-kill would leave the broker believing it still had a live
   * subprocess. Shells are separate roots and are killed as such.
   *
   * `keepQueued` is for clearing what an earlier turn left behind a chat that is
   * waiting to start: `stop()` empties its outbox, so the message it is queued to
   * run would never be delivered.
   */
  app.post("/api/chats/processes/kill", async (req) => {
    const { chatIds, keepQueued } = parseBody(req, KillBody);
    const ids = [...new Set(chatIds)];
    const stop = (id: string) => (keepQueued ? broker.stopKeepingQueued(id) : broker.stop(id));
    // See `ChatProcessService.release`. The dead pids leave the tracker's
    // snapshot before this returns, so the client's re-read shows the reap.
    const { freed, orphans, spared } = await chatProcesses.release(ids, stop, "everything");
    return { chatIds: ids, freed, orphans, spared };
  });
}
