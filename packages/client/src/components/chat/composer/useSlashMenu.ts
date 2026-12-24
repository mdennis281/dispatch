import { slashKeyAction, useSlashCommands } from "../useSlashCommands.js";
import type { ComposerEditor } from "./useComposerEditor.js";

export type SlashMenuState = ReturnType<typeof useSlashMenu>;

/** The `/` menu wired to the box: what typing feeds it, and what a pick writes back. */
export function useSlashMenu(chatId: string, box: ComposerEditor) {
  const { editor, slashKeyRef, slashTextRef } = box;
  const slash = useSlashCommands(chatId);
  slashTextRef.current = slash.onText;

  /**
   * Replace the whole message with the chosen command and a trailing space.
   *
   * Replacement rather than insertion: the menu is only ever open when the
   * document IS the slash token (see `SLASH_TOKEN_RE`), so replacing it is both
   * correct and immune to where the caret happens to be.
   *
   * The content is a ProseMirror JSON doc, NOT an HTML string. `setContent`
   * parses HTML through the DOM, which collapses the trailing space away — and
   * that space is load-bearing: it is what stops the text matching the token
   * pattern, which is what keeps the menu shut while you type the arguments.
   *
   * `emitUpdate: true` (the second argument; it defaults to FALSE) is what makes
   * this one write go through the same `onUpdate` every keystroke does — which
   * is the only thing that calls `saveDraft`. Without it, picking `/review` and
   * then switching chats restores the draft written by the last real keystroke:
   * `/rev`, the half-typed token, silently replacing the command you chose.
   */
  const pickCommand = (name: string) => {
    slash.close();
    editor?.commands.setContent(
      {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: `/${name} ` }] }],
      },
      true,
    );
    editor?.commands.focus("end");
  };

  slashKeyRef.current = (event: KeyboardEvent) => {
    if (slash.query === null) return false;
    const action = slashKeyAction(event);
    if (action === "close") {
      slash.close();
      return true;
    }
    // Everything below needs a row to act on. Falling through when the list is
    // empty is what keeps a message that merely STARTS with a slash sendable.
    if (!action || !slash.matches.length) return false;
    if (action === "next") return slash.move(1);
    if (action === "prev") return slash.move(-1);
    const cmd = slash.current();
    if (!cmd) return false;
    pickCommand(cmd.name);
    return true;
  };

  return { ...slash, pickCommand };
}
