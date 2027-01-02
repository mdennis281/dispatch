/**
 * What Dispatch's own tools ask the human on a card: a question, a review, a
 * browser takeover, a yes or no, and consent to start a chat. Each one words its
 * card, waits, and turns the answer into what the tool reports back.
 */
import {
  composeMessageText,
  describeCron,
  DEFAULT_SPAWN_MAX_DEPTH,
  ISSUE_HANDLE_KIND,
  parseBrowserTakeoverAnswer,
  parseHumanReviewAnswer,
  resolveLayered,
  type BrowserTakeoverPayload,
  type HumanReviewPayload,
  type ImageRef,
  type MessagePart,
} from "@dispatch/shared";
import type { EventBus } from "../../bus.js";
import type { Store } from "../../store/index.js";
import type { SpawnNestingVerdict } from "../chat-nesting.js";
import {
  browserTakeoverOutcomeText,
  browserTakeoverQuestion,
  humanReviewQuestion,
  humanReviewVerdictText,
  type ManagerAskQuestion,
  type ManagerAskResult,
  type ManagerBrowserTakeoverResult,
  type ManagerHumanReviewRequest,
  type ManagerHumanReviewResult,
  type SpawnChatConsent,
  type SpawnChatRequest,
  type SpawnChatTarget,
} from "../mcp/manager-mcp.js";
import type { ScheduleConsentRequest } from "../mcp/schedule-tools.js";
import { questionTimeoutMessage, truncate, type ManagerCardCall, type ManagerCardTool } from "./cards.js";
import type { LiveSession, SendOptions } from "./live-session.js";
import type { OpenCards } from "./open-cards.js";
import type { BrokerProjectConfig, SessionBrokerOptions } from "./options.js";
import type { SlotRules } from "./slot-rules.js";
import type { TranscriptMedia } from "./transcript-media.js";

export interface CardRequestsDeps {
  bus: Pick<EventBus, "publish">;
  store: Pick<Store, "settingsOrNull" | "chatOrNull">;
  /** The live sessions, looked up by id. */
  sessions: { get(chatId: string): LiveSession | undefined };
  media: Pick<TranscriptMedia, "resolveReviewArtifacts" | "ingestReviewScreenshot">;
  slots: Pick<SlotRules, "isTurnLive">;
  /** Raise a card on a session and wait for its answer. */
  handlePermission: OpenCards["handlePermission"];
  /** Send the chat a message, for an answer its tool call can no longer receive. */
  sendMessage: (chatId: string, text: string, opts: SendOptions) => Promise<void>;
  /** The broker's own field, read at each call: a test can swap either one on a running broker. */
  projectConfig: () => Pick<BrokerProjectConfig, "getSpawnAutoApprove" | "getSpawnMaxDepth"> | undefined;
  chatNestingDepth: () => SessionBrokerOptions["chatNestingDepth"];
}

export class CardRequests {
  private readonly bus: CardRequestsDeps["bus"];
  private readonly store: CardRequestsDeps["store"];
  private readonly sessions: CardRequestsDeps["sessions"];
  private readonly media: CardRequestsDeps["media"];
  private readonly slots: CardRequestsDeps["slots"];
  private readonly handlePermission: CardRequestsDeps["handlePermission"];
  private readonly sendMessage: CardRequestsDeps["sendMessage"];
  private readonly projectConfigNow: CardRequestsDeps["projectConfig"];
  private readonly chatNestingDepthNow: CardRequestsDeps["chatNestingDepth"];

  constructor(deps: CardRequestsDeps) {
    this.bus = deps.bus;
    this.store = deps.store;
    this.sessions = deps.sessions;
    this.media = deps.media;
    this.slots = deps.slots;
    this.handlePermission = deps.handlePermission;
    this.sendMessage = deps.sendMessage;
    this.projectConfigNow = deps.projectConfig;
    this.chatNestingDepthNow = deps.chatNestingDepth;
  }

  private get projectConfig(): ReturnType<CardRequestsDeps["projectConfig"]> {
    return this.projectConfigNow();
  }
  private get chatNestingDepth(): SessionBrokerOptions["chatNestingDepth"] {
    return this.chatNestingDepthNow();
  }

  /* --------------------------------------------------------- questions */

  /**
   * Put a manager-MCP question through the same pending-card path as the native
   * harness question tools. Keeping this on the broker means Claude's in-process
   * server and Codex's HTTP bridge get byte-identical question/attention state.
   */
  async askUser(
    chatId: string,
    questions: ManagerAskQuestion[],
    timeoutSeconds?: number,
    signal?: AbortSignal,
  ): Promise<ManagerAskResult> {
    const result = await this.askQuestions(chatId, questions, timeoutSeconds, signal, "ask_user");
    if (result.status === "answered" && result.late) {
      const lines = Object.entries(result.answers).map(([q, a]) => `- **${q}** — ${a}`);
      await this.deliverLateAnswer(
        chatId,
        "Late answer",
        "The human answered your `ask_user` question after that call had already failed on " +
          `your side, so the answer never reached you:\n\n${lines.join("\n")}\n\nAct on it now.`,
      );
    }
    return result.status === "answered" ? { status: "answered", answers: result.answers } : result;
  }

  /**
   * The question card behind `ask_user` — and behind consent cards like
   * `request_exemption`, which call it without a `cardTool` because an answer
   * that arrives after their call has gone can't grant anything any more.
   */
  async askQuestions(
    chatId: string,
    questions: ManagerAskQuestion[],
    timeoutSeconds?: number,
    signal?: AbortSignal,
    cardTool?: ManagerCardTool,
  ): Promise<
    | Exclude<ManagerAskResult, { status: "answered" }>
    | { status: "answered"; answers: Record<string, string>; late: boolean }
  > {
    const session = this.sessions.get(chatId);
    if (!session) {
      return { status: "unavailable", message: "No live session is available to ask through." };
    }
    const call: ManagerCardCall | undefined = cardTool ? { tool: cardTool, abandoned: false } : undefined;
    const result = await this.handlePermission(
      session,
      "AskUserQuestion",
      { questions, ...(timeoutSeconds ? { timeoutSeconds } : {}) },
      {
        displayName: "Question",
        timeoutMs: timeoutSeconds ? timeoutSeconds * 1_000 : undefined,
        signal,
        call,
      },
    );
    if (result.behavior !== "allow") {
      if (
        timeoutSeconds &&
        result.message === questionTimeoutMessage(timeoutSeconds * 1_000)
      ) {
        return { status: "timed_out", message: result.message };
      }
      return { status: "declined", message: result.message };
    }
    const raw = result.updatedInput?.answers;
    const answers = raw && typeof raw === "object" && !Array.isArray(raw)
      ? Object.fromEntries(
          Object.entries(raw).filter((entry): entry is [string, string] =>
            typeof entry[1] === "string"
          ),
        )
      : {};
    return { status: "answered", answers, late: call?.abandoned ?? false };
  }

  /**
   * Hand an answer to the chat whose tool call can no longer receive it.
   *
   * A `brief`, not a human-typed turn: the words are Dispatch's, reporting what
   * the human chose. It keeps the chat's other open cards open, because sending
   * it is not the human dismissing them.
   */
  private async deliverLateAnswer(chatId: string, label: string, text: string): Promise<void> {
    const session = this.sessions.get(chatId);
    if (!session) return;
    const parts: MessagePart[] = [{ kind: "brief", label, text, humanAction: true }];
    try {
      await this.sendMessage(chatId, composeMessageText(parts), {
        parts,
        priority: this.slots.isTurnLive(session) ? "next" : undefined,
        keepPendingQuestions: true,
      });
    } catch (err) {
      this.bus.publish({
        type: "error",
        chatId,
        message: "could not deliver a late answer to the chat",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /* ----------------------------------------------- review and takeover */

  /**
   * Put a change in front of the human for a verdict — the broker half of
   * `mcp__dispatch-confirm__request_human_review`.
   *
   * A QUESTION card underneath (see `humanReviewQuestion` for why), carrying the
   * `review` payload the client's review card draws from. Screenshots are copied
   * into the chat's assets BEFORE the card goes up, and any one that can't be is
   * refused outright: a review card missing the shot the agent meant to show is
   * a card the human approves without having seen the thing.
   */
  async requestHumanReview(
    chatId: string,
    request: ManagerHumanReviewRequest,
    signal?: AbortSignal,
  ): Promise<ManagerHumanReviewResult> {
    const session = this.sessions.get(chatId);
    if (!session) {
      return { status: "unavailable", message: "No live session is available to ask through." };
    }
    // Artifacts FIRST: resolving them is a pure lookup, while each screenshot is
    // copied into the chat's assets under a fresh id. A typo'd artifact id
    // checked afterwards left every already-copied screenshot orphaned, again
    // on each retry.
    const artifacts = await this.media.resolveReviewArtifacts(chatId, request.artifacts ?? []);
    if (typeof artifacts === "string") return { status: "invalid", message: artifacts };
    const screenshots: ImageRef[] = [];
    for (const ref of request.screenshots) {
      const shot = await this.media.ingestReviewScreenshot(session, ref);
      if (typeof shot === "string") return { status: "invalid", message: shot };
      screenshots.push(shot);
    }
    const review: HumanReviewPayload = {
      title: request.title,
      summary: request.summary,
      screenshots,
      artifacts,
      ...(request.previewUrl ? { previewUrl: request.previewUrl } : {}),
      ...(request.prUrl ? { prUrl: request.prUrl } : {}),
    };
    const question = humanReviewQuestion(review);
    const call: ManagerCardCall = { tool: "request_human_review", abandoned: false };
    const result = await this.handlePermission(
      session,
      "AskUserQuestion",
      { questions: [question], review },
      { displayName: "Review", signal, call },
    );
    if (result.behavior !== "allow") return { status: "dismissed", message: result.message };
    // The card has exactly ONE question, so take its one answer rather than
    // looking it up by text: the answers map is keyed by a TRIMMED question, and
    // a title with a leading space made the lookup miss — reporting a press of
    // Approve to the agent as a dismissal.
    const raw = result.updatedInput?.answers as Record<string, unknown> | undefined;
    const answer = Object.values(raw ?? {}).find((v): v is string => typeof v === "string");
    const verdict = parseHumanReviewAnswer(answer);
    if (!verdict) {
      return { status: "dismissed", message: "The card was answered without a verdict." };
    }
    if (call.abandoned) {
      await this.deliverLateAnswer(
        chatId,
        "Late review verdict",
        `The human reviewed "${review.title}" after your \`request_human_review\` call had ` +
          "already failed on your side, so the verdict never reached you. Whatever you " +
          "concluded from that failure, this is their real answer:\n\n" +
          humanReviewVerdictText(verdict.verdict, verdict.comment),
      );
    }
    return { status: "reviewed", ...verdict };
  }

  /**
   * Ask the human to drive the agent's browser for a moment — the broker half
   * of `mcp__dispatch-confirm__request_browser_takeover`.
   *
   * A QUESTION card underneath, with a `takeover` payload beside it, for the
   * reasons in `browser-takeover.ts`. Whether there is a browser to hand over
   * at all is the TOOL's check (it has the session's server list); by the time
   * this runs the payload names a live, local server.
   *
   * Nothing here touches the preview: control stays a per-viewer toggle the
   * human flips, request or no request. The client reads the pending card to
   * make that toggle prominent and drops the prominence when the card
   * resolves — including on the teardown paths, which publish
   * `permission-resolved` for every card they drain.
   */
  async requestBrowserTakeover(
    chatId: string,
    takeover: BrowserTakeoverPayload,
    signal?: AbortSignal,
  ): Promise<ManagerBrowserTakeoverResult> {
    const session = this.sessions.get(chatId);
    if (!session) {
      return { status: "unavailable", message: "No live session is available to ask through." };
    }
    const question = browserTakeoverQuestion(takeover);
    const call: ManagerCardCall = { tool: "request_browser_takeover", abandoned: false };
    const result = await this.handlePermission(
      session,
      "AskUserQuestion",
      { questions: [question], takeover },
      { displayName: "Browser takeover", signal, call },
    );
    if (result.behavior !== "allow") return { status: "dismissed", message: result.message };
    // One question, so its one answer — not a lookup by (trimmed) question text.
    const raw = result.updatedInput?.answers as Record<string, unknown> | undefined;
    const answer = Object.values(raw ?? {}).find((v): v is string => typeof v === "string");
    const outcome = parseBrowserTakeoverAnswer(answer);
    if (!outcome) {
      return { status: "dismissed", message: "The card was answered without picking an outcome." };
    }
    if (call.abandoned) {
      // The human may well have spent minutes in the browser; an agent that
      // timed out meanwhile must still hear that the browser is handed back.
      await this.deliverLateAnswer(
        chatId,
        "Browser handed back",
        "The human answered your `request_browser_takeover` card after that call had already " +
          "failed on your side, so their answer never reached you:\n\n" +
          browserTakeoverOutcomeText(outcome.outcome, outcome.note),
      );
    }
    return { status: "resolved", ...outcome };
  }

  /* ----------------------------------------------------- yes-or-no cards */

  /**
   * Put a NON-tool decision in front of the human on a live session's behalf and
   * block until they answer — the same card, Attention Queue entry, transcript
   * row and resolve endpoint an ordinary `canUseTool` prompt uses.
   *
   * It rides the permission channel rather than inventing a parallel approval
   * surface because everything that makes a permission prompt hard to miss
   * (triage priority, notifier webhooks, the deny-all-pending teardown that stops
   * a stopped session from stranding a question) is wired to THAT channel. A
   * second one would have to re-earn all of it, and would be the surface that
   * quietly rots. `deny` on an unknown chat, so a caller can never read "no live
   * session" as consent.
   */
  async requestApproval(
    chatId: string,
    opts: { toolName: string; title: string; description?: string; input?: Record<string, unknown> },
  ): Promise<{ approved: boolean; message?: string }> {
    const session = this.sessions.get(chatId);
    if (!session) return { approved: false, message: "no live session to ask through" };
    const result = await this.handlePermission(
      session,
      opts.toolName,
      opts.input ?? {},
      { title: opts.title, description: opts.description, displayName: opts.toolName },
    );
    return result.behavior === "allow"
      ? { approved: true }
      : { approved: false, message: result.message };
  }

  /**
   * Decide whether a `spawn_chat` request needs the human, and get their answer
   * if it does.
   *
   * The policy is theirs alone: the TARGET project's manifest first (a repo can
   * insist on the prompt even where auto-approve is on globally, and vice versa),
   * then the app setting, which defaults to asking. Nothing the agent passes in
   * reaches this decision — that's the whole design, so that a chat spawning
   * chats stays something the human said yes to rather than something they read
   * about afterwards.
   */
  async consentToSpawn(
    chatId: string,
    request: SpawnChatRequest,
    target: SpawnChatTarget,
  ): Promise<SpawnChatConsent> {
    if (await this.spawnsAutoApproved(target.id)) return { approved: true, auto: true };
    // A chat the issue watcher started has nobody watching it: a consent card
    // there waits for a human who is not coming and then times out, so the
    // delegation the briefing recommends could never happen. Enrolling the
    // project in unattended issue handling IS the consent — for children in
    // that same project only, so the grant is exactly as wide as the switch.
    const spawner = await this.store.chatOrNull(chatId);
    if (spawner?.purpose?.kind === ISSUE_HANDLE_KIND && spawner.projectId === target.id) {
      return { approved: true, auto: true };
    }

    const { approved, message } = await this.requestApproval(chatId, {
      toolName: "spawn_chat",
      title: `Start a new chat in ${target.name}?`,
      description: [
        request.reason ? `Why: ${request.reason}` : null,
        request.title ? `Title: ${request.title}` : null,
        `Brief: ${truncate(request.prompt, 600)}`,
      ]
        .filter(Boolean)
        .join("\n"),
      // The card renders the input, so hand it the request AS ASKED — including
      // the prompt the new chat would receive verbatim, which is the one thing
      // worth reading before saying yes.
      input: { ...request },
    });
    return { approved, auto: false, message };
  }

  /** The human's standing yes to agents starting chats in a project: its own setting, else the app's. */
  private async spawnsAutoApproved(projectId: string): Promise<boolean> {
    const projectPolicy = this.projectConfig?.getSpawnAutoApprove?.(projectId) ?? undefined;
    const appPolicy = (await this.store.settingsOrNull())?.spawnChat?.autoApprove;
    return resolveLayered({ project: projectPolicy, app: appPolicy }, false).effective;
  }

  /**
   * The same decision for a `schedule_write`, which starts chats for as long as
   * the schedule exists. `maxDepth: 0` refuses it outright: that project wants no
   * chat an agent started, and a cron in between doesn't change who started it.
   */
  async consentToSchedule(
    chatId: string,
    { schedule, isNew, reason }: ScheduleConsentRequest,
    target: SpawnChatTarget,
  ): Promise<SpawnChatConsent> {
    if ((this.projectConfig?.getSpawnMaxDepth?.(target.id) ?? DEFAULT_SPAWN_MAX_DEPTH) <= 0) {
      return { approved: false, auto: true, message: `${target.name} does not allow agents to start chats (spawnChat.maxDepth is 0).` };
    }
    if (await this.spawnsAutoApproved(target.id)) return { approved: true, auto: true };
    const { approved, message } = await this.requestApproval(chatId, {
      toolName: "schedule_write",
      title: `${isNew ? "Schedule a chat" : `Change the schedule "${schedule.name}"`} in ${target.name}?`,
      description: [
        reason ? `Why: ${reason}` : null,
        `Runs: ${describeCron(schedule.cron)}${schedule.timezone ? ` (${schedule.timezone})` : ""}${schedule.enabled === false ? ", paused" : ""}`,
        schedule.reuseChat ? "Every run continues the same chat." : "Every run starts a new chat.",
        schedule.modeId ? `Mode: ${schedule.modeId}` : null,
        `Prompt: ${truncate(schedule.prompt, 600)}`,
      ]
        .filter(Boolean)
        .join("\n"),
      input: { ...schedule },
    });
    return { approved, auto: false, message };
  }

  /**
   * Whether a `spawn_chat` may file another row UNDER the calling chat, per the
   * target project's nesting cap.
   *
   * Checked before {@link consentToSpawn}, so a spawn the project forbids never
   * costs the human a card to say no to.
   *
   * Two spawns are exempt because neither one deepens anything, and refusing
   * them would be the cap enforcing a rule it doesn't have:
   *
   * - `detached: true` writes no `parentChatId` at all, so the new chat is a
   *   top-level row wherever it lands.
   * - A spawn into ANOTHER project lands in a chat list its parent isn't in, so
   *   there is no row there to fold under — the same reason `SpawnChatRequest`
   *   documents a cross-project spawn as detaching on its own.
   *
   * `maxDepth: 0` is checked AHEAD of both, and is the one case where this stops
   * being about depth. A project that authors it is not asking for flatter
   * trees, it is asking for no agent-started chats at all — and leaving the two
   * exemptions in front of it would have made `detached: true` an unlimited way
   * round the setting, which the refusal message was even about to suggest.
   */
  async checkSpawnNesting(
    chatId: string,
    request: SpawnChatRequest,
    target: SpawnChatTarget,
  ): Promise<SpawnNestingVerdict> {
    const maxDepth =
      this.projectConfig?.getSpawnMaxDepth?.(target.id) ?? DEFAULT_SPAWN_MAX_DEPTH;
    if (maxDepth <= 0) return { allowed: false, depth: 0, maxDepth: 0 };
    const chat = await this.store.chatOrNull(chatId);
    if (request.detached || !chat || chat.projectId !== target.id) {
      return { allowed: true, depth: 0, maxDepth };
    }
    const depth = this.chatNestingDepth ? await this.chatNestingDepth(chatId).catch(() => 0) : 0;
    return { allowed: depth < maxDepth, depth, maxDepth };
  }
}
