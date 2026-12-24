import { useState, type DragEvent } from "react";
import { filesFrom } from "../../../lib/dropFiles.js";
import { dropIntent, pathsFromDrop, type DropIntent } from "../../../lib/dropPaths.js";
import { useFileDrag } from "../../../lib/useFileDrag.js";
import type { ComposerAttachments } from "./useComposerAttachments.js";
import type { ComposerEditor } from "./useComposerEditor.js";

/** The composer as a drop target: what a drag over it promises, and what a drop does. */
export function useComposerDrop({
  box,
  files: { addFiles },
  setError,
}: {
  box: ComposerEditor;
  files: ComposerAttachments;
  setError: (error: string | null) => void;
}) {
  const { insertPaths, handleDropRef } = box;
  // Two scopes of drag state. `fileDrag` is the whole window — it lights the
  // composer up the moment a file crosses the app, so the user sees where to
  // aim. `over` is this box specifically, which upgrades the same affordance to
  // "release now".
  const fileDrag = useFileDrag();
  const [over, setOver] = useState<DropIntent>(null);

  /**
   * One drop, two outcomes: anything carrying file CONTENT is uploaded and
   * attached, the same way and with the same retention as a pasted screenshot;
   * a fileless path drag (an editor tab, a terminal) inserts the path. Returns
   * whether the drop was consumed.
   *
   * Uploading replaced guessing a path from the basename against the project
   * index — which only ever worked for files already in the repo, and inserted
   * a wrong path, silently, for a same-named file anywhere else. `dropIntent`
   * predicts the branch so the overlay can say so mid-drag; change one and
   * change the other.
   */
  const handleDrop = (dt: DataTransfer | null): boolean => {
    // Cleared here, not only in the shell's onDrop: a drop landing on the text
    // area is consumed by ProseMirror, which stops propagation before the
    // shell's handler ever runs. Without this the overlay outlives the drop.
    setOver(null);
    const { files, folders } = filesFrom(dt);
    if (files.length || folders) {
      // addFiles clears the error synchronously, so the folder note has to be
      // set AFTER it starts or a mixed drop silently loses it. A later upload
      // failure still replaces it — a file that didn't attach matters more.
      void addFiles(files);
      if (folders) {
        setError(
          `Folders can't be attached — drop the files inside${folders > 1 ? ` (${folders} folders skipped)` : ""}.`,
        );
      }
      return true;
    }
    const paths = pathsFromDrop(dt);
    if (paths.length) {
      insertPaths(paths);
      return true;
    }
    return false;
  };
  handleDropRef.current = handleDrop;

  // The promise, made before the user commits. `over` wins so the copy
  // reflects the box actually under the pointer.
  const promise = over ?? (fileDrag.active ? fileDrag.intent : null);

  const target = {
    onDragOver: (e: DragEvent) => {
      const intent = dropIntent(e.dataTransfer);
      if (!intent) return;
      e.preventDefault();
      setOver((prev) => (prev === intent ? prev : intent));
    },
    onDragLeave: (e: DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(null);
    },
    onDrop: (e: DragEvent) => {
      if (handleDrop(e.dataTransfer)) e.preventDefault();
      setOver(null);
    },
  };

  return { over, fileDragActive: fileDrag.active, promise, target };
}
