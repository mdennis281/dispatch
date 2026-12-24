import { EditorContent } from "@tiptap/react";
import { Suspense, lazy, useEffect, useRef, useState } from "react";
import {
  Paperclip,
  ArrowUp,
  Bot,
  SlidersHorizontal,
  Settings2,
  Eye,
  Check,
  ChevronRight,
  Cpu,
  ChevronsUpDown,
  Gauge,
  Square,
  File as FileIcon,
  Mic,
  Drama,
  KeyRound,
  RotateCcw,
  Volume2,
  AudioLines,
  TriangleAlert,
} from "lucide-react";
import type { Chat, Effort, AgentConfig, ModeConfig, HarnessKind } from "@dispatch/shared";
import {
  accountLabel,
  chatAccountOf,
  defaultModelFor,
  findModel,
  providerFor,
  type SubscriptionStatus,
} from "@dispatch/shared";
import { api } from "../../lib/api.js";
import { postureSourceShort, useChatPosture } from "../../lib/chatPosture.js";
import { PTT_LABEL } from "../../lib/useDictation.js";
import { SlashMenu } from "./SlashMenu.js";
import { IconButton } from "../ui/IconButton.js";
import { Button } from "../ui/Button.js";
import { Select, type SelectInherit } from "../ui/Select.js";
import { EffortGauge } from "../ui/EffortGauge.js";
import { Tooltip } from "../ui/Tooltip.js";
import { Popover, MenuItem } from "../ui/Popover.js";
import { cn } from "../../lib/cn.js";
import { SEND_MODE_LABEL, sendModeKeyHint } from "../../lib/sendMode.js";
import { SendModeMenu, SEND_MODE_ICON } from "./SendModeMenu.js";
import { useKeybindMap } from "../../stores/keybinds.js";
import { useChats } from "../../stores/chats.js";
import { useModels } from "../../stores/models.js";
import { useHarnesses } from "../../stores/harnesses.js";
import {
  useAvailableProviders,
  useProviderAvailability,
  useRecheckWhileLoggedOut,
} from "../../lib/providerAvailability.js";
import { useSubscriptions } from "../../stores/subscriptions.js";
import { useLayoutMode } from "../../stores/layout.js";
import { Drawer } from "../layout/Drawer.js";
import { actions } from "../../lib/actions.js";
import { useEffectiveEffort } from "../../lib/effectiveEffort.js";
import { EFFORT_OPTIONS } from "../../lib/efforts.js";
import {
  allControls,
  hiddenCount,
  useComposerPrefs,
  useComposerRegistry,
  type ComposerControl,
} from "../../lib/composerPrefs.js";
import { useEngines, activeTtsEngine } from "../../lib/engines.js";
import { PluginSlot } from "../../plugins/PluginSlot.js";
import { SlotErrorBoundary } from "../ErrorBoundary.js";
import { EffortChip } from "../agents/runVisuals.js";
import { ContextMeter, ContextHint, ContextPanelBody } from "./ContextMeter.js";
import { usePersonaPicker, PersonaRows, PersonaConfigureDialog } from "./PersonaControl.js";
import { ModeControl, ModeMenu, modeLabel, modeIcon } from "./ModeControl.js";
import { AttachmentStrip } from "./composer/AttachmentStrip.js";
import { ComposerErrors } from "./composer/ComposerErrors.js";
import { ProviderUnavailableNotice, QueuedNotices } from "./composer/ComposerNotices.js";
import { ConfigBackRow } from "./composer/ConfigBackRow.js";
import { DropOverlay } from "./composer/DropOverlay.js";
import { StandDownRow } from "./composer/StandDownRow.js";
import { useComposerAttachments } from "./composer/useComposerAttachments.js";
import { useComposerDraft } from "./composer/useComposerDraft.js";
import { useComposerDrop } from "./composer/useComposerDrop.js";
import { useComposerEditor } from "./composer/useComposerEditor.js";
import { useDefaultSendMode, useSubmit } from "./composer/useComposerSend.js";
import { useFilePathPicker } from "./composer/useFilePathPicker.js";
import { useQuestionStandDown } from "./composer/useQuestionStandDown.js";
import { useSlashMenu } from "./composer/useSlashMenu.js";
import { useToolbarFit } from "./composer/useToolbarFit.js";

/** The markup editor pulls in two annotation engines — lazy so they stay out of
    the initial bundle and only load when a thumbnail is actually opened. */
const ImageAnnotator = lazy(() => import("./ImageAnnotator.js"));

/**
 * Remembers the model picked per chat for this browser session — a fast optimistic
 * layer over the persisted `chat.model`, so the selector reflects the user's choice
 * instantly across chat switches (local state only re-seeds on a `chat.id` change).
 */
const modelByChat = new Map<string, string>();

export interface ComposerProps {
  chat: Chat;
  agents: AgentConfig[];
  modes: ModeConfig[];
}

/**
 * Which page the composer-options surface is showing. `root` is a plain list of
 * every control — the menu is the one place that always has all of them, whether
 * or not the toolbar had room — and each of the others is one control's own menu
 * drilled into IN PLACE. `customize` is where you choose what the toolbar tries
 * to show, nested a level down because it is a setting, not a thing you reach
 * for mid-turn.
 */
type ConfigView = "root" | ComposerControl | "customize" | "voice";

/** The chat composer: TipTap input + attachments + effort/mode/agent + send/steer. */
export function Composer({ chat, agents, modes }: ComposerProps) {
  const upsertChat = useChats((s) => s.upsertChat);
  // Exactly the row's provider — no default fills an absent one in (#426).
  const harness = chat.harness;
  // Why this chat cannot run right now, if it can't: its provider plugin is off,
  // its CLI is missing, or it names none. Derived from the live provider list,
  // so the banner below clears by itself the moment the provider comes back.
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

  // Queued/steering count is server truth (chat-status.queued): it clears the
  // instant the agent consumes the message, not only when the whole turn ends.
  const queued = useChats((s) => s.queued[chat.id] ?? 0);
  // Sends deliberately WITHHELD until this turn ends (a Queue, or the fresh-turn
  // half of an Interrupt). Server truth for the same reason `queued` is, and a
  // separate number because it means the opposite thing: the agent cannot have
  // seen these yet.
  const pending = useChats((s) => s.pending[chat.id] ?? 0);
  const [error, setError] = useState<string | null>(null);
  const persona = usePersonaPicker(chat);
  // The login account this chat runs under. It is picked inside the model menu,
  // nested under its provider row: an account belongs to exactly one provider,
  // and a separate toolbar control for it duplicated the provider switch (an
  // account on another provider moves the chat there anyway).
  const accounts = useSubscriptions((s) => s.list);
  const account = harness ? chatAccountOf(accounts, chat, harness) : undefined;
  const accountName = account ? accountLabel(account) : undefined;
  // Which provider's accounts the model menu has drilled into, if any. Swapped
  // IN PLACE for the same reason `moreView` is — never a popover in a popover.
  const [brainProvider, setBrainProvider] = useState<SubscriptionStatus["provider"] | null>(null);
  const [model, setModelState] = useState<string>(
    () =>
      modelByChat.get(chat.id) ??
      posture.model.effective ??
      (harness ? defaultModelFor(harness) : undefined) ??
      "",
  );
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
  // Which chat-config controls this browser draws. Hiding one never changes the
  // chat — the mode/effort/model still apply — it just stops competing for the
  // toolbar's width (see lib/composerPrefs).
  const visible = useComposerPrefs((s) => s.visible);
  const toggleControl = useComposerPrefs((s) => s.toggle);
  const showAllControls = useComposerPrefs((s) => s.showAll);
  // Plugin controls (host.slots.composerControl). Subscribed so a plugin that
  // activates after this composer mounted appears without a remount, and so
  // `allControls()` below — which reads the same registry — is re-run.
  const runtimeControls = useComposerRegistry((s) => s.runtime);
  // Voice: which engines exist, which are picked, and whether replies are
  // read aloud. All per browser (lib/engines), all surfaced in the options
  // menu below — never as a row of their own in the box.
  const speakReplies = useEngines((s) => s.speakReplies);
  const setSpeakReplies = useEngines((s) => s.setSpeakReplies);
  const dictationEngines = useEngines((s) => s.dictation);
  const ttsEngines = useEngines((s) => s.tts);
  const dictationId = useEngines((s) => s.dictationId);
  const ttsId = useEngines((s) => s.ttsId);
  const selectDictation = useEngines((s) => s.selectDictation);
  const selectTts = useEngines((s) => s.selectTts);
  const ttsLabel = activeTtsEngine({ tts: ttsEngines, ttsId }).label;
  const hidden = hiddenCount(visible);
  // Phone still matters, but only for TOUCH now: taller boxes, roomier menu
  // rows, a circular Send. Which controls the row carries is decided by the
  // same measurement at every width — a phone simply ends up with icons,
  // because icons are what fits.
  const phone = useLayoutMode() === "sm";
  const [moreOpen, setMoreOpen] = useState(false);
  // The options surface is ONE surface that swaps its own content, never a
  // popover inside a popover: the inner one portals to `document.body`, which
  // the outer's outside-click test reads as "outside" (see ui/Popover). That is
  // true of the desktop popover as much as the phone sheet, so both drill.
  const [moreView, setMoreView] = useState<ConfigView>("root");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const running = chat.status === "running" || chat.status === "waiting";
  const keybinds = useKeybindMap();
  const { appSendMode, pinSendMode } = useDefaultSendMode(setError);

  const box = useComposerEditor({ chatId: chat.id, running, appSendMode, keybinds });
  const { editor, dictation, isEmpty } = box;
  const files = useComposerAttachments({ chatId: chat.id, box, setError });
  const { attachments, uploading, editing, editingSrc, setEditing } = files;
  const drop = useComposerDrop({ box, files, setError });
  const pickAndInsertPaths = useFilePathPicker(chat, box.insertPaths);
  useComposerDraft({
    chatId: chat.id,
    box,
    files,
    setError,
    onChatSwitch: () =>
      setModelState(
        modelByChat.get(chat.id) ??
          posture.model.effective ??
          (harness ? defaultModelFor(harness) : undefined) ??
          "",
      ),
  });
  const slash = useSlashMenu(chat.id, box);
  const submit = useSubmit({
    chat,
    box,
    files,
    slash,
    appSendMode,
    unavailable: !!unavailable,
    setError,
  });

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

  // A chat whose provider cannot run is not sendable: the server refuses that
  // turn anyway, and refusing here keeps the draft instead of losing it to a
  // round trip that ends in an error toast.
  const canSend = (!isEmpty || attachments.length > 0) && uploading === 0 && !unavailable;

  const { deferred, deferBoxRef, deferHeight, reclaimHint, onStubTap } = useQuestionStandDown({
    chatId: chat.id,
    editor,
    hasDraft: !isEmpty || attachments.length > 0 || uploading > 0,
  });
  const { toolbarRef, sizes, evicted } = useToolbarFit({
    visible,
    runtimeControls,
    phone,
    running,
    model,
    modeId,
    modeName: modeLabel(modes, modeId),
    agentId: chat.agentId,
    agentName: currentAgent?.name,
    effort,
    personaLabel: persona.label,
  });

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

  /* ------------------------------------------------------- shared menu bodies */

  /**
   * The model/agent list, at either density. The phone sheet cannot open the
   * toolbar's popover (that would be a popover inside the sheet — see the
   * `moreView` note above), so it shares these ROWS instead. A forked copy is
   * how two surfaces start disagreeing about which models a harness has.
   */
  const brainRows = (close: () => void, dense: boolean) =>
    brainProvider ? (
      <>
        <ConfigBackRow
          title={`${providerFor(brainProvider).label} account`}
          dense={dense}
          onBack={() => setBrainProvider(null)}
        />
        {accountRows(
          brainProvider,
          () => {
            setBrainProvider(null);
            close();
          },
          dense,
        )}
      </>
    ) : (
    <>
      <div className="px-2 py-1 text-2xs uppercase tracking-wide text-faint">Provider</div>
      {/* The chat's own provider when nothing registers it any more (its plugin
          is off or gone). Without this row the menu listed only the OTHER
          providers, so the one the chat is actually on — and the reason it
          won't run — was nowhere in the place you go to change it. */}
      {harness && !harnesses.some((h) => h.kind === harness) && (
        <MenuItem
          icon={<TriangleAlert />}
          dense={dense}
          active
          disabled
          hint="not available"
          title={unavailable?.message}
        >
          <span className="flex items-center gap-2">
            {providerFor(harness).label}
            <Check className="size-3 text-accent" />
          </span>
        </MenuItem>
      )}
      {harnesses.map((candidate) => {
        // A provider with a choice of accounts drills into them rather than
        // switching outright — picking the account IS the switch, so a bare
        // provider click would have to guess which login to run under.
        const own = accounts.filter((a) => a.provider === candidate.kind);
        const nested = candidate.runtime.available && own.length > 1;
        const active = candidate.kind === harness;
        return (
        <MenuItem
          key={candidate.kind}
          icon={<Cpu />}
          dense={dense}
          active={active}
          disabled={!candidate.runtime.available}
          title={candidate.runtime.version}
          hint={
            !candidate.runtime.available ? (
              "not installed"
            ) : nested ? (
              <span className="flex items-center gap-1">
                <span className="max-w-[96px] truncate">
                  {active && accountName ? accountName : `${own.length} accounts`}
                </span>
                <ChevronRight className="size-3" />
              </span>
            ) : (
              candidate.runtime.version
            )
          }
          onClick={() => {
            if (!candidate.runtime.available) return;
            if (nested) {
              void useSubscriptions.getState().load();
              setBrainProvider(candidate.kind);
              return;
            }
            if (active) return;
            switchProvider(candidate.kind);
            close();
          }}
        >
          <span className="flex items-center gap-2 capitalize">
            {candidate.kind}
            {active && <Check className="size-3 text-accent" />}
          </span>
        </MenuItem>
        );
      })}
      <div className="my-1 h-px bg-line" />
      <div className="px-2 py-1 text-2xs uppercase tracking-wide text-faint">
        Model · {providerFor(harness).label}
      </div>
      <MenuItem
        icon={<RotateCcw />}
        hint={modelInherit.hint}
        dense={dense}
        active={modelInherit.active}
        onClick={() => {
          modelInherit.onSelect();
          close();
        }}
      >
        <span className="flex items-center gap-2">
          {modelInherit.label}
          {modelInherit.active && <Check className="size-3 text-accent" />}
        </span>
      </MenuItem>
      {models.map((m) => (
        <MenuItem
          key={m.value}
          icon={<Cpu />}
          hint={m.hint}
          title={m.description}
          dense={dense}
          active={m === selectedModel && !modelInherit.active}
          onClick={() => {
            chooseModel(m.value);
            close();
          }}
        >
          <span className="flex items-center gap-2">
            {m.label}
            {m === selectedModel && !modelInherit.active && <Check className="size-3 text-accent" />}
          </span>
        </MenuItem>
      ))}
    </>
    );

  /** The effort list, shared by the toolbar's own Select and the options menu. */
  const effortRows = (close: () => void, dense: boolean) => (
    <div className="flex flex-col">
      <MenuItem
        icon={<RotateCcw />}
        hint={effortInherit.hint}
        dense={dense}
        active={effortInherit.active}
        onClick={() => {
          effortInherit.onSelect();
          close();
        }}
      >
        <span className="flex items-center gap-2">
          {effortInherit.label}
          {effortInherit.active && <Check className="size-3 text-accent" />}
        </span>
      </MenuItem>
      <div className="my-1 h-px bg-line" />
      {effortOptions.map((o) => (
        <MenuItem
          key={o.value}
          dense={dense}
          icon={<EffortGauge effort={o.value} />}
          hint={o.hint}
          active={o.value === effort && !effortInherit.active}
          onClick={() => {
            setEffort(o.value);
            close();
          }}
        >
          <span className="flex items-center gap-2">
            {o.label}
            {o.value === effort && !effortInherit.active && <Check className="size-3 text-accent" />}
          </span>
        </MenuItem>
      ))}
      {/* The same "what actually ran" disclosure the wide toolbar makes inline. */}
      {effectiveEffort && effectiveEffort !== effort && (
        <div className="px-3 py-2">
          <EffortChip effort={effectiveEffort} label="running at" />
        </div>
      )}
    </div>
  );

  /** Attach's two actions — split because the OS dialog can't return a path. */
  const attachRows = (close: () => void, dense: boolean) => (
    <div className="flex flex-col">
      <MenuItem
        dense={dense}
        icon={<Paperclip />}
        hint="upload"
        onClick={() => {
          fileInputRef.current?.click();
          close();
        }}
      >
        Attach files…
      </MenuItem>
      <MenuItem
        dense={dense}
        icon={<FileIcon />}
        hint="as text"
        onClick={() => {
          // Close FIRST: the menu is a Popover that traps focus, and the picker
          // autofocuses its search box the frame it mounts.
          close();
          void pickAndInsertPaths();
        }}
      >
        Insert file path…
      </MenuItem>
    </div>
  );

  /** Which controls the toolbar TRIES to show — nested under the options menu. */
  const customizeRows = (dense: boolean) => (
    <div className="flex flex-col">
      <div className="px-2 py-1 text-2xs uppercase tracking-wide text-faint">Show in composer</div>
      {allControls().map((c) => (
        <MenuItem
          key={c.id}
          dense={dense}
          icon={(visible[c.id] ?? true) ? <Check className="text-accent" /> : <span className="size-3" />}
          hint={c.hint}
          onClick={() => toggleControl(c.id)}
        >
          <span className={(visible[c.id] ?? true) ? "text-primary" : "text-muted"}>{c.label}</span>
        </MenuItem>
      ))}
      {hidden > 0 && (
        <>
          <div className="my-1 h-px bg-line" />
          <MenuItem icon={<Eye />} dense={dense} onClick={showAllControls}>
            Show all
          </MenuItem>
        </>
      )}
      {/* Wanting a control and not seeing it is the one confusing outcome of an
          automatic layout, so the menu says so rather than leaving you to
          wonder whether the toggle took. */}
      {evicted > 0 && (
        <div className="px-2 py-1.5 text-2xs leading-snug text-faint">
          {evicted} shown {evicted === 1 ? "control doesn't" : "controls don't"} fit this width and
          {evicted === 1 ? " is" : " are"} only in this menu. Widen the window or hide another.
        </div>
      )}
    </div>
  );

  /**
   * The options surface, at either density. Root is a plain list of EVERY
   * control — this menu is the one place that always has all of them, whichever
   * ones the row had room for — and each row drills into that control's own menu
   * in place. Both the desktop popover and the phone sheet render this same
   * function, so the two surfaces cannot drift apart.
   */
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

  /** One provider's accounts — the model menu's drilled-in page. */
  const accountRows = (
    provider: SubscriptionStatus["provider"],
    close: () => void,
    dense: boolean,
  ) =>
    accounts
      .filter((a) => a.provider === provider)
      .map((a) => (
        <MenuItem
          key={a.id}
          icon={<KeyRound />}
          dense={dense}
          active={a.id === account?.id}
          disabled={!a.loggedIn}
          hint={!a.loggedIn ? "not logged in" : a.isDefault ? "default" : undefined}
          title={a.resolvedConfigDir}
          onClick={() => {
            chooseAccount(a);
            close();
          }}
        >
          <span className="flex items-center gap-2">
            {accountLabel(a)}
            {a.id === account?.id && <Check className="size-3 text-accent" />}
          </span>
        </MenuItem>
      ));

  const configSurface = (close: () => void, dense: boolean) => {
    if (moreView === "attach") return attachRows(close, dense);
    if (moreView === "mode")
      return (
        <ModeMenu
          modes={modes}
          value={modeId}
          onChange={setMode}
          close={close}
          dense={dense}
          inherit={modeInherit}
        />
      );
    if (moreView === "effort") return effortRows(close, dense);
    if (moreView === "brain") return <div className="flex flex-col">{brainRows(close, dense)}</div>;
    if (moreView === "persona") return <PersonaRows picker={persona} close={close} dense={dense} />;
    if (moreView === "context")
      return <ContextPanelBody chatId={chat.id} model={model} close={close} />;
    if (moreView === "customize") return customizeRows(dense);
    if (moreView === "voice") return voiceRows(dense);
    const runtime = runtimeControls.find((c) => c.id === moreView);
    if (runtime)
      return (
        <div className="flex flex-col">
          <SlotErrorBoundary pluginId={runtime.owner ?? runtime.id} slot={`${runtime.label} menu`} resetKey={chat.id}>
            {runtime.menu}
          </SlotErrorBoundary>
        </div>
      );
    return (
      <div className="flex flex-col">
        <MenuItem
          dense={dense}
          icon={<Paperclip />}
          hint="files / path"
          onClick={() => setMoreView("attach")}
        >
          Attach
        </MenuItem>
        {/* Dictate is an action, not a menu — it toggles from here directly.
            Press-and-hold only works on the toolbar's own button, which is why
            Dictate is the last control the row ever gives up. */}
        <MenuItem
          dense={dense}
          icon={<Mic />}
          disabled={!!dictation.unavailable}
          hint={
            dictation.unavailable ? "unavailable" : dictation.listening ? "listening" : "microphone"
          }
          onClick={() => {
            dictation.toggle();
            close();
          }}
        >
          {dictation.listening ? "Stop dictating" : "Dictate"}
        </MenuItem>
        <MenuItem
          dense={dense}
          icon={modeIcon(modes, modeId)}
          hint={modeLabel(modes, modeId)}
          onClick={() => setMoreView("mode")}
        >
          Mode &amp; posture
        </MenuItem>
        <MenuItem
          dense={dense}
          icon={<EffortGauge effort={effort} />}
          hint={effortLabelOf(effort)}
          onClick={() => setMoreView("effort")}
        >
          Effort
        </MenuItem>
        <MenuItem
          dense={dense}
          icon={currentAgent ? <Bot /> : <Cpu />}
          hint={currentAgent ? currentAgent.name : modelLabelOf(model)}
          onClick={() => {
            setBrainProvider(null);
            void useSubscriptions.getState().load();
            setMoreView("brain");
          }}
        >
          Model
        </MenuItem>
        <MenuItem
          dense={dense}
          icon={<Drama />}
          hint={persona.label ?? "off"}
          onClick={() => {
            void persona.refresh();
            setMoreView("persona");
          }}
        >
          Persona
        </MenuItem>
        <MenuItem
          dense={dense}
          icon={<Gauge />}
          hint={<ContextHint chatId={chat.id} model={model} />}
          onClick={() => setMoreView("context")}
        >
          Context
        </MenuItem>
        {/* Plugin controls: a root row each, exactly like the built-ins above,
            so an evicted one is still reachable here. A control with a `menu`
            drills in; one without runs its action and closes. */}
        {runtimeControls.map((c) => (
          <MenuItem
            key={c.id}
            dense={dense}
            icon={c.icon}
            hint={c.hint}
            onClick={() => {
              if (c.menu !== undefined) {
                setMoreView(c.id);
              } else {
                c.onSelect?.();
                close();
              }
            }}
          >
            {c.label}
          </MenuItem>
        ))}
        <div className="my-1 h-px bg-line" />
        {/* Read streamed replies aloud through the active TTS engine. A
            toggle row here rather than a toolbar control: it is a standing
            per-browser preference, not a per-turn choice, and the toolbar is
            for things that change per message. */}
        <MenuItem
          dense={dense}
          icon={<Volume2 className={cn(speakReplies && "text-accent")} />}
          hint={speakReplies ? ttsLabel : "off"}
          onClick={() => setSpeakReplies(!speakReplies)}
        >
          Speak replies
        </MenuItem>
        {/* Only once a plugin has registered an engine: with just the two
            built-ins there is nothing to choose between. */}
        {dictationEngines.length + ttsEngines.length > 2 && (
          <MenuItem
            dense={dense}
            icon={<AudioLines />}
            hint={`${dictationEngines.length + ttsEngines.length} engines`}
            onClick={() => setMoreView("voice")}
          >
            Voice engines…
          </MenuItem>
        )}
        <MenuItem
          dense={dense}
          icon={<Settings2 />}
          hint={hidden ? `${hidden} hidden` : "all shown"}
          onClick={() => setMoreView("customize")}
        >
          Composer controls…
        </MenuItem>
      </div>
    );
  };

  /**
   * Which dictation and TTS engine this browser uses — the built-in plus
   * whatever plugins registered (lib/engines). One list each, radio-style; an
   * engine that says it cannot run here is listed disabled with the reason as
   * its hint, so "why is Whisper greyed out" answers itself.
   */
  const voiceRows = (dense: boolean) => (
    <div className="flex flex-col">
      <div className="px-2 py-1 text-2xs uppercase tracking-wide text-faint">Dictation</div>
      {dictationEngines.map((d) => {
        const why = d.unavailable?.() ?? null;
        return (
          <MenuItem
            key={d.id}
            dense={dense}
            icon={d.id === dictationId ? <Check className="text-accent" /> : <span className="size-3" />}
            hint={why ?? undefined}
            disabled={!!why}
            onClick={() => selectDictation(d.id)}
          >
            {d.label}
          </MenuItem>
        );
      })}
      <div className="my-1 h-px bg-line" />
      <div className="px-2 py-1 text-2xs uppercase tracking-wide text-faint">Speech</div>
      {ttsEngines.map((d) => {
        const why = d.unavailable?.() ?? null;
        return (
          <MenuItem
            key={d.id}
            dense={dense}
            icon={d.id === ttsId ? <Check className="text-accent" /> : <span className="size-3" />}
            hint={why ?? undefined}
            disabled={!!why}
            onClick={() => selectTts(d.id)}
          >
            {d.label}
          </MenuItem>
        );
      })}
    </div>
  );

  const CONFIG_TITLE: Record<string, string> = {
    attach: "Attach",
    mode: "Mode & posture",
    effort: "Effort",
    brain: "Model",
    persona: "Persona",
    context: "Context",
    customize: "Composer controls",
    voice: "Voice engines",
    ...Object.fromEntries(runtimeControls.map((c) => [c.id, c.label])),
  };

  const closeMore = () => setMoreOpen(false);

  return (
    <>
      {/* The stand-down wrapper. It gives up exactly `--dp-kb` of layout
          height, which is what stops the composer following the keyboard: the
          shell shrinks by that much to sit above it (see App.tsx), so a box
          that shrinks by the same amount stays physically PUT — it ends up in
          the band the keyboard now covers, and the room it vacated goes to the
          transcript, which is where the question being answered actually is.
          The overhang is drawn, not clipped: the shell's `overflow: hidden`
          clips at its PADDING box, and that band IS the padding. `--dp-kb` is
          0px whenever no keyboard is up, and on desktop always, so this is a
          no-op everywhere else. */}
      <div
        style={
          deferred && deferHeight
            ? { height: `max(0px, calc(${deferHeight}px - var(--dp-kb, 0px)))` }
            : undefined
        }
      >
    <div ref={deferBoxRef} className="border-t border-line bg-surface/80 px-4 py-3">
      {/* The inner column, not the bar: the boot entrance moves the composer's
          CONTENTS and leaves its border and fill where they are - see SHELL
          ENTRANCE in index.css. */}
      <div data-shell-piece="composer" className="mx-auto w-full max-w-[860px]">
      <QueuedNotices queued={queued} pending={pending} />
      {unavailable && (
        <ProviderUnavailableNotice
          message={unavailable.message}
          switchable={switchable}
          onSwitch={switchProvider}
        />
      )}

      <div
        className={cn(
          "relative rounded-lg border border-line bg-panel-2 transition-colors",
          // The focus frame belongs to the WHOLE composer, not the text box
          // inside it. The global `:focus-visible` ring (index.css) drew a
          // rectangle around the contenteditable alone, which read as a second,
          // smaller field floating inside the real one — worst on mobile, where
          // the toolbar and attachment strip sat visibly OUTSIDE the lit border.
          // `.cm-prose .ProseMirror` opts out of that ring; this is what
          // replaces it.
          "focus-within:border-accent-line focus-within:ring-1 focus-within:ring-accent-line",
          // Carrying an attachment lifts the fill a rung so the box reads as
          // holding something — the accent frame above still wins the border.
          (attachments.length > 0 || uploading > 0) && "bg-elevated",
          // Lit from the moment a file enters the WINDOW, not just this box:
          // the target has to be findable before you're on top of it.
          drop.fileDragActive && "border-accent-line ring-1 ring-accent-line",
          drop.over && "border-accent ring-2 ring-accent-line",
        )}
        {...drop.target}
      >
        {/* The `/` menu. Inside the shell because that's the `relative` box it
            anchors to, and above everything else in it so a drop overlay can't
            paint over the list. */}
        {slash.query !== null && (
          <SlashMenu
            commands={slash.matches}
            active={slash.active}
            onHover={slash.setActive}
            onPick={(cmd) => slash.pickCommand(cmd.name)}
            builtinsKnown={slash.builtinsKnown}
          />
        )}
        {drop.promise && <DropOverlay intent={drop.promise} armed={drop.over !== null} />}
        <AttachmentStrip
          chatId={chat.id}
          attachments={attachments}
          uploading={uploading}
          onEdit={setEditing}
          onRemove={files.removeAttachment}
        />
        <ComposerErrors error={error} dictation={dictation} persona={persona} />

        {deferred && <StandDownRow reclaimHint={reclaimHint} onTap={onStubTap} />}
        {/* editor */}
        <div className={cn("cm-prose px-3 py-2.5", deferred && "hidden")}>
          <EditorContent editor={editor} />
          {/* Live transcript. Only the interim guess lives here — finalized
              phrases have already been inserted into the editor above — so this
              strip shows the words still in flight and nothing else. It sits
              outside the editor because TipTap owns that DOM; rendering into it
              would fight ProseMirror for the same nodes. */}
          {dictation.listening && (
            <div className="mt-1.5 flex items-center gap-2 text-xs text-muted">
              <span
                aria-hidden
                className="size-1.5 shrink-0 animate-pulse rounded-full bg-danger"
              />
              <span className="min-w-0 flex-1 truncate italic">
                {dictation.interim || "Listening…"}
              </span>
            </div>
          )}
        </div>
        {/* Screen readers get the transcript as it settles, not on every keystroke
            of interim churn. */}
        <span className="sr-only" role="status" aria-live="polite">
          {dictation.listening ? "Dictating" : ""}
        </span>

        {/* toolbar — flex-nowrap + non-shrinking children so an over-wide full
            layout genuinely overflows (which `measure` detects and collapses to
            icons); overflow-hidden guarantees it never spills past the rounded
            border even during the brief debounce window. */}
        <div
          ref={toolbarRef}
          className="flex flex-nowrap items-center gap-1.5 overflow-hidden border-t border-line-soft px-2 py-2 [&>*]:shrink-0"
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              const picked = Array.from(e.target.files ?? []);
              if (picked.length) files.addFiles(picked);
              e.target.value = "";
            }}
          />
          {/* Attach: an image (uploaded, sent with the message) or a file PATH
              (inserted as text). They're split because the OS dialog can only
              ever return an image's CONTENT — never a path — so a path has to
              come from the server-backed picker instead.

              Icon-only at every width: there is no value to display, so a
              labelled form would just be a wider paperclip. */}
          {sizes.attach !== "off" && (
          <Popover
            align="start"
            width={210}
            className="p-1"
            trigger={({ open, toggle }) => (
              <IconButton size={phone ? "md" : "sm"} tip="Attach" active={open} onClick={toggle}>
                <Paperclip />
              </IconButton>
            )}
          >
            {(close) => attachRows(close, !phone)}
          </Popover>
          )}

          {/* Dictation. One control, two gestures: tap to latch the mic on, or
              press and hold to talk only while held (as does holding the
              push-to-talk key anywhere). `onPointerDown` rather than `onClick`
              is what makes the
              hold gesture possible at all — and it starts capturing on the way
              down, so holding doesn't clip the first word.

              This is also why Dictate is the LAST control the row gives up when
              it runs out of width: press-and-hold cannot survive a menu that
              closes on selection, so the menu's copy of it is a plain toggle and
              the gesture only exists here. */}
          {sizes.dictate !== "off" && (
          <IconButton
            size={phone ? "md" : "sm"}
            tip={
              dictation.unavailable
                ? "Dictation unavailable"
                : dictation.listening
                  ? "Stop dictating (or release)"
                  : `Dictate — tap to toggle, hold to talk (${PTT_LABEL})`
            }
            aria-pressed={dictation.listening}
            disabled={!!dictation.unavailable}
            active={dictation.listening}
            onPointerDown={(e) => {
              // Keep the caret in the message box; a focus jump to the button
              // would land the dictated text nowhere.
              e.preventDefault();
              dictation.pressStart();
            }}
            onPointerUp={dictation.pressEnd}
            onPointerCancel={dictation.pressEnd}
            onPointerLeave={dictation.pressEnd}
            className={cn(dictation.listening && "text-danger")}
          >
            <Mic className={cn(dictation.listening && "animate-pulse")} />
          </IconButton>
          )}

          {/* Mode AND posture — one control over one field (see ModeControl). */}
          {sizes.mode !== "off" && (
            <ModeControl
              modes={modes}
              value={modeId}
              onChange={setMode}
              size={sizes.mode as "lg" | "md" | "sm"}
              inherit={modeInherit}
            />
          )}

          {sizes.effort !== "off" && (
            <>
              <Select
                options={effortOptions}
                value={effort}
                onChange={setEffort}
                inherit={effortInherit}
                leftIcon={<EffortGauge effort={effort} />}
                label="effort"
                width={196}
                size={sizes.effort as "lg" | "md" | "sm"}
                touch={phone}
              />

              {/* Only shown when the level that RAN differs from the one picked — an
                  agent pinning its own, or a model silently downgrading it. Silent
                  otherwise, so the row stays quiet in the normal case. Dropped
                  once effort itself is down to an icon: it is a disclosure, and a
                  row this cramped has no width to spend on one. */}
              {sizes.effort === "lg" && effectiveEffort && effectiveEffort !== effort && (
                <EffortChip effort={effectiveEffort} label="running at" />
              )}
            </>
          )}

          {/* model / agent — the session "brain": a custom agent's name when one
              is picked (secondary state), otherwise the active model label so it
              never misleadingly reads "No agent" while a model is running. */}
          {sizes.brain !== "off" && (
          <Popover
            align="start"
            width={210}
            className="p-1"
            trigger={({ open, toggle }) => {
              const onClick = () => {
                if (!open) {
                  setBrainProvider(null);
                  // Re-read on open: whether an account is logged in is a fact
                  // about a directory, and it changes when someone runs a login.
                  void useSubscriptions.getState().load();
                }
                toggle();
              };
              const btn = (
                <button
                  onClick={onClick}
                  aria-expanded={open}
                  aria-label={currentAgent ? "Agent" : "Model"}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-md border text-sm " +
                      "font-medium transition-colors [&_svg]:size-3.5",
                    phone ? "h-8" : "h-6",
                    sizes.brain === "sm" ? "justify-center px-1.5" : "px-2",
                    // Violet, not amber: a custom agent is machine chrome, and
                    // amber in this row means "live / yours" (see ui/Chip).
                    currentAgent
                      ? "border-accent-2-line bg-accent-2-ghost text-accent-2-hi hover:border-accent-2-line"
                      : "border-line bg-panel-2 text-secondary hover:border-line-strong hover:text-primary",
                    open && !currentAgent && "border-line-strong text-primary",
                  )}
                >
                  <span className={currentAgent ? "text-accent-2-hi" : "text-muted"}>
                    {currentAgent ? <Bot /> : <Cpu />}
                  </span>
                  {sizes.brain !== "sm" && (
                    <>
                      {/* A model id is long and an agent name can be longer, so
                          `md` gives the name half the room `lg` does rather than
                          dropping it — a truncated name still says which. */}
                      <span
                        className={cn(
                          "truncate",
                          sizes.brain === "md" ? "max-w-[68px]" : "max-w-[120px]",
                        )}
                      >
                        {currentAgent ? currentAgent.name : modelLabelOf(model)}
                      </span>
                      {sizes.brain === "lg" && <ChevronsUpDown className="ml-auto text-faint" />}
                    </>
                  )}
                </button>
              );
              return sizes.brain === "lg" ? (
                btn
              ) : (
                <Tooltip
                  label={
                    currentAgent
                      ? `Agent — ${currentAgent.name}`
                      : `Model — ${modelLabelOf(model)}`
                  }
                >
                  {btn}
                </Tooltip>
              );
            }}
          >
            {(close) => <div className="flex flex-col">{brainRows(close, !phone)}</div>}
          </Popover>
          )}

          {/* Persona sits beside the brain because it is the same kind of
              choice — who is answering — and its icon borrows the agent's violet
              when one is set. Off is the normal case, so off is just the icon. */}
          {sizes.persona !== "off" && (
          <Popover
            align="start"
            width={240}
            className="p-1"
            trigger={({ open, toggle }) => {
              const onClick = () => {
                if (!open) void persona.refresh();
                toggle();
              };
              // Colour on the svg, not the button: `cn` doesn't resolve class
              // conflicts, so a text colour beside the primitive's own is a coin
              // toss on Tailwind's emit order.
              const icon = <Drama className={cn(persona.label && "text-accent-2-hi")} />;
              return sizes.persona === "md" && persona.label ? (
                <Tooltip label={`Persona — ${persona.label}`}>
                  <Button
                    variant="subtle"
                    size={phone ? "md" : "sm"}
                    leftIcon={icon}
                    aria-expanded={open}
                    aria-label={`Persona: ${persona.label}`}
                    onClick={onClick}
                  >
                    <span className="max-w-[96px] truncate">{persona.label}</span>
                  </Button>
                </Tooltip>
              ) : (
                <IconButton
                  size={phone ? "md" : "sm"}
                  tip={persona.label ? `Persona — ${persona.label}` : "Persona — off"}
                  active={open}
                  aria-expanded={open}
                  onClick={onClick}
                >
                  {icon}
                </IconButton>
              );
            }}
          >
            {(close) => <PersonaRows picker={persona} close={close} dense={!phone} />}
          </Popover>
          )}

          {/* Plugin controls, after the built-ins and before the options menu.
              Each is an icon the ladder sized like any other (`sm` or `off`);
              what the icon IS is the plugin's `render`. */}
          {runtimeControls.map(
            (c) =>
              sizes[c.id] !== "off" && (
                <PluginSlot
                  key={c.id}
                  pluginId={c.owner ?? c.id}
                  slot={`${c.label} control`}
                  resetKey={chat.id}
                  render={c.render}
                  args={["sm"]}
                />
              ),
          )}

          <div className="ml-auto flex items-center gap-2">
            {/* The options menu, and the one control that is never optional: it
                holds every control at every width, so it is both the way back
                from a toolbar you've emptied and the home of whatever the row
                couldn't fit. Same content either way — a sheet on touch, a
                popover on a pointer. */}
            {phone ? (
              <IconButton
                size="md"
                tip="Composer options"
                active={moreOpen}
                onClick={() => {
                  setMoreView("root");
                  setMoreOpen(true);
                }}
              >
                <SlidersHorizontal />
              </IconButton>
            ) : (
              <Popover
                align="end"
                width={280}
                className="p-1"
                trigger={({ open, toggle }) => (
                  <IconButton
                    tip={
                      evicted
                        ? `Composer options — ${evicted} won't fit`
                        : "Composer options"
                    }
                    active={open}
                    onClick={() => {
                      // Always reopen on the root list; a menu that remembers it
                      // was left three levels deep is a menu you have to escape.
                      setMoreView("root");
                      toggle();
                    }}
                  >
                    <Settings2 />
                  </IconButton>
                )}
              >
                {(close) => (
                  <>
                    {moreView !== "root" && (
                      <ConfigBackRow
                        title={CONFIG_TITLE[moreView] ?? ""}
                        dense
                        onBack={() => setMoreView("root")}
                      />
                    )}
                    {configSurface(close, true)}
                  </>
                )}
              </Popover>
            )}
            {sizes.context !== "off" && (
              <ContextMeter
                chatId={chat.id}
                model={model}
                size={sizes.context as "md" | "sm"}
                touch={phone}
              />
            )}
            {/* Stop the live turn — interrupts the running query server-side.
                Shown only mid-run, right beside Send so it's where the eye is. */}
            {running && (
              <Button
                type="button"
                variant="danger"
                size="md"
                circle={phone}
                leftIcon={<Square />}
                onClick={() => actions.interrupt(chat.id)}
                title="Stop the current turn"
                aria-label={phone ? "Stop the current turn" : undefined}
              >
                {phone ? null : "Stop"}
              </Button>
            )}
            {/* Gate by look, not the native `disabled` attribute: a disabled
                button swallows the click that lands in the same frame as the last
                keystroke (React commits `canSend` a tick later), which is why
                clicking Send used to no-op while ⌘↵ — which bypasses the button —
                worked. `submit` reads the live editor text and self-guards, so the
                click now always takes the exact same path as the shortcut. */}
            {/* Mid-turn the button is no longer just "Send": it names which of
                the three things it will do, because the default is settable and a
                button that said Send while quietly interrupting would be a trap.
                Idle it goes back to Send — none of the modes mean anything to a
                chat with no turn to act on. */}
            <Button
              type="button"
              variant="primary"
              size="md"
              // The bug this whole layout exists for: at 390px the labelled
              // button was the last thing in an `overflow-hidden` row, so "Send"
              // as a word was clipped off the right edge and the primary action
              // was unreachable on every phone.
              circle={phone}
              rightIcon={running ? SEND_MODE_ICON[appSendMode] : <ArrowUp />}
              onClick={() => submit()}
              aria-disabled={!canSend}
              title={
                running
                  ? [SEND_MODE_LABEL[appSendMode], sendModeKeyHint(appSendMode, undefined, keybinds)]
                      .filter(Boolean)
                      .join(" — ")
                  : undefined
              }
              aria-label={phone ? (running ? SEND_MODE_LABEL[appSendMode] : "Send") : undefined}
              className={cn(!canSend && "opacity-45")}
            >
              {phone ? null : running ? SEND_MODE_LABEL[appSendMode] : "Send"}
            </Button>
            {running && (
              <SendModeMenu
                appDefault={appSendMode}
                onSend={submit}
                onPinDefault={pinSendMode}
                phone={phone}
              />
            )}
          </div>
        </div>
      </div>

      </div>

      {/* The same options surface as the pointer popover, as a bottom `Drawer`:
          a thumb-sized target list at the bottom of the screen beats a floating
          menu, and it's the same shape as the nav's More sheet. The CONTENT is
          `configSurface` either way, so the two can't drift. */}
      {phone && (
        <Drawer
          open={moreOpen}
          enabled
          onClose={closeMore}
          side="bottom"
          label="Composer options"
          className="max-h-[76dvh] flex-col overflow-hidden rounded-t-lg border-t border-line-strong bg-overlay/98 backdrop-blur-md"
        >
          {/* `min-h-0`: a flex child's default `min-height: auto` is its content,
              so without it the list refuses to shrink under the sheet's `max-h`
              and scrolls the page instead of itself. */}
          <div className="cm-scroll min-h-0 w-full overflow-y-auto p-1.5 pb-[calc(var(--dp-bottom-nav-space)+0.375rem)]">
            {moreView !== "root" && (
              <ConfigBackRow
                title={CONFIG_TITLE[moreView] ?? ""}
                dense={false}
                onBack={() => setMoreView("root")}
              />
            )}
            {configSurface(closeMore, false)}
          </div>
        </Drawer>
      )}

      <PersonaConfigureDialog picker={persona} />

      {editing && editingSrc && (
        <Suspense fallback={null}>
          <ImageAnnotator
            key={editing.id}
            chatId={chat.id}
            src={editingSrc}
            alt={editing.alt}
            onCancel={() => setEditing(null)}
            onApply={(next) => files.applyEdit(editing, next)}
          />
        </Suspense>
      )}
    </div>
      </div>
    </>
  );
}
