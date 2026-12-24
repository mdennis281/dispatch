/**
 * `spawn_chat` — start another chat, once the human says yes. The consent rides
 * the broker's ordinary permission channel; see the note on
 * `ManagerMcpChats` for why the tool has no argument that skips it.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import {
  type Effort,
  type HarnessKind,
  HarnessKindSchema,
  isKnownProvider,
  providerIds,
} from "@dispatch/shared";
import { logger } from "../../log.js";
import type { SpawnNestingVerdict } from "../chat-nesting.js";
import { textResult } from "./tool-result.js";
import { tool } from "./tool-kit.js";
import type { ManagerMcpContext } from "./manager-mcp.js";

/** What an agent asks for when it calls `spawn_chat`. */
export interface SpawnChatRequest {
  /** The first message the new chat receives (its whole brief). */
  prompt: string;
  title?: string;
  /** Target project; omitted → the caller's own. */
  projectId?: string;
  modeId?: string;
  /** Runtime provider for the new chat; omitted inherits the parent chat's provider. */
  provider?: HarnessKind;
  /**
   * Login account id. Omitted inherits the parent's account when the child stays
   * on the parent's provider, else that provider's default account.
   */
  subscription?: string;
  agentId?: string;
  /** Optional role, off when omitted, for either child or detached chats. */
  personaId?: string;
  effort?: Effort;
  model?: string;
  /** Why the agent wants it — shown on the consent card, not sent to the chat. */
  reason?: string;
  /**
   * Leave the new chat at the sidebar's top level instead of filing it under
   * the caller.
   *
   * Opt-OUT rather than opt-in: a chat spawned BY a chat is a child of it, and
   * defaulting to detached is what put five spawned chats in the sidebar as five
   * unrelated rows. This is for the genuinely independent second workstream the
   * tool description talks about — the one whose life has nothing to do with the
   * caller's once it starts.
   *
   * A cross-project spawn detaches on its own regardless: the parent isn't in
   * the target project's list, so there is no row there to fold under.
   */
  detached?: boolean;
  /**
   * Message the CALLER every time the new chat finishes a run, so it learns
   * delegated work is done without blocking on `wait_for_chat` — including
   * work it handed over later with `chat_send`.
   *
   * Opt-OUT, like `detached`, and for a sharper reason: a chat that spawns work
   * and is never told it finished is the common failure, not the rare one. The
   * parent's turn ends, the child runs for twenty minutes, and the result is
   * read by nobody. Defaulting this on means delegation has a return path
   * whether or not the caller remembered to ask for one.
   *
   * Honoured by the SPAWNER (see `broker.spawnChat`), not here: the notice is a
   * peer message from the child, and only the container has the messenger.
   */
  notifyWhenComplete?: boolean;
}

/** The project a spawn targets, resolved to a real record. */
export interface SpawnChatTarget {
  id: string;
  name: string;
}

/**
 * The targets whose name is exactly `needle`, ignoring case. Exact rather than
 * the substring match `project_info` allows: that one only reads, but this one
 * starts a chat, and "anoxia" must not land in "anoxia-films".
 */
export function matchSpawnTargetByName(needle: string, targets: readonly SpawnChatTarget[]): SpawnChatTarget[] {
  const lower = needle.trim().toLowerCase();
  return targets.filter((t) => t.name.toLowerCase() === lower);
}

/** One `- name (id)` line per target, for a refusal to hand back. */
export function describeSpawnTargets(targets: readonly SpawnChatTarget[]): string {
  return targets.map((t) => `- ${t.name} (id: ${t.id})`).join("\n");
}

/** The human's answer to a spawn request. */
export interface SpawnChatConsent {
  approved: boolean;
  /** True when a setting auto-approved it — nobody was actually asked. */
  auto: boolean;
  /** The decline reason (or allow note) the human typed, if any. */
  message?: string;
}

/** A chat `spawn_chat` actually created. */
export interface SpawnedChat {
  chatId: string;
  title: string;
  projectId: string;
  projectName: string;
  provider: HarnessKind;
  model?: string;
}

/**
 * Chat-spawning surface for this session (omitted → no `spawn_chat` tool).
 *
 * Split into three calls rather than one because the CONSENT is the point: the
 * tool must be able to ask, be refused, and say so without a chat ever existing.
 * `consent` rides the broker's ordinary permission channel — the same card, the
 * same Attention Queue entry, the same resolve endpoint as any tool prompt — so
 * a spawn request can't be a surface nobody is watching. It auto-approves ONLY
 * where the human's own setting says so ({@link ManagerMcpChats.consent}); the
 * tool takes no bypass argument, so an agent cannot talk its way past the gate.
 */
export interface ManagerMcpChats {
  /**
   * The project a spawn would land in — the caller's own when `projectId` is
   * omitted. Null when the id names no project (the tool reports that rather
   * than silently spawning somewhere else).
   */
  resolveProject(projectId?: string): Promise<SpawnChatTarget | null>;
  /**
   * Every project this caller may spawn into. Lets `projectId` take a project's
   * NAME as well as its id, and lets a miss list the real targets.
   *
   * An integration (the Grok connector) knows projects only by the names it
   * hears — "dispatch", "anoxia" — and its token may hold the `chat` mount
   * without the `project` one, so `project_list` isn't there to translate. A
   * bare "No project" left it with no way forward.
   *
   * Optional so older fakes stay valid — absent means ids only, as before.
   */
  listProjects?(): Promise<SpawnChatTarget[]>;
  /**
   * Whether the project's nesting cap lets this chat file another row under
   * itself (see `chat-nesting.ts`). Asked BEFORE `consent`, so a spawn the
   * project forbids never costs the human a card to answer.
   *
   * Optional so older fakes stay valid — absent means uncapped, which is the
   * right failure for a policy that is deliberately soft.
   */
  nesting?(input: {
    request: SpawnChatRequest;
    project: SpawnChatTarget;
  }): Promise<SpawnNestingVerdict>;
  /** Ask the human (or consult the auto-approve setting). Never throws on deny. */
  consent(input: {
    request: SpawnChatRequest;
    project: SpawnChatTarget;
  }): Promise<SpawnChatConsent>;
  /** Create the chat, start its session, and deliver the prompt. */
  spawn(input: {
    request: SpawnChatRequest;
    project: SpawnChatTarget;
  }): Promise<SpawnedChat>;
  /**
   * False when there is no caller chat to send a completion notice to — an
   * integration. The tool then never promises one, whatever was asked.
   */
  canNotify?: boolean;
}

export function createSpawnChatTools(ctx: ManagerMcpContext) {
  const spawnChat = tool(
    "spawn_chat",
    "Start a NEW Dispatch chat to carry work that shouldn't ride in yours — a long " +
      "independent task, a second workstream, a job for another project. THE HUMAN " +
      "MUST CONSENT: this call blocks while an approval prompt sits in front of them, " +
      "and returns 'declined' if they say no. There is no argument that skips the " +
      "prompt (only their own setting can), so ask for what you actually need and " +
      "explain it in `reason`. On approval the chat is created, started, and handed " +
      "your `prompt` as its first message — write that prompt as a complete, " +
      "standalone brief, because the new chat inherits NONE of this conversation. " +
      "The child may use a different provider and model from yours: set `provider` " +
      "and `model` explicitly when you want that; `model` alone never switches the " +
      "provider. " +
      "The new chat is FILED UNDER YOURS in the sidebar, so a handful of them fold " +
      "into your row instead of scattering across the list — pass detached: true " +
      "only for work whose life has nothing to do with this chat's. Projects cap how " +
      "deep that filing goes (usually one level), so if YOU are already a spawned " +
      "chat this call is refused and says so — do the work yourself instead. " +
      "Returns the new chatId. By DEFAULT the new chat messages you back when it " +
      "finishes, so spawn it and END YOUR TURN — don't park in wait_for_chat for work " +
      "that will come and find you.",
    {
      prompt: z
        .string()
        .describe(
          "The new chat's first message — a complete, self-contained brief (it " +
            "cannot see this conversation).",
        ),
      title: z.string().optional().describe("Title for the new chat. Omit to auto-title it."),
      projectId: z
        .string()
        .optional()
        .describe(
          "Project to spawn in — its id, or its exact name (case-insensitive). Defaults to " +
            "this chat's own project.",
        ),
      modeId: z.string().optional().describe("Mode id for the new chat (default: your project's)."),
      // Strict here although the schema is open: stored rows must tolerate an
      // id nobody registers any more, but an agent asking for one is a typo,
      // and accepting it would spawn a chat that silently runs on Claude.
      provider: HarnessKindSchema.refine(isKnownProvider, "not an installed provider").optional().describe(
        `Provider/runtime for the new chat. Choose ${providerIds().join(" or ")}; omit to ` +
          "inherit this chat's current provider. Model does not select the provider.",
      ),
      agentId: z
        .string()
        .optional()
        .describe("Custom agent id for the new chat. This does not select its provider or persona."),
      personaId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional().describe(
        "Optional persona for a child or detached chat, e.g. product-owner. Omit for off; " +
          "never inherited. Discover ids with persona_list where it is offered, else " +
          "config_list kind:persona; project overrides global and shipped.",
      ),
      effort: z
        .enum(["low", "medium", "high", "xhigh", "max"])
        .optional()
        .describe("Reasoning effort for the new chat (default: medium)."),
      model: z
        .string()
        .optional()
        .describe(
          "Model id override within the selected provider. Omit to inherit this chat's current " +
            "model, except that changing provider uses the new provider's configured default. " +
            "This does not select the provider.",
        ),
      subscription: z
        .string()
        .optional()
        .describe(
          "Login account (subscription id) for the new chat. Omit to inherit this chat's " +
            "account, or the provider's default account when provider changes. An account " +
            "belongs to one provider, so naming one without `provider` also picks its provider.",
        ),
      reason: z
        .string()
        .optional()
        .describe("Why you want this chat — shown to the human on the approval prompt."),
      detached: z
        .boolean()
        .optional()
        .describe(
          "Leave the new chat at the sidebar's top level instead of folding it under " +
            "yours. Default false — a chat you spawned is normally a child of yours. " +
            "Use it for a genuinely independent workstream.",
        ),
      notifyWhenComplete: z
        .boolean()
        .optional()
        .describe(
          "Send YOU a message each time the new chat finishes a run (the brief, and " +
            "anything you chat_send it later), so you hear about it without blocking. " +
            "Default TRUE — leave it on and end your turn rather " +
            "than sitting in wait_for_chat. Pass false only for work whose outcome you " +
            "genuinely never need to see.",
        ),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.chats) {
        return textResult("The spawn_chat tool is not available in this session.", true);
      }
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) {
        return textResult(
          "spawn_chat requires a non-empty prompt — the new chat starts with no " +
            "context but that message.",
          true,
        );
      }
      const request: SpawnChatRequest = {
        prompt,
        title: typeof args.title === "string" ? args.title.trim() || undefined : undefined,
        projectId:
          typeof args.projectId === "string" ? args.projectId.trim() || undefined : undefined,
        modeId: typeof args.modeId === "string" ? args.modeId.trim() || undefined : undefined,
        provider: args.provider as HarnessKind | undefined,
        agentId: typeof args.agentId === "string" ? args.agentId.trim() || undefined : undefined,
        personaId: typeof args.personaId === "string" ? args.personaId : undefined,
        effort: args.effort as Effort | undefined,
        model: typeof args.model === "string" ? args.model.trim() || undefined : undefined,
        subscription:
          typeof args.subscription === "string" ? args.subscription.trim() || undefined : undefined,
        reason: typeof args.reason === "string" ? args.reason.trim() || undefined : undefined,
        detached: args.detached === true,
        // Default ON: `=== false` rather than `!== false`-with-a-default so an
        // omitted argument and an explicit `true` are the same request. Never
        // when there is no caller chat to notify (an integration): telling it
        // "you will be messaged" would leave it waiting for a message to a
        // chat that does not exist.
        notifyWhenComplete: ctx.chats.canNotify !== false && args.notifyWhenComplete !== false,
      };

      let project = await ctx.chats.resolveProject(request.projectId);
      let targets: SpawnChatTarget[] = [];
      if (!project && request.projectId && ctx.chats.listProjects) {
        targets = await ctx.chats.listProjects().catch(logger("manager-mcp").fallback([], "project list read failed", { chatId: ctx.chatId }));
        const named = matchSpawnTargetByName(request.projectId, targets);
        // Back through resolveProject rather than trusting the listing, so a
        // name can never reach a project the id path would have refused.
        if (named.length === 1) project = await ctx.chats.resolveProject(named[0]!.id);
        else if (named.length > 1) {
          return textResult(
            `"${request.projectId}" names ${named.length} projects — pass one of their ids:\n` +
              describeSpawnTargets(named),
            true,
          );
        }
      }
      if (!project) {
        const listing = targets.length ? `\nProjects you can spawn into:\n${describeSpawnTargets(targets)}` : "";
        return textResult(
          (request.projectId
            ? `No project "${request.projectId}" — pass a project id or its exact name` +
              (ctx.chatId ? ", or omit projectId to spawn in this chat's own project." : ".")
            : "This session has no project, so there is nowhere to spawn a chat. Pass " +
              "an explicit projectId.") + listing,
          true,
        );
      }

      // The nesting cap, BEFORE consent: a spawn this project forbids should not
      // cost the human a card to say no to. A thrown lookup is treated as no cap
      // rather than as a refusal — the policy is soft by design, and failing it
      // closed would take spawning down with the chat store.
      const nesting = ctx.chats.nesting
        ? await ctx.chats.nesting({ request, project }).catch(() => null)
        : null;
      if (nesting && !nesting.allowed) {
        // Not flagged as an error, for the same reason the decline below isn't:
        // "no" is a legitimate answer, and an error pushes the model into
        // retrying the exact call it was just refused.
        // `maxDepth: 0` is a different refusal and must not be told to work
        // around itself: `detached: true` is the right advice when the cap is
        // about DEPTH, and exactly the wrong advice for a project that has
        // asked for no agent-started chats at all.
        const banned = nesting.maxDepth <= 0;
        return textResult(
          (banned
            ? `Not spawned — ${project.name} does not allow chats to start other ` +
              "chats at all. Do NOT retry it, with detached or otherwise.\n" +
              "Carry the work here, or ask the human to open the chat themselves.\n"
            : `Not spawned — this chat is itself ${nesting.depth} level${
                nesting.depth === 1 ? "" : "s"
              } deep in ${project.name}'s sidebar, and this project nests spawned ` +
              `chats at most ${nesting.maxDepth} deep. Do NOT retry it.\n` +
              "A chat at this depth can still pick up PR reviewers — those are filed " +
              "underneath it — but it cannot start chats of its own. Carry the work " +
              "here, or hand it back to the chat that spawned you. If it is genuinely " +
              "independent of this one, spawn it with detached: true and it starts at " +
              "the top level instead of under you.\n") +
            "(The human sets this per project: spawnChat.maxDepth in .dispatch/project.yaml.)\n" +
            JSON.stringify({
              approved: false,
              reason: banned ? "spawning-disabled" : "nesting-depth",
              depth: nesting.depth,
              maxDepth: nesting.maxDepth,
              projectId: project.id,
            }),
        );
      }

      let consent: SpawnChatConsent;
      try {
        consent = await ctx.chats.consent({ request, project });
      } catch (err) {
        return textResult(
          `Could not ask for approval to spawn a chat: ${
            err instanceof Error ? err.message : String(err)
          }`,
          true,
        );
      }
      if (!consent.approved) {
        // Not an error: a refusal is a legitimate answer, and flagging it as one
        // pushes the model into retrying the thing it was just told not to do.
        return textResult(
          `Declined — the human did not approve spawning a chat in ${project.name}.` +
            `${consent.message ? ` They said: ${consent.message}` : ""}\n` +
            "Do NOT retry it; carry on here, or ask them what they'd prefer.\n" +
            JSON.stringify({ approved: false, projectId: project.id }),
        );
      }

      try {
        const spawned = await ctx.chats.spawn({ request, project });
        return textResult(
          `Spawned chat "${spawned.title}" in ${spawned.projectName} and sent it the ` +
            `brief${consent.auto ? " (auto-approved by your settings)" : ""}. It runs ` +
            "independently of this one.\n" +
            // Spelled out, because the notice is what makes wait_for_chat
            // unnecessary and a model that is not told about it blocks anyway —
            // spending its whole turn watching a chat that was going to come back
            // to it regardless.
            (request.notifyWhenComplete
              ? "You will be messaged each time it finishes a run, so END YOUR TURN rather " +
                "than blocking — reach for wait_for_chat only if you genuinely cannot " +
                "continue until it is done.\n"
              : "You asked for NO completion notice, so nothing will tell you when it " +
                "finishes — use wait_for_chat if you need to sequence behind it.\n") +
            JSON.stringify({
              approved: true,
              autoApproved: consent.auto,
              chatId: spawned.chatId,
              title: spawned.title,
              projectId: spawned.projectId,
              provider: spawned.provider,
              model: spawned.model,
              notifyWhenComplete: request.notifyWhenComplete === true,
            }),
        );
      } catch (err) {
        return textResult(
          `Approved, but the chat could not be created: ${
            err instanceof Error ? err.message : String(err)
          }`,
          true,
        );
      }
    },
  );

  return { spawnChat };
}
