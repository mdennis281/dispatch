/**
 * What this chat runs as (provider, account, model, effort, mode, agent) and the setters
 * that change it. The toolbar and the options menu both read this one object, so the two
 * cannot disagree.
 */
import { useEffect, useState } from "react";
import {
  accountLabel,
  chatAccountOf,
  defaultModelFor,
  findModel,
  type AgentConfig,
  type Chat,
  type Effort,
  type HarnessKind,
  type ModeConfig,
  type SubscriptionStatus,
} from "@dispatch/shared";
import { actions } from "../../../lib/actions.js";
import { api } from "../../../lib/api.js";
import { postureSourceShort, useChatPosture } from "../../../lib/chatPosture.js";
import { useEffectiveEffort } from "../../../lib/effectiveEffort.js";
import { EFFORT_OPTIONS } from "../../../lib/efforts.js";
import {
  useAvailableProviders,
  useProviderAvailability,
  useRecheckWhileLoggedOut,
} from "../../../lib/providerAvailability.js";
import { useChats } from "../../../stores/chats.js";
import { useHarnesses } from "../../../stores/harnesses.js";
import { useModels } from "../../../stores/models.js";
import { useSubscriptions } from "../../../stores/subscriptions.js";
import type { SelectInherit } from "../../ui/Select.js";
import { modeLabel } from "../ModeControl.js";

/**
 * Remembers the model picked per chat for this browser session — a fast optimistic
 * layer over the persisted `chat.model`, so the selector reflects the user's choice
 * instantly across chat switches (local state only re-seeds on a `chat.id` change).
 */
const modelByChat = new Map<string, string>();

export type ChatConfig = ReturnType<typeof useChatConfig>;

export function useChatConfig(chat: Chat, agents: AgentConfig[], modes: ModeConfig[]) {
  const upsertChat = useChats((s) => s.upsertChat);
  // Exactly the row's provider — no default fills an absent one in (#426).
  const harness = chat.harness;
  // Why this chat cannot run right now, if it can't: its provider plugin is off,
  // its CLI is missing, or it names none. Derived from the live provider list,
  // so the composer's banner clears by itself the moment the provider comes back.
  //
  // Judged by the chat's OWN account's login (see `chatAccountOf` below), as
  // the broker judges it — not the default account's, which would block a chat
  // pinned to a second, working login. Until the account list loads there is
  // no login to judge by, and the server still refuses a send if it must.
  const chatAccount = useSubscriptions((s) => (harness ? chatAccountOf(s.list, chat, harness) : undefined));
  const unavailable = useProviderAvailability(harness, chatAccount ?? null);
  useRecheckWhileLoggedOut(unavailable);
  const switchable = useAvailableProviders();
  // What this chat RUNS as. `chat.effort` / `chat.modeId` / `chat.model` are
  // pins and may be absent; the resolved values below are what every control
  // displays, and each carries where it came from for the inherit rows.
  const posture = useChatPosture(chat.id);
  const effort = posture.effort.effective;
  const modeId = posture.modeId.effective;
  const harnesses = useHarnesses((s) => s.harnesses);
  const capabilities = harnesses.find((h) => h.kind === harness)?.capabilities;

  // The login account this chat runs under. It is picked inside the model menu,
  // nested under its provider row: an account belongs to exactly one provider,
  // and a separate toolbar control for it duplicated the provider switch (an
  // account on another provider moves the chat there anyway).
  const accounts = useSubscriptions((s) => s.list);
  const account = harness ? chatAccountOf(accounts, chat, harness) : undefined;
  const accountName = account ? accountLabel(account) : undefined;
  // The state below only seeds itself once, so a chat switch re-seeds it by hand.
  const seedModel = () =>
    modelByChat.get(chat.id) ??
    posture.model.effective ??
    (harness ? defaultModelFor(harness) : undefined) ??
    "";
  const [model, setModelState] = useState<string>(seedModel);
  const reseedModel = () => setModelState(seedModel());
  // Selectable models come from the server (the live Claude Code runtime list,
  // or a static fallback), seeded so the picker is never empty. `findModel`
  // resolves a pinned id through aliases — a chat saved as "claude-opus-4-8"
  // still selects the runtime's "opus[1m]" row — and a genuinely unknown id
  // falls back to labelling with its raw string.
  const models = useModels((s) => s.models);
  const effortOptions = capabilities?.efforts?.length
    ? EFFORT_OPTIONS.filter((o) => capabilities.efforts.includes(o.value))
    : EFFORT_OPTIONS;
  const modelLabelOf = (m: string) =>
    (m ? findModel(models, m)?.label ?? m : models[0]?.label) ?? "Provider default";
  // The row the picker should mark as selected: matched by identity, since
  // several rows can resolve to the same underlying model.
  const selectedModel = chat.agentId ? undefined : findModel(models, model);

  useEffect(() => {
    // No provider, no catalogue — the picker empties rather than keeping the
    // previous chat's list, whose ids this chat could never send.
    if (!harness) {
      useModels.getState().setModels([], undefined);
      return;
    }
    const cached = useModels.getState().byHarness[harness];
    if (cached?.length) useModels.getState().setModels(cached, harness);
    void api.models
      .list(harness)
      .then((next) => useModels.getState().setModels(next, harness))
      .catch(() => {});
  }, [harness]);
  // What the main loop is REALLY thinking at, off the transcript's newest
  // main-loop row (the picker below only knows what was asked for).
  const effectiveEffort = useEffectiveEffort(chat.id);

  // `null` clears the pin: the chat goes back to inheriting project → app.
  // Optimistic on the row (`undefined` IS the unpinned state), then the server.
  const setMode = (next: string | null) => {
    upsertChat({ ...chat, modeId: next ?? undefined });
    actions.setMode(chat.id, next);
  };
  const setEffort = (next: Effort | null) => {
    upsertChat({ ...chat, effort: next ?? undefined });
    actions.setEffort(chat.id, next);
  };
  const setAgent = (id: string) => {
    const agentId = id === "" ? null : id;
    upsertChat({ ...chat, agentId: agentId ?? undefined });
    actions.setAgent(chat.id, agentId);
  };
  const chooseModel = (m: string | null) => {
    if (m === null) modelByChat.delete(chat.id);
    else modelByChat.set(chat.id, m);
    setModelState(
      m ?? posture.model.inherited ?? (harness ? defaultModelFor(harness) : undefined) ?? "",
    );
    upsertChat({ ...chat, model: m ?? undefined });
    actions.setModel(chat.id, m);
    // A plain model and a custom agent are mutually-exclusive "brains" here —
    // picking a model drops any custom agent so the model actually takes effect.
    if (chat.agentId) setAgent("");
  };

  /* ------------------------------------------------------------ inherit rows */

  // One "inherit" row per layered control, built the same way so the effort
  // picker, the mode menu and the model list all say "Inherit · X · from …"
  // and all offer the same way back. `active` when the chat has no pin.
  const effortLabelOf = (e: Effort) => effortOptions.find((o) => o.value === e)?.label ?? e;
  const effortInherit: SelectInherit = {
    label: `${posture.effort.source === "chat" ? "Use default" : "Inherit"} · ${effortLabelOf(posture.effort.inherited)}`,
    hint: postureSourceShort(posture.effort.inheritedSource),
    active: posture.effort.source !== "chat",
    onSelect: () => setEffort(null),
  };
  const modeInherit: SelectInherit = {
    label: `${posture.modeId.source === "chat" ? "Use default" : "Inherit"} · ${modeLabel(modes, posture.modeId.inherited)}`,
    hint: postureSourceShort(posture.modeId.inheritedSource),
    active: posture.modeId.source !== "chat",
    onSelect: () => setMode(null),
  };
  const modelInherit: SelectInherit = {
    label: `${posture.model.source === "chat" ? "Use default" : "Inherit"} · ${
      posture.model.inherited ? modelLabelOf(posture.model.inherited) : "Provider default"
    }`,
    hint: postureSourceShort(posture.model.inheritedSource, "provider"),
    active: posture.model.source !== "chat",
    onSelect: () => chooseModel(null),
  };

  /* ------------------------------------------------------------- agent wiring */

  const scopedAgents = agents.filter(
    (a) => a.scope !== "project" || a.projectId === chat.projectId,
  );
  const currentAgent = scopedAgents.find((a) => a.id === chat.agentId);

  /**
   * Move this chat onto another provider. Optimistic, mirroring what the server
   * writes: a provider move drops the native session and the model pin, which
   * belonged to the old provider's catalogue. The ONE switch path, shared by
   * the provider menu and the unavailable banner.
   */
  const switchProvider = (kind: HarnessKind) => {
    modelByChat.delete(chat.id);
    setModelState("");
    upsertChat({
      ...chat,
      harness: kind,
      sessionId: undefined,
      model: undefined,
      status: "idle",
    });
    actions.setHarness(chat.id, kind);
  };

  /**
   * Every account, grouped by provider. Picking one on ANOTHER provider moves
   * the chat there (the server treats it as a provider switch), so the rows say
   * which provider each group is rather than hiding the others.
   */
  const chooseAccount = (target: SubscriptionStatus) => {
    if (!target.loggedIn || target.id === account?.id) return;
    const movesProvider = target.provider !== harness;
    if (movesProvider) {
      modelByChat.delete(chat.id);
      setModelState("");
    }
    // Optimistic, mirroring what the server will write: an implicit account is
    // never pinned (see `pinnedIdOf`), and a provider move drops the native
    // session and model the way `setHarness` does.
    upsertChat({
      ...chat,
      subscriptionId: target.implicit ? undefined : target.id,
      ...(movesProvider
        ? { harness: target.provider, sessionId: undefined, model: undefined, status: "idle" }
        : {}),
    });
    actions.setSubscription(chat.id, target.id);
  };

  return {
    harness,
    harnesses,
    unavailable,
    switchable,
    accounts,
    account,
    accountName,
    chooseAccount,
    switchProvider,
    model,
    models,
    selectedModel,
    modelLabelOf,
    modelInherit,
    chooseModel,
    reseedModel,
    effort,
    effectiveEffort,
    effortOptions,
    effortLabelOf,
    effortInherit,
    setEffort,
    modeId,
    modeInherit,
    setMode,
    currentAgent,
  };
}
