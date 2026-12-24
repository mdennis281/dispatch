import { EditorContent } from "@tiptap/react";
import { Suspense, lazy, useRef, useState } from "react";
import {
  Paperclip,
  ArrowUp,
  Bot,
  SlidersHorizontal,
  Settings2,
  Cpu,
  ChevronsUpDown,
  Square,
  Mic,
  Drama,
} from "lucide-react";
import type { Chat, AgentConfig, ModeConfig } from "@dispatch/shared";
import { PTT_LABEL } from "../../lib/useDictation.js";
import { SlashMenu } from "./SlashMenu.js";
import { IconButton } from "../ui/IconButton.js";
import { Button } from "../ui/Button.js";
import { Select } from "../ui/Select.js";
import { EffortGauge } from "../ui/EffortGauge.js";
import { Tooltip } from "../ui/Tooltip.js";
import { Popover } from "../ui/Popover.js";
import { cn } from "../../lib/cn.js";
import { SEND_MODE_LABEL, sendModeKeyHint } from "../../lib/sendMode.js";
import { SendModeMenu, SEND_MODE_ICON } from "./SendModeMenu.js";
import { useKeybindMap } from "../../stores/keybinds.js";
import { useChats } from "../../stores/chats.js";
import { useSubscriptions } from "../../stores/subscriptions.js";
import { useLayoutMode } from "../../stores/layout.js";
import { actions } from "../../lib/actions.js";
import { useComposerPrefs, useComposerRegistry } from "../../lib/composerPrefs.js";
import { PluginSlot } from "../../plugins/PluginSlot.js";
import { EffortChip } from "../agents/runVisuals.js";
import { ContextMeter } from "./ContextMeter.js";
import { usePersonaPicker, PersonaRows, PersonaConfigureDialog } from "./PersonaControl.js";
import { ModeControl, modeLabel } from "./ModeControl.js";
import { AttachmentStrip } from "./composer/AttachmentStrip.js";
import { ComposerErrors } from "./composer/ComposerErrors.js";
import { ProviderUnavailableNotice, QueuedNotices } from "./composer/ComposerNotices.js";
import { DropOverlay } from "./composer/DropOverlay.js";
import { StandDownRow } from "./composer/StandDownRow.js";
import { BrainRows } from "./composer/options/BrainRows.js";
import { OptionsMenu, type OptionsMenuProps } from "./composer/options/OptionsMenu.js";
import { OptionsSheet } from "./composer/options/OptionsSheet.js";
import { attachRows } from "./composer/options/rows.js";
import { useOptionsMenu } from "./composer/options/useOptionsMenu.js";
import { useChatConfig } from "./composer/useChatConfig.js";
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

export interface ComposerProps {
  chat: Chat;
  agents: AgentConfig[];
  modes: ModeConfig[];
}

/** The chat composer: TipTap input + attachments + effort/mode/agent + send/steer. */
export function Composer({ chat, agents, modes }: ComposerProps) {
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
  const config = useChatConfig(chat, agents, modes);
  const {
    unavailable,
    switchable,
    switchProvider,
    model,
    modelLabelOf,
    effort,
    effectiveEffort,
    effortOptions,
    effortInherit,
    setEffort,
    modeId,
    modeInherit,
    setMode,
    currentAgent,
  } = config;
  // Which chat-config controls this browser draws. Hiding one never changes the
  // chat — the mode/effort/model still apply — it just stops competing for the
  // toolbar's width (see lib/composerPrefs).
  const visible = useComposerPrefs((s) => s.visible);
  // Plugin controls (host.slots.composerControl). Subscribed so a plugin that
  // activates after this composer mounted appears without a remount, and so
  // the options menu's `allControls()` — which reads the same registry — is re-run.
  const runtimeControls = useComposerRegistry((s) => s.runtime);
  // Phone still matters, but only for TOUCH now: taller boxes, roomier menu
  // rows, a circular Send. Which controls the row carries is decided by the
  // same measurement at every width — a phone simply ends up with icons,
  // because icons are what fits.
  const phone = useLayoutMode() === "sm";
  const menu = useOptionsMenu();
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
    onChatSwitch: config.reseedModel,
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

  const options: OptionsMenuProps = {
    chat,
    modes,
    config,
    persona,
    dictation,
    menu,
    visible,
    evicted,
    runtimeControls,
    onUpload: () => fileInputRef.current?.click(),
    onInsertPath: () => void pickAndInsertPaths(),
  };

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
            {(close) =>
              attachRows({
                onUpload: options.onUpload,
                onInsertPath: options.onInsertPath,
                close,
                dense: !phone,
              })
            }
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
                  menu.setBrainProvider(null);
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
            {(close) => (
              <div className="flex flex-col">
                <BrainRows
                  config={config}
                  drilled={menu.brainProvider}
                  onDrill={menu.setBrainProvider}
                  close={close}
                  dense={!phone}
                />
              </div>
            )}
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
                active={menu.moreOpen}
                onClick={() => {
                  menu.setMoreView("root");
                  menu.setMoreOpen(true);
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
                      menu.setMoreView("root");
                      toggle();
                    }}
                  >
                    <Settings2 />
                  </IconButton>
                )}
              >
                {(close) => <OptionsMenu {...options} close={close} dense />}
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

      {phone && <OptionsSheet {...options} />}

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
