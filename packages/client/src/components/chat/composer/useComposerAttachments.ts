import { useRef, useState } from "react";
import type { ImageRef } from "@dispatch/shared";
import { uploadChatImage } from "../../../lib/actions.js";
import { useAssetSrc } from "../../../lib/assetSrc.js";
import { appendDraftImage, loadDraft, saveDraft } from "../../../lib/composerDrafts.js";
import type { ComposerEditor } from "./useComposerEditor.js";

export type ComposerAttachments = ReturnType<typeof useComposerAttachments>;

/** The files attached to the unsent message: uploading, removing, and marking up an image. */
export function useComposerAttachments({
  chatId,
  box,
  setError,
}: {
  chatId: string;
  box: ComposerEditor;
  setError: (error: string | null) => void;
}) {
  const { editor, attachmentsRef, addFilesRef } = box;
  // Attachments come back from the saved draft (see lib/composerDrafts), so a
  // reload or a chat switch keeps them exactly as the text does.
  const [attachments, setAttachments] = useState<ImageRef[]>(() => loadDraft(chatId).images);
  attachmentsRef.current = attachments;
  const [editing, setEditing] = useState<ImageRef | null>(null);
  // The annotator takes a URL, so the asset has to be resolved to a renderable
  // one first — the raw endpoint is bearer-authenticated (see lib/assetSrc.ts).
  const editingSrc = useAssetSrc(chatId, editing).src;
  const [uploading, setUploading] = useState(0);
  // An upload can finish after a chat switch, from a closure of the chat it left.
  const chatIdRef = useRef(chatId);
  chatIdRef.current = chatId;

  /** Replace the attachment list and persist it alongside the current text. */
  const putAttachments = (next: ImageRef[]) => {
    attachmentsRef.current = next;
    setAttachments(next);
    saveDraft(chatIdRef.current, {
      html: !editor || editor.isEmpty ? "" : editor.getHTML(),
      images: next,
    });
  };

  const addFiles = async (imgs: File[]) => {
    if (!imgs.length) return;
    // Uploads outlive a chat switch. Bind everything to the chat that owns them
    // so a slow upload can't land its image — or its spinner — in whichever chat
    // the user happens to be looking at when it finishes.
    const forChat = chatId;
    setError(null);
    setUploading((n) => n + imgs.length);
    for (const f of imgs) {
      const stillHere = () => chatIdRef.current === forChat;
      try {
        const ref = await uploadChatImage(forChat, f);
        if (stillHere()) putAttachments([...attachmentsRef.current, ref]);
        else appendDraftImage(forChat, ref); // waiting when they switch back
      } catch (e) {
        if (stillHere()) {
          const why = e instanceof Error ? e.message : "upload failed";
          setError(`Couldn't attach ${f.name || "file"}: ${why}`);
        }
      } finally {
        if (stillHere()) setUploading((n) => n - 1);
      }
    }
  };
  addFilesRef.current = addFiles;

  const removeAttachment = (id: string) => {
    putAttachments(attachmentsRef.current.filter((x) => x.id !== id));
    setEditing((e) => (e?.id === id ? null : e));
  };

  // The markup editor returns a freshly-uploaded ImageRef; swap it in place of
  // the original attachment so the edited version is what actually sends.
  const applyEdit = (original: ImageRef, next: ImageRef) => {
    putAttachments(attachmentsRef.current.map((x) => (x.id === original.id ? next : x)));
    setEditing(null);
  };

  /** Take on another chat's saved attachments, leaving behind this one's uploads. */
  const load = (images: ImageRef[]) => {
    attachmentsRef.current = images;
    setAttachments(images);
    setEditing(null);
    setUploading(0);
  };

  /** Empty the strip once its contents have been sent. */
  const clear = () => {
    attachmentsRef.current = [];
    setAttachments([]);
    setEditing(null);
  };

  return {
    attachments,
    uploading,
    editing,
    editingSrc,
    setEditing,
    putAttachments,
    addFiles,
    removeAttachment,
    applyEdit,
    load,
    clear,
  };
}
