/**
 * The tools one chat reaches ANOTHER with: send, ask, reply, look at its state,
 * and re-point its mode or persona. Delivery and its limits live in
 * services/chat-messenger.ts.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { type PermissionMode, describeChatPr, WAIT_CAP_SECONDS } from "@dispatch/shared";
import {
  PEER_MESSAGE_LIMIT,
  type PeerAskResult,
  type PeerChatState,
  type PeerDelivery,
  type PeerReplyResult,
  type PeerSendResult,
} from "../chat-messenger.js";
import type { TerminalMove } from "../broker/posture-setters.js";
import type { ChatTerminalLocation } from "../terminal/locations.js";
import { textResult } from "./tool-result.js";
import { tool, clampSeconds, extraSignal, steerInterrupt, steeredResult } from "./tool-kit.js";
import type { ManagerMcpContext } from "./manager-mcp.js";

/**
 * Chat→chat MESSAGING for this session (omitted → no `chat_send` / `chat_ask` /
 * `chat_reply` / `chat_state`).
 *
 * Unlike {@link ManagerMcpInspect}, which is deliberately read-only, this is a
 * WRITE PATH INTO ANOTHER CHAT: a message lands in somebody else's transcript
 * as a `user` turn and starts a turn there. Two properties make that safe
 * without a consent card, and both are enforced by the service beneath rather
 * than by the tools:
 *
 *   - ATTRIBUTION. The row carries the sending chat, so a human reading the
 *     target can always tell an agent said it. Without that a peer message is
 *     indistinguishable from one they typed themselves — a `user` turn is the
 *     only input channel a session has, so there is nowhere else to put it.
 *   - RATE LIMITS, per ordered pair and per target. Two chats that can message
 *     each other can ping-pong forever with nobody watching; subagents cannot
 *     do this, so it is a new failure mode and gets a real guard.
 *
 * A card per message was considered and rejected: a spawn is expensive and
 * irreversible where a message is neither, and prompting on every message would
 * make this unusable as the substrate for an agent project-manager layer.
 *
 * `from` is bound to the CALLING session on every method — there is no argument
 * for it, so a chat cannot send mail under another chat's name.
 */
export interface ManagerMcpMessaging {
  send(input: {
    to: string;
    message: string;
    delivery: PeerDelivery;
  }): Promise<PeerSendResult>;
  ask(input: {
    to: string;
    question: string;
    timeoutMs: number;
    /** Both the per-call and the session abort — see `ChatMessenger.ask`. */
    signals?: (AbortSignal | undefined)[];
    /** Fired once the ask is admitted and the wait has really begun. */
    onWaiting?: () => void;
  }): Promise<PeerAskResult>;
  /** Synchronous: answering is just resolving a promise the asker is holding. */
  reply(input: { askId: string; answer: string }): PeerReplyResult;
  /** Pure read — never wakes the chat it describes. */
  state(chatId: string): Promise<PeerChatState | null>;
  /**
   * Re-point a chat at a mode (`null` = clear its pin and inherit the project's).
   * Applies live: the broker pushes the new permission posture into a running
   * session. Works on the CALLING chat too — that is the "switch me to plan
   * mode" case — so `chatId` may be its own.
   */
  setMode(chatId: string, modeId: string | null): Promise<{ permissionMode: PermissionMode }>;
  /**
   * Re-point a chat at a persona (`null` = off). A persona is fixed at runtime
   * start, so the broker retires the target's idle runtime and resumes its
   * transcript; it REFUSES while the target is mid-turn — including when the
   * target is the caller, which is always mid-turn from inside a tool call.
   */
  setPersona(chatId: string, personaId: string | null): Promise<void>;
  /** Where a chat's new terminals go, and where they could. Absent with no terminal backends wired in. */
  terminalLocation?(chatId: string): Promise<ChatTerminalLocation>;
  /**
   * Point a chat's new terminals somewhere (`null` = clear its pin). Works on
   * the calling chat. Another chat is told who did it: a row in its transcript
   * now, and a note to its agent with its next message.
   */
  setTerminalLocation?(chatId: string, location: string | null): Promise<TerminalMove>;
}

/* ------------------------------------------------------------------ helpers */

/**
 * Floor for `chat_ask`. Below this the question cannot be answered even in
 * principle — the target has to wake, read and compose — so a shorter request is
 * a mistake rather than an instruction.
 */
const MIN_ASK_SECONDS = 5;

/**
 * A refused peer message.
 *
 * `isError: true` here, unlike the timeout path in `chat_ask`, and the two are
 * genuinely different questions. A timeout says the other chat did not answer —
 * the call worked. A refusal says this call will not happen, and every one of
 * them is something the CALLER can act on: fix the id, stop looping, wait for
 * the window. Reported as a plain result the model reads it as a delivered
 * message and moves on, which is the one outcome that must not happen.
 */
function peerRefusalResult(result: PeerSendResult): CallToolResult {
  return textResult(
    `${result.message ?? "The message was refused."}\n${JSON.stringify({
      ok: false,
      refusal: result.refusal,
      ...(result.retryAt ? { retryAt: result.retryAt } : {}),
    })}`,
    true,
  );
}

/**
 * Refuse a peer message that is over {@link PEER_MESSAGE_LIMIT}, or `null` to
 * let it through — shared by `chat_send`, `chat_ask` and `chat_reply` so the
 * three cannot drift into three different budgets.
 *
 * The refusal names the overage and HOW TO CUT IT, because "too long" on its own
 * gets obeyed by trimming adjectives. What made these messages long was never
 * the wording: it was restated context, ratification, and reasoning nobody
 * asked for. So the message says which of those to drop and where the detail
 * can go instead.
 *
 * An error, not a plain result, for the reason spelled out on
 * {@link peerRefusalResult}: read as a delivered message the model moves on and
 * the words never arrive. That reasoning holds even for `chat_reply`, where an
 * asker is BLOCKED on the answer — a refusal costs them the seconds it takes to
 * resend it shorter, where a silent drop costs them the whole timeout.
 */
function peerTooLongResult(
  toolName: string,
  field: string,
  text: string,
): CallToolResult | null {
  if (text.length <= PEER_MESSAGE_LIMIT) return null;
  const facts = { ok: false, refusal: "too-long", length: text.length, limit: PEER_MESSAGE_LIMIT };
  return textResult(
    `${toolName}: this ${field} is ${text.length} characters and the limit is ` +
      `${PEER_MESSAGE_LIMIT}. Nothing was sent.\n\n` +
      `Put the point in the first sentence and stop. Cut context the other chat can ` +
      `read for itself (the repo, the PR, project memory), cut acknowledgement of what ` +
      `it did, and cut reasoning it did not ask for. If detail genuinely has to travel, ` +
      `write it to a file or the pull request and send the path — that costs them one ` +
      `read they can skip instead of a page they cannot.\n` +
      JSON.stringify(facts),
    true,
  );
}

export function createMessagingTools(ctx: ManagerMcpContext) {
  const chatSend = tool(
    "chat_send",
    "Send a message to ANOTHER Dispatch chat — hand a task to a chat that is already " +
      "set up for it, give one new information, or tell one you are done with the thing " +
      "it was waiting on. It arrives in that chat as a message ATTRIBUTED TO YOU, and it " +
      "starts a turn there, so write it as a complete instruction: the other chat cannot " +
      "see this conversation. A chat that has finished is woken up to receive it. This " +
      "does NOT wait for a response — use chat_ask when you need an answer back. Find " +
      "ids with chat_find; check what a chat is doing first with chat_state. Keep it " +
      `SHORT: under ${PEER_MESSAGE_LIMIT} characters, enforced. It costs the other chat ` +
      "a whole turn, so send the thing it has to act on, not a briefing.",
    {
      chatId: z.string().describe("The chat to message, as reported by chat_find."),
      message: z
        .string()
        .describe(
          "What to say. Self-contained — the other chat has none of your context — but " +
            `SHORT, under ${PEER_MESSAGE_LIMIT} characters: the point in the first ` +
            "sentence, no restating what it can read for itself, no acknowledgement. " +
            "Detail that must travel goes in a file or the PR; send the path.",
        ),
      delivery: z
        .enum(["queue", "interrupt"])
        .optional()
        .describe(
          "queue (default) waits for the chat's current turn to finish. interrupt " +
            "injects into the running turn, which can derail what it is in the middle " +
            "of — and is NOT a guarantee it acts on it, since a chat inside a long " +
            "tool call routinely finishes what it was doing first. Prefer queue.",
        ),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.messaging) {
        return textResult("The chat_send tool is not available in this session.", true);
      }
      const to = typeof args.chatId === "string" ? args.chatId.trim() : "";
      const message = typeof args.message === "string" ? args.message.trim() : "";
      if (!to) return textResult("chat_send requires a non-empty chatId.", true);
      if (!message) {
        return textResult(
          "chat_send requires a non-empty message — an empty turn tells the other " +
            "chat nothing and still costs it a turn.",
          true,
        );
      }
      const tooLong = peerTooLongResult("chat_send", "message", message);
      if (tooLong) return tooLong;
      const result = await ctx.messaging.send({
        to,
        message,
        delivery: args.delivery === "interrupt" ? "interrupt" : "queue",
      });
      if (!result.ok) return peerRefusalResult(result);
      // Every branch has to be true of what actually happened. An `interrupt`
      // into a live turn used to fall through to "It was idle", which flatly
      // contradicts the `chat_state` the model may have run a second earlier;
      // and `woke` says only that there was no live session, which a chat that
      // has never run and a chat that finished both satisfy.
      const how = result.held
        ? "It is mid-turn, so the message is queued and will be delivered the moment " +
          "that turn ends"
        : result.interrupted
          ? "It was mid-turn and you chose interrupt, so the message was injected into " +
            "the turn it is running now"
          : result.woke
            ? "It had no live session, so one was started to receive it"
            : "It was idle, so it has the message now";
      return textResult(
        `Sent to chat ${to}. ${how}.\n` +
          JSON.stringify({
            ok: true,
            chatId: to,
            held: Boolean(result.held),
            interrupted: Boolean(result.interrupted),
            woke: Boolean(result.woke),
          }),
      );
    },
  );

  const chatAsk = tool(
    "chat_ask",
    "Ask ANOTHER Dispatch chat a question and WAIT for its answer. Use when you need " +
      "something only that chat knows — what it decided, whether it is done, what it " +
      "found — and cannot continue without it. The question arrives attributed to you " +
      "and the other chat answers with chat_reply; this call blocks until it does or " +
      "the timeout expires. A timeout is a normal answer, not an error: it means nobody " +
      "replied, so carry on without it rather than asking again. Ask ONE clear question " +
      `— the other chat cannot see your context — in under ${PEER_MESSAGE_LIMIT} ` +
      "characters, enforced.",
    {
      chatId: z.string().describe("The chat to ask, as reported by chat_find."),
      question: z
        .string()
        .describe(
          "The question — self-contained, answerable on its own, and under " +
            `${PEER_MESSAGE_LIMIT} characters. Ask the question; do not brief them ` +
            "first. Background that is genuinely needed goes in a file they can read.",
        ),
      timeoutSeconds: z
        .number()
        .optional()
        .describe(`Give up waiting after this long (default/cap ${WAIT_CAP_SECONDS}s).`),
    },
    async (args, extra): Promise<CallToolResult> => {
      if (!ctx.messaging) {
        return textResult("The chat_ask tool is not available in this session.", true);
      }
      const to = typeof args.chatId === "string" ? args.chatId.trim() : "";
      const question = typeof args.question === "string" ? args.question.trim() : "";
      if (!to) return textResult("chat_ask requires a non-empty chatId.", true);
      if (!question) return textResult("chat_ask requires a non-empty question.", true);
      const tooLong = peerTooLongResult("chat_ask", "question", question);
      if (tooLong) return tooLong;

      // Floored, not just capped. `clampSeconds` bottoms out at 0 and the schema
      // has no minimum, so `timeoutSeconds: 0` would deliver the question —
      // costing the target a whole turn — and then expire before any answer
      // could physically arrive. Nobody means that.
      const timeoutMs =
        Math.max(
          MIN_ASK_SECONDS,
          clampSeconds(args.timeoutSeconds ?? WAIT_CAP_SECONDS, WAIT_CAP_SECONDS),
        ) * 1000;

      // A steer ends the ask too. The answer isn't lost: `reply` on a withdrawn
      // askId tells the target to `chat_send` it instead, so it still arrives —
      // just not as this call's result.
      const steer = steerInterrupt(ctx);
      ctx.broker.noteWaitingOn(ctx.chatId, { chatId: to }, true);
      let result: Awaited<ReturnType<typeof ctx.messaging.ask>>;
      try {
        result = await ctx.messaging.ask({
        to,
        question,
        timeoutMs,
        // BOTH, the way `wait_for_chat` passes both to `waitForChatState`. With
        // `??` the session abort was dropped whenever the MCP call carried one
        // of its own, so stopping the chat left the ask running.
        signals: [extraSignal(extra), ctx.signal, steer.signal],
        // Advertise the wait the way `wait_for_chat` does, so a chat blocked on a
        // peer doesn't look like one that has hung — but only once the ask is
        // actually admitted. Published unconditionally up front, a refused call
        // (a self-send, an unknown id) flashed a wait that never happened.
        onWaiting: () => {
          // Same guard as `wait_for_chat`: an external context has no row to
          // advertise on.
          if (!ctx.chatId) return;
          ctx.bus.publish({
            type: "chat-status",
            chatId: ctx.chatId,
            status: "running",
            activity: { state: "tool", label: `asking chat ${to}`, toolName: "chat_ask" },
          });
        },
      });
      } finally {
        ctx.broker.noteWaitingOn(ctx.chatId, { chatId: to }, false);
      }
      steer.dispose();
      if (!result.ok) return peerRefusalResult(result);
      if (result.answered) {
        return textResult(
          `Chat ${to} answered:\n${result.answer}\n` +
            JSON.stringify({ answered: true, chatId: to }),
        );
      }
      if (result.reason === "cancelled" && steer.steered()) {
        return steeredResult(
          `Asking chat ${to}`,
          `chat ${to} has not answered${
            result.withdrawn
              ? " and the question was withdrawn before it reached them"
              : "; if they answer later it arrives as a chat_send"
          }. Ask again only if the new message still calls for it.`,
        );
      }
      // NOT an error. A timeout means the other chat did not answer, which is a
      // fact about the world rather than a failed call — flagging it as an error
      // pushes the model into re-asking, which is the one thing that cannot help.
      const why =
        result.reason === "cancelled"
          ? "the wait was interrupted"
          : `no answer within ${timeoutMs / 1000}s`;
      // "Nobody answered" and "it never arrived" call for different next moves,
      // so say which happened: a withdrawn question was still queued behind that
      // chat's current turn and has been pulled back rather than left to land on
      // a chat nobody is waiting for.
      const fate = result.withdrawn
        ? " It was still queued behind that chat's current turn, so it was withdrawn " +
          "and never reached them"
        : "";
      return textResult(
        `No answer from chat ${to} — ${why}.${fate}. Do NOT just ask again; check ` +
          "what it is doing with chat_state, or carry on without it.\n" +
          JSON.stringify({
            answered: false,
            reason: result.reason,
            withdrawn: Boolean(result.withdrawn),
            chatId: to,
          }),
      );
    },
  );

  const chatReply = tool(
    "chat_reply",
    "Answer a question another chat asked you with chat_ask. That chat is BLOCKED " +
      "waiting on this call, so answer as soon as you can. The askId is in the message " +
      "that asked you. Answering is the whole response — the asking chat sees your " +
      "`answer` text and nothing else, so make it stand on its own — in under " +
      `${PEER_MESSAGE_LIMIT} characters, enforced.`,
    {
      askId: z.string().describe("The askId carried by the question you were sent."),
      answer: z
        .string()
        .describe(
          `Your answer, complete in itself and under ${PEER_MESSAGE_LIMIT} characters. ` +
            "Answer what was asked; skip the working. If the answer is a table or a " +
            "diff, put it somewhere they can read and reply with the path.",
        ),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.messaging) {
        return textResult("The chat_reply tool is not available in this session.", true);
      }
      const askId = typeof args.askId === "string" ? args.askId.trim() : "";
      const answer = typeof args.answer === "string" ? args.answer.trim() : "";
      if (!askId) return textResult("chat_reply requires the askId you were sent.", true);
      if (!answer) return textResult("chat_reply requires a non-empty answer.", true);
      const tooLong = peerTooLongResult("chat_reply", "answer", answer);
      if (tooLong) return tooLong;

      const result = ctx.messaging.reply({ askId, answer });
      if (result.ok) {
        return textResult(
          `Answer delivered to chat ${result.askerChatId}, which was waiting on it.\n` +
            JSON.stringify({ ok: true, chatId: result.askerChatId }),
        );
      }
      // A dead askId is reported as a plain result rather than a tool error for
      // the same reason a declined spawn is: the obvious repair for an error is
      // to try again, and retrying is guaranteed to fail the same way. Naming the
      // tool that CAN still get the words there is the useful answer.
      return textResult(
        `${result.message}\n${JSON.stringify({ ok: false, reason: result.reason })}`,
      );
    },
  );

  const chatState = tool(
    "chat_state",
    "One cheap look at what ANOTHER chat is doing: its status, whether it is blocked " +
      "waiting on a HUMAN, when it was last active, the PRs it opened (each with open/merged/" +
      "closed, CI and review state), and how full its " +
      "context window is. This is the tool to poll when you are coordinating several " +
      "chats — it is a pure read and never wakes or disturbs the chat it describes. Use " +
      "it before chat_send to see whether a chat is mid-turn, and instead of chat_ask " +
      "when all you need is whether it is still working.",
    {
      chatId: z.string().describe("The chat to describe, as reported by chat_find."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.messaging) {
        return textResult("The chat_state tool is not available in this session.", true);
      }
      const chatId = typeof args.chatId === "string" ? args.chatId.trim() : "";
      if (!chatId) return textResult("chat_state requires a non-empty chatId.", true);
      const state = await ctx.messaging.state(chatId);
      if (!state) {
        return textResult(
          `No chat "${chatId}" exists. Find the right id with chat_find.`,
          true,
        );
      }
      const lines = [
        `${state.title ?? "(untitled)"} — ${state.chatId}`,
        `  status: ${state.status}${state.dormant ? " (dormant — no live session)" : ""}${state.archived ? " · ARCHIVED" : ""}`,
        `  blocked on a human: ${state.blockedOnHuman ? "YES" : "no"}`,
        // Zone-labelled, matching chat_find: this used to print UTC ISO while
        // chat_find printed unlabelled local time, and a reader of both was
        // off by the offset in one direction or the other.
        `  last user message: ${state.lastUserMessageAtLocal ?? "never"}`,
        `  last updated: ${state.updatedAtLocal}`,
      ];
      if (state.prs.length) {
        lines.push("  PRs:", ...state.prs.map((pr) => `    ${describeChatPr(pr)}`));
      }
      if (state.reviewOf) lines.push(`  reviewing: ${state.reviewOf}`);
      if (state.parent) {
        lines.push(`  parent: ${state.parent.id} "${state.parent.title}"${state.parent.relation === "reviewer" ? " (reviewing its PR)" : ""}`);
      }
      if (state.children?.length) {
        const total = state.children.length + (state.moreChildren ?? 0);
        lines.push(
          `  children (${total}):`,
          ...state.children.map(
            (c) => `    ${c.id} "${c.title}"${c.relation === "reviewer" ? " [reviewer]" : ""}${c.status ? ` · ${c.status}` : ""}`,
          ),
          ...(state.moreChildren ? [`    …and ${state.moreChildren} older — chat_tree lists them all`] : []),
        );
      }
      if (state.archivedChildren) lines.push(`  archived children: ${state.archivedChildren} (not listed; chat_tree shows them)`);
      if (state.contextPercent !== undefined) {
        lines.push(`  context: ${state.contextPercent}% full`);
      }
      if (state.heldMessages) {
        lines.push(`  peer messages queued for it: ${state.heldMessages}`);
      }
      return textResult(`${lines.join("\n")}\n${JSON.stringify(state)}`);
    },
  );

  const chatSetMode = tool(
    "chat_set_mode",
    "Switch a chat to a MODE — a named permission posture from mode_list (plan, auto, " +
      "a project's own 'careful-review', …). Applies live, mid-turn or idle, and works " +
      "on THIS chat too: omit chatId to switch yourself, e.g. into plan mode before an " +
      "exploratory read or into acceptEdits once the human has approved a plan. Pass " +
      "modeId:null to clear the chat's pin so it inherits the project's default again. " +
      "Changing another chat's posture changes what it is allowed to do next — say so " +
      "in its transcript with chat_send if it isn't expecting it.",
    {
      modeId: z
        .string()
        .nullable()
        .describe("A mode id from mode_list, or null to unpin and inherit."),
      chatId: z
        .string()
        .optional()
        .describe("The chat to switch, as reported by chat_find. Omit for this chat."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.messaging) {
        return textResult("The chat_set_mode tool is not available in this session.", true);
      }
      const chatId =
        typeof args.chatId === "string" && args.chatId.trim() ? args.chatId.trim() : ctx.chatId;
      const modeId =
        args.modeId === null ? null : typeof args.modeId === "string" ? args.modeId.trim() : "";
      if (modeId === "") {
        return textResult("chat_set_mode requires a modeId (or null to unpin).", true);
      }
      // Refused up front rather than pinned: the broker would happily pin an
      // unknown id and resolve it to `default`, which reads as "worked" while
      // silently dropping the posture that was asked for. Only for THIS chat,
      // though — `ctx.modes` sees the caller's project, and a peer in another
      // project may legitimately name a mode that exists only in its own
      // `.dispatch/modes/`. The broker resolves those against every loaded
      // project, so a peer switch is handed straight through.
      if (
        modeId !== null &&
        chatId === ctx.chatId &&
        ctx.modes &&
        !(await ctx.modes.read(modeId))
      ) {
        return textResult(
          `No mode "${modeId}" exists in any scope. Call mode_list to see what does, or ` +
            "mode_write to create it.",
          true,
        );
      }
      try {
        const { permissionMode } = await ctx.messaging.setMode(chatId, modeId);
        const who = chatId === ctx.chatId ? "this chat" : `chat ${chatId}`;
        return textResult(
          modeId === null
            ? `Unpinned ${who}'s mode; it now inherits the project default (${permissionMode}).`
            : `Switched ${who} to mode "${modeId}" (${permissionMode}).`,
        );
      } catch (err) {
        return textResult(
          `Could not set that mode: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  const chatSetPersona = tool(
    "chat_set_persona",
    "Give ANOTHER chat a PERSONA — an authored role from config_list kind:persona — or " +
      "take one away with personaId:null. A persona is fixed when a chat's runtime starts, " +
      "so the target must be IDLE: Dispatch retires its runtime and resumes the transcript " +
      "under the new role. That is also why this cannot change the calling chat — a tool " +
      "call is always mid-turn. To work under a persona yourself, ask the human to pick it " +
      "from the chat header, or spawn_chat with personaId.",
    {
      personaId: z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
        .nullable()
        .describe("A persona name from config_list kind:persona, or null for off."),
      chatId: z.string().describe("The chat to change, as reported by chat_find."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.messaging) {
        return textResult("The chat_set_persona tool is not available in this session.", true);
      }
      const chatId = typeof args.chatId === "string" ? args.chatId.trim() : "";
      if (!chatId) return textResult("chat_set_persona requires a chatId.", true);
      if (chatId === ctx.chatId) {
        return textResult(
          "A chat cannot change its own persona from inside a turn — the runtime has to " +
            "restart to pick it up. Ask the human to select it from the chat header, or " +
            "spawn_chat with personaId to start a chat under it.",
          true,
        );
      }
      try {
        await ctx.messaging.setPersona(chatId, args.personaId);
        return textResult(
          args.personaId === null
            ? `Cleared chat ${chatId}'s persona; its next turn runs without one.`
            : `Chat ${chatId} now runs as the "${args.personaId}" persona from its next turn.`,
        );
      } catch (err) {
        return textResult(
          `Could not set that persona: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  const chatSetTerminalLocation = tool(
    "chat_set_terminal_location",
    "Choose which machine a chat's managed terminals run on: this computer (`local`) or a " +
      "machine a plugin added, such as a paired remote host. Works on THIS chat (omit chatId) " +
      "or another. Call it without `location` to see where the chat's terminals run and what " +
      "it can be set to. Pass location:null to clear the chat's own choice and inherit the " +
      "project's. It applies to terminals opened from now on; open ones stay where they are, " +
      "so use a new terminal name. Browser tools that follow the terminal move too, once the " +
      "chat's current turn has ended. Another chat is notified: a notice in its transcript, " +
      "and a note to its agent with the next message it gets.",
    {
      location: z
        .string()
        .nullable()
        .optional()
        .describe("A location id, or null to inherit the project's. Omit to only look."),
      chatId: z
        .string()
        .optional()
        .describe("The chat to change, as reported by chat_find. Omit for this chat."),
    },
    async (args): Promise<CallToolResult> => {
      const { terminalLocation, setTerminalLocation } = ctx.messaging ?? {};
      if (!terminalLocation || !setTerminalLocation) {
        return textResult("The chat_set_terminal_location tool is not available in this session.", true);
      }
      const chatId = args.chatId?.trim() || ctx.chatId;
      const self = chatId === ctx.chatId;
      const whose = self ? "This chat's" : `Chat ${chatId}'s`;
      try {
        const now = await terminalLocation(chatId);
        const list = now.options
          .map((o) => `  • ${o.id} — ${o.label}${o.unavailable ? ` [unavailable: ${o.unavailable}]` : ""}`)
          .join("\n");
        if (args.location === undefined) {
          return textResult(
            `${whose} new terminals run on \`${now.current}\`${now.pinned ? "" : " (inherited)"}.\nLocations:\n${list}`,
          );
        }
        const location = args.location === null ? null : args.location.trim();
        // The inherited one is checked too: clearing a pin is also a move.
        const target = location ?? now.inherited;
        const hit = now.options.find((o) => o.id === target);
        if (!hit || hit.unavailable) {
          const why = hit ? `is not available right now: ${hit.unavailable}` : "is not a location this chat may use";
          return textResult(`\`${target}\` ${why}. Nothing was changed.\nLocations:\n${list}`, true);
        }
        const move = await setTerminalLocation(chatId, location);
        const pin = location === null ? " It now inherits the project's choice." : "";
        if (!move.changed) {
          return textResult(`${whose} new terminals already run on ${move.label} (\`${move.id}\`).${pin}`);
        }
        const browser =
          move.restart === "after-turn"
            ? ` Browser tools that follow the terminal move after ${self ? "this turn ends: for now they are still where they were" : "its current turn ends"}.`
            : " Browser tools that follow the terminal move with it.";
        const told = self ? "" : " It has a notice in its transcript, and its agent is told with its next message.";
        return textResult(
          `${whose} new terminals now run on ${move.label} (\`${move.id}\`).${pin} ` +
            `Open terminals stay where they are.${browser}${told}`,
        );
      } catch (err) {
        return textResult(
          `Could not set the terminal location: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  return { chatSend, chatAsk, chatReply, chatState, chatSetMode, chatSetPersona, chatSetTerminalLocation };
}
