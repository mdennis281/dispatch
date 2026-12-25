/**
 * The text box: TipTap, everything that puts text into it, and dictation.
 *
 * TipTap's handlers are configured once and keep the closures they were born with, so
 * whatever they need from a later render they reach through a ref. The refs are made here
 * because the editor is what reads them. The ones this hook returns belong to code that
 * runs after it (sending, attachments, the drop target, the slash menu), and that code
 * assigns them on every render.
 */
import { useCallback, useRef, useState } from "react";
import { useEditor, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import type { ImageRef } from "@dispatch/shared";
import { saveDraft } from "../../../lib/composerDrafts.js";
import {
  messageText,
  pathsText,
  richPasteToText,
  spokenText,
  textToContent,
} from "../../../lib/composerText.js";
import { filesFrom } from "../../../lib/dropFiles.js";
import { sendModeFromKey, type SendMode } from "../../../lib/sendMode.js";
import { composerPlaceholder } from "../../../lib/submitHint.js";
import { useDictation } from "../../../lib/useDictation.js";
import { currentKeybinds, type useKeybindMap } from "../../../stores/keybinds.js";

export type ComposerEditor = ReturnType<typeof useComposerEditor>;

export function useComposerEditor({
  chatId,
  running,
  appSendMode,
  keybinds,
}: {
  chatId: string;
  running: boolean;
  appSendMode: SendMode;
  keybinds: ReturnType<typeof useKeybindMap>;
}) {
  const [isEmpty, setIsEmpty] = useState(true);
  // Nothing but spaces and line breaks. Still a draft, so `isEmpty` is false, but not
  // a message: sending refuses it, so the Send button must not offer it.
  const [isBlank, setIsBlank] = useState(true);
  /** Call after changing the text without an update event (`onUpdate` covers the rest). */
  const syncText = (from: Editor) => {
    setIsEmpty(from.isEmpty);
    setIsBlank(!messageText(from));
  };
  // Latest submit/upload closures, so the (once-configured) TipTap key/paste
  // handlers always call through to fresh state.
  const submitRef = useRef<(mode?: SendMode) => void>(() => {});
  const addFilesRef = useRef<(files: File[]) => void>(() => {});
  // Drop handling (images → upload, everything else → a path), reached through a
  // ref for the same reason: TipTap's handler is configured once.
  const handleDropRef = useRef<(dt: DataTransfer | null) => boolean>(() => false);
  // Insert already-converted rich-paste text (markdown links + newlines) as literal
  // text — no HTML re-parsing, so `[label](url)` and `&`/`<` stay verbatim.
  const insertRichRef = useRef<(text: string) => void>(() => {});
  // Dictated text, reached through a ref because the mic is wired up before the
  // editor exists — see the `useDictation` call just below.
  const insertSpokenRef = useRef<(text: string) => void>(() => {});
  // The `/` menu, reached from TipTap's once-configured handlers for the same
  // reason as the others. `keys` returns true when the menu consumed the event,
  // which is what stops Enter from sending the half-typed command name.
  const slashKeyRef = useRef<(event: KeyboardEvent) => boolean>(() => false);
  const slashTextRef = useRef<(text: string) => void>(() => {});
  // The once-configured `onUpdate` closure can't see the current `chat.id`, so it
  // reads it through this ref (kept in sync every render) to key the saved draft.
  const chatIdRef = useRef(chatId);
  chatIdRef.current = chatId;
  // Mirror of the attachments for the same reason, and so an in-flight upload can
  // append to the list it actually observed rather than a stale render's copy.
  const attachmentsRef = useRef<ImageRef[]>([]);

  // Declared ahead of the editor, so the insertion callback goes through a ref like
  // the others. `useComposerDraft` closes the mic on a chat switch.
  const dictation = useDictation(
    useCallback((text: string) => insertSpokenRef.current(text), []),
  );

  // TipTap's `handleKeyDown` is configured ONCE, so the send-mode chords read
  // both of their inputs through refs — the same arrangement as `submitRef` and
  // the slash menu just above.
  const runningRef = useRef(running);
  runningRef.current = running;
  const appSendModeRef = useRef(appSendMode);
  appSendModeRef.current = appSendMode;
  // Which chords send is the user's (Settings → Keyboard), and can change under
  // a mounted editor — so it is read through a ref like the two above.
  const keybindsRef = useRef(keybinds);
  keybindsRef.current = keybinds;

  const editor = useEditor({
    extensions: [
      StarterKit.configure({ heading: false }),
      // A function, not a string: TipTap re-asks on every render of the empty
      // doc, so rebinding Send in Settings re-labels an editor that was already
      // configured. A string would keep naming the chord it was born with.
      Placeholder.configure({
        placeholder: () => composerPlaceholder(currentKeybinds()["composer.send"]),
      }),
    ],
    content: "",
    // The composer is plain text: what you type is what you send, verbatim. Input
    // rules ("1. " → list, "# " → heading, "**x**" → bold) and paste rules would
    // silently rewrite typed markdown into rich nodes that `getText` then strips —
    // so we turn both off and let the message renderer interpret the markdown after
    // send instead.
    enableInputRules: false,
    enablePasteRules: false,
    onUpdate: ({ editor }) => {
      syncText(editor);
      slashTextRef.current(editor.getText());
      // Persist the live draft so it survives a chat switch, an unmount, and a
      // reload. Attachments ride along: a text-only edit must not drop them.
      saveDraft(chatIdRef.current, {
        html: editor.isEmpty ? "" : editor.getHTML(),
        images: attachmentsRef.current,
      });
    },
    editorProps: {
      attributes: { class: "cm-scroll max-h-52 overflow-y-auto" },
      handleKeyDown: (_view, event) => {
        // The menu gets first refusal on the navigation keys. It only claims
        // them while it is open with matches, so nothing here is swallowed the
        // rest of the time.
        if (slashKeyRef.current(event)) {
          event.preventDefault();
          return true;
        }
        // Which of the three mid-turn behaviours this chord asks for — or null,
        // which is how bare ⇧↵ keeps inserting a newline on an idle chat. See
        // lib/sendMode.
        const mode = sendModeFromKey(event, {
          running: runningRef.current,
          appDefault: appSendModeRef.current,
          bindings: keybindsRef.current,
        });
        if (mode) {
          event.preventDefault();
          submitRef.current(mode);
          return true;
        }
        return false;
      },
      handlePaste: (_view, event) => {
        const clip = (event as ClipboardEvent).clipboardData;
        // A file copied in Explorer/Finder pastes as a File, same as a screenshot.
        const { files } = filesFrom(clip);
        if (files.length) {
          addFilesRef.current(files);
          return true;
        }
        // Rich text with links (e.g. a hyperlink copied from a page) → insert the
        // markdown `[label](url)` form as literal text. Plain-text pastes fall
        // through to the default handler so multi-line text is preserved.
        const html = clip?.getData("text/html");
        if (html && /<a\b/i.test(html)) {
          const text = richPasteToText(html);
          if (text) {
            insertRichRef.current(text);
            return true;
          }
        }
        return false;
      },
      handleDrop: (_view, event) => {
        const e = event as DragEvent;
        if (!handleDropRef.current(e.dataTransfer)) return false;
        e.preventDefault();
        // The composer shell is also a drop target (it covers the toolbar and
        // padding, which the editor doesn't). Stop here so a drop that lands on
        // the text area isn't then handled a second time on the way up.
        e.stopPropagation();
        return true;
      },
    },
  });

  /** Insert literal text at the cursor, newlines becoming hard breaks. */
  const insertText = (text: string) => {
    const content = textToContent(text);
    if (content.length) editor?.commands.insertContent(content);
  };
  insertRichRef.current = insertText;

  /** Insert a dictated phrase at the cursor. */
  const insertSpoken = (text: string) => {
    if (!editor) return;
    const before = editor.state.doc.textBetween(0, editor.state.selection.from, "\n", " ");
    insertText(spokenText(before, text));
  };
  insertSpokenRef.current = insertSpoken;

  /** Drop file paths into the message as text. */
  const insertPaths = (paths: string[]) => {
    if (!paths.length) return;
    insertText(pathsText(paths));
    editor?.commands.focus();
  };

  return {
    editor,
    dictation,
    isEmpty,
    isBlank,
    syncText,
    insertPaths,
    insertRichRef,
    submitRef,
    addFilesRef,
    handleDropRef,
    slashKeyRef,
    slashTextRef,
    attachmentsRef,
  };
}
