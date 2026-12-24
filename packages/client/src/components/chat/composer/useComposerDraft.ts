import { useEffect, useState } from "react";
import { loadDraft } from "../../../lib/composerDrafts.js";
import { usePendingSends } from "../../../stores/pendingSends.js";
import type { ComposerAttachments } from "./useComposerAttachments.js";
import type { ComposerEditor } from "./useComposerEditor.js";

/**
 * True when the caret already sits in some other text field — a rename box, a
 * dialog, the command palette. Opening a chat auto-focuses the composer, and
 * that must never yank the cursor out from under someone mid-typing.
 */
function typingElsewhere(editorDom: Element): boolean {
  const el = document.activeElement;
  if (!el || el === document.body || editorDom.contains(el)) return false;
  return (
    (el as HTMLElement).isContentEditable ||
    el.tagName === "INPUT" ||
    el.tagName === "TEXTAREA" ||
    el.tagName === "SELECT"
  );
}

/** What puts an unsent message back in the box: opening its chat, or a send that failed. */
export function useComposerDraft({
  chatId,
  box,
  files,
  setError,
}: {
  chatId: string;
  box: ComposerEditor;
  files: ComposerAttachments;
  setError: (error: string | null) => void;
}) {
  const { editor, dictation, syncText, attachmentsRef, insertRichRef } = box;
  const { putAttachments } = files;
  // Counts the chats opened, so opening one is something the effect below can follow.
  const [opened, setOpened] = useState(0);

  // Reset the composer when switching chats — but rehydrate the incoming chat's
  // unsent draft (text AND attachments) instead of clearing, so neither a
  // half-typed message nor a pasted screenshot is lost.
  useEffect(() => {
    if (!editor) return;
    // A mic left open across a switch would type into the chat you just left.
    dictation.stop();
    const saved = loadDraft(chatId);
    // `preserveWhitespace: "full"`, because the default DOM parse eats a
    // TRAILING space — and a draft holding a picked `/command ` depends on that
    // space: without it, restoring the draft and typing the first argument
    // character produces `/commandx`. Faithful either way; a draft should come
    // back as the text that was saved.
    editor.commands.setContent(saved.html, false, { preserveWhitespace: "full" });
    files.load(saved.images);
    setError(null);
    syncText(editor);
    setOpened((n) => n + 1);
  }, [chatId, editor, dictation.stop]);

  // Land the caret in the composer so an opened chat — brand new, picked from
  // the sidebar, or jumped to from the palette — is typeable immediately. Every
  // open path ends at a `chat.id` change above (or a remount coming back from the
  // git/memory views), so this one effect covers them all.
  //
  // An effect of its own, because a box standing down for a question is
  // `display: none` and cannot take focus. The draft loaded above is what brings
  // it back, one render later. Asking for the frame up there raced that render, and
  // a chat with a question open and a draft waiting often opened with no caret.
  // `opened` changes in the same render that shows the box.
  useEffect(() => {
    if (!opened || !editor) return;
    // NOT on touch, where "typeable immediately" is the wrong default:
    // you open a chat to READ it, and a caret landing in the composer either
    // throws the keyboard over half the transcript or — because iOS refuses a
    // programmatic focus that no gesture asked for — raises no keyboard at all
    // while still firing `focusin`, which stood the bottom nav down and left it
    // down until the next tap elsewhere. Tapping the composer still focuses it.
    if (matchMedia("(pointer: coarse)").matches) return;

    // Deferred a frame so the focus lands after the click that opened the chat has
    // settled. "end" is the end of the restored draft.
    const raf = requestAnimationFrame(() => {
      if (editor.isDestroyed || typingElsewhere(editor.view.dom)) return;
      editor.commands.focus("end");
    });
    return () => cancelAnimationFrame(raf);
  }, [opened, editor]);

  // A failed send's "Edit" hands its text and attachments back here. Appended
  // below whatever is already typed rather than replacing it: the user may have
  // started the next message while the failed one sat in the transcript.
  const restore = usePendingSends((s) => (s.restore?.chatId === chatId ? s.restore : null));
  useEffect(() => {
    if (!restore || !editor) return;
    usePendingSends.getState().clearRestore(restore.nonce);
    // Also when only files come back: Edit was pressed to go on writing.
    editor.commands.focus("end");
    if (restore.text) {
      insertRichRef.current(editor.isEmpty ? restore.text : `\n${restore.text}`);
    }
    if (restore.images?.length) putAttachments([...attachmentsRef.current, ...restore.images]);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `putAttachments` is re-created each render; the restore is the only trigger
  }, [restore, editor]);
}
