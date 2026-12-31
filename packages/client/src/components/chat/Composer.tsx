import { EditorContent } from "@tiptap/react";
import { Suspense, lazy, useRef, useState } from "react";
import type { Chat, AgentConfig, ModeConfig } from "@dispatch/shared";
import { SlashMenu } from "./SlashMenu.js";
import { cn } from "../../lib/cn.js";
import { useKeybindMap } from "../../stores/keybinds.js";
import { useChats } from "../../stores/chats.js";
import { useLayoutMode } from "../../stores/layout.js";
import { useComposerPrefs, useComposerRegistry } from "../../lib/composerPrefs.js";
import { usePersonaPicker, PersonaConfigureDialog } from "./PersonaControl.js";
import { modeLabel } from "./ModeControl.js";
import { AttachmentStrip } from "./composer/AttachmentStrip.js";
import { ComposerErrors } from "./composer/ComposerErrors.js";
import { ProviderUnavailableNotice, QueuedNotices } from "./composer/ComposerNotices.js";
import { WakeNotices } from "./composer/WakeNotices.js";
import { DropOverlay } from "./composer/DropOverlay.js";
import { StandDownRow } from "./composer/StandDownRow.js";
import type { OptionsMenuProps } from "./composer/options/OptionsMenu.js";
import { OptionsSheet } from "./composer/options/OptionsSheet.js";
import { useOptionsMenu } from "./composer/options/useOptionsMenu.js";
import { ComposerToolbar } from "./composer/toolbar/ComposerToolbar.js";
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
    effort,
    modeId,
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
  const { editor, dictation, isEmpty, isBlank } = box;
  const files = useComposerAttachments({ chatId: chat.id, box, setError });
  const { attachments, uploading, editing, editingSrc, setEditing } = files;
  const drop = useComposerDrop({ box, files, setError });
  const pickAndInsertPaths = useFilePathPicker(chat, box.insertPaths);
  useComposerDraft({
    chatId: chat.id,
    box,
    files,
    setError,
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
  const canSend = (!isBlank || attachments.length > 0) && uploading === 0 && !unavailable;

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
      <WakeNotices chatId={chat.id} />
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

        <ComposerToolbar
          toolbarRef={toolbarRef}
          fileInputRef={fileInputRef}
          sizes={sizes}
          options={options}
          send={{
            chatId: chat.id,
            running,
            phone,
            canSend,
            submit,
            appSendMode,
            pinSendMode,
            keybinds,
          }}
          addFiles={files.addFiles}
        />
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
