import type { Chat } from "@dispatch/shared";
import { actions } from "../../../lib/actions.js";
import { api } from "../../../lib/api.js";
import { clearDraft } from "../../../lib/composerDrafts.js";
import { DEFAULT_SEND_MODE, type SendMode } from "../../../lib/sendMode.js";
import { useSettings } from "../../../stores/settings.js";
import type { ComposerAttachments } from "./useComposerAttachments.js";
import type { ComposerEditor } from "./useComposerEditor.js";
import type { SlashMenuState } from "./useSlashMenu.js";

/** The app-wide send mode, and changing it from the menu beside Send. */
export function useDefaultSendMode(setError: (error: string | null) => void) {
  // What Ctrl/⌘↵ and the Send button DO to a turn in flight. App-wide, pinned
  // from the dropup beside Send (there is no Settings row for it).
  const appSendMode = useSettings((s) => s.app.defaultSendMode) ?? DEFAULT_SEND_MODE;
  const applySettings = useSettings((s) => s.apply);
  const pinDefaultSendMode = useSettings((s) => s.setDefaultSendMode);

  /**
   * Pin what Ctrl/⌘↵ and the Send button do from now on.
   *
   * Applied to the local store BEFORE the request, off the response body, so the
   * menu's check mark and the button's label move under the pointer instead of
   * after a round trip. The endpoint returns the saved settings, so a rejected
   * write is corrected by the same `apply` rather than left lying.
   */
  const pinSendMode = (mode: SendMode) => {
    const was = appSendMode;
    pinDefaultSendMode(mode);
    api.settings
      .setSendMode(mode)
      // The endpoint returns the whole saved settings, so the authoritative body
      // replaces the guess rather than sitting beside it.
      .then((saved) => applySettings(saved))
      .catch((err) => {
        pinDefaultSendMode(was);
        setError(err instanceof Error ? err.message : String(err));
      });
  };

  return { appSendMode, pinSendMode };
}

/** Sending what is in the box, and emptying it. */
export function useSubmit({
  chat,
  box,
  files,
  slash,
  appSendMode,
  unavailable,
  setError,
}: {
  chat: Chat;
  box: ComposerEditor;
  files: ComposerAttachments;
  slash: SlashMenuState;
  appSendMode: SendMode;
  /** The chat's provider cannot run. */
  unavailable: boolean;
  setError: (error: string | null) => void;
}) {
  const { editor, dictation, setIsEmpty, submitRef } = box;
  const { attachments, uploading } = files;

  /**
   * Send what's in the box.
   *
   * `mode` is which of the three mid-turn behaviours to use, defaulting to the
   * app's pin — so the button, Ctrl/⌘↵ and a dropup row all arrive here and
   * differ only in that argument. It is passed through unconditionally: the
   * server ignores it unless a turn is actually live, which keeps the "is
   * anything running" judgement in the one place that cannot be stale by the time
   * the message lands.
   */
  const submit = (mode: SendMode = appSendMode) => {
    // Serialize with single-newline separators: paragraph breaks join with "\n"
    // (not the default "\n\n", which doubled every newline) and hard breaks — which
    // getText otherwise drops entirely — also become "\n".
    const text =
      editor
        ?.getText({ blockSeparator: "\n", textSerializers: { hardBreak: () => "\n" } })
        .trim() ?? "";
    if ((!text && attachments.length === 0) || uploading > 0) return;
    // Here, not just on the button: Send is only aria-disabled (it stays
    // clickable) and Ctrl/⌘↵ lands here too. Past this line the editor, draft
    // and attachments are cleared, so a turn the server is about to refuse
    // would cost the draft the banner promises to keep.
    if (unavailable) return;

    actions.sendMessage(chat.id, {
      text: text || undefined,
      images: attachments.length ? attachments : undefined,
      effort: chat.effort,
      sendMode: mode,
      // Drawn in the transcript at once, since the box clears right below and
      // the real row can be seconds away on a chat whose session is asleep.
      ghost: true,
    });

    // Sending ends the dictation that composed it — otherwise the tail of the
    // sentence you just sent lands at the top of the next message.
    dictation.stop();
    slash.close();
    editor?.commands.clearContent();
    clearDraft(chat.id);
    files.clear();
    setIsEmpty(true);
    setError(null);
  };
  submitRef.current = submit;

  return submit;
}
