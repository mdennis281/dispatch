import { lazy, Suspense, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { ImagePlus, Pencil, X } from "lucide-react";
import { mediaKind, type ImageRef } from "@dispatch/shared";
import { uploadChatImage } from "../../../lib/actions.js";
import { useAssetSrc } from "../../../lib/assetSrc.js";
import { filesFrom } from "../../../lib/dropFiles.js";
import { AssetImage } from "../../ui/AssetImage.js";
import { IconButton } from "../../ui/IconButton.js";
import { RowButton } from "../../ui/RowButton.js";
import { Spinner } from "../../ui/Spinner.js";

const ImageAnnotator = lazy(() => import("../ImageAnnotator.js"));

const isImage = (f: File) => mediaKind(f.type) === "image";

/**
 * Images pasted into a card's notes, keyed by field — a question card has one
 * notes field per question, a review card has one.
 *
 * Images only. The answer reaches the model as one string, so an attachment can
 * only travel as a path it opens itself; a picture is worth that, and a stray
 * PDF pasted into a qualifier is far more likely an accident than a request.
 *
 * Uploads land in the chat's assets the moment they are pasted — the same
 * endpoint and retention as a composer paste — so Submit only has to wait on
 * `busy`, never on bytes.
 */
export function useNoteImages(chatId: string) {
  const [byKey, setByKey] = useState<Record<number, ImageRef[]>>({});
  const [uploading, setUploading] = useState<Record<number, number>>({});
  const [errors, setErrors] = useState<Record<number, string | undefined>>({});

  const bump = (key: number, by: number) =>
    setUploading((u) => ({ ...u, [key]: (u[key] ?? 0) + by }));
  const update = (key: number, fn: (cur: ImageRef[]) => ImageRef[]) =>
    setByKey((s) => ({ ...s, [key]: fn(s[key] ?? []) }));

  const add = async (key: number, files: File[]) => {
    const imgs = files.filter(isImage);
    if (!imgs.length) return;
    setErrors((m) => ({ ...m, [key]: undefined }));
    bump(key, imgs.length);
    for (const f of imgs) {
      try {
        const ref = await uploadChatImage(chatId, f);
        update(key, (cur) => [...cur, ref]);
      } catch (e) {
        const why = e instanceof Error ? e.message : "upload failed";
        setErrors((m) => ({ ...m, [key]: `Couldn't attach ${f.name || "image"}: ${why}` }));
      } finally {
        bump(key, -1);
      }
    }
  };

  /**
   * Paste/drop handlers for the field itself. Only an IMAGE paste is taken; text
   * falls through to the textarea untouched, which is what keeps this invisible
   * until you actually paste a screenshot.
   */
  const fieldProps = (key: number) => ({
    onPaste: (e: ClipboardEvent<HTMLElement>) => {
      const imgs = filesFrom(e.clipboardData).files.filter(isImage);
      if (!imgs.length) return;
      e.preventDefault();
      void add(key, imgs);
    },
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (e.dataTransfer.types.includes("Files")) e.preventDefault();
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      const imgs = filesFrom(e.dataTransfer).files.filter(isImage);
      if (!imgs.length) return;
      e.preventDefault();
      // The composer is a drop target too; this one is nearer and should win.
      e.stopPropagation();
      void add(key, imgs);
    },
  });

  return {
    images: (key: number): ImageRef[] => byKey[key] ?? [],
    /** What to send for one field — undefined rather than [] to keep the wire quiet. */
    sendable: (key: number): ImageRef[] | undefined => (byKey[key]?.length ? byKey[key] : undefined),
    uploading: (key: number) => uploading[key] ?? 0,
    busy: Object.values(uploading).some((n) => n > 0),
    error: (key: number) => errors[key],
    add,
    remove: (key: number, id: string) => update(key, (cur) => cur.filter((x) => x.id !== id)),
    replace: (key: number, id: string, next: ImageRef) =>
      update(key, (cur) => cur.map((x) => (x.id === id ? next : x))),
    clear: () => {
      setByKey({});
      setErrors({});
    },
    fieldProps,
  };
}

export type NoteImagesState = ReturnType<typeof useNoteImages>;

/**
 * The quiet `+` that sits inside a notes field. Most images arrive by paste; this
 * is for the phone, where there is no clipboard screenshot to paste.
 */
export function AddImageButton({
  notes,
  k,
  disabled,
}: {
  notes: NoteImagesState;
  k: number;
  disabled?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <IconButton
        type="button"
        tip="Attach image (or paste one)"
        disabled={disabled}
        onClick={() => input.current?.click()}
        className="shrink-0 opacity-60 hover:opacity-100"
      >
        <ImagePlus />
      </IconButton>
      <input
        ref={input}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          void notes.add(k, Array.from(e.target.files ?? []));
          // Reset so picking the same file twice in a row still fires.
          e.target.value = "";
        }}
      />
    </>
  );
}

/**
 * The thumbnails under a notes field: click one to annotate or crop it (the
 * composer's editor, so the markup tools are the same everywhere), × to drop it.
 * Renders nothing at all until there is something to show.
 */
export function NoteImageStrip({
  chatId,
  notes,
  k,
  disabled,
}: {
  chatId: string;
  notes: NoteImagesState;
  k: number;
  disabled?: boolean;
}) {
  const [editing, setEditing] = useState<ImageRef | null>(null);
  const editingSrc = useAssetSrc(chatId, editing).src;
  const images = notes.images(k);
  const pending = notes.uploading(k);
  const error = notes.error(k);
  if (!images.length && !pending && !editing && !error) return null;

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {error && (
        <p role="alert" className="basis-full text-xs text-danger">
          {error}
        </p>
      )}
      {images.map((img) => (
        <div key={img.id} className="group/att relative">
          <RowButton
            disabled={disabled}
            onClick={() => setEditing(img)}
            title="Annotate or crop"
            aria-label="Edit image"
            className="group/thumb relative block size-10 overflow-hidden rounded-[5px] border border-line"
          >
            <AssetImage chatId={chatId} img={img} className="size-full object-cover" />
            <span className="absolute inset-0 flex items-center justify-center bg-scrim text-primary opacity-0 transition-opacity group-hover/thumb:opacity-100 [&_svg]:size-3.5">
              <Pencil />
            </span>
          </RowButton>
          {!disabled && (
            <RowButton
              onClick={() => notes.remove(k, img.id)}
              aria-label="Remove image"
              className={
                "absolute -right-1.5 -top-1.5 flex size-4 items-center justify-center rounded-full border border-line " +
                "bg-panel text-muted opacity-0 hover:text-danger group-hover/att:opacity-100 " +
                "[@media(hover:none)]:opacity-100 [&_svg]:size-2.5"
              }
            >
              <X />
            </RowButton>
          )}
        </div>
      ))}
      {Array.from({ length: pending }).map((_, i) => (
        <span
          key={`up-${i}`}
          className="flex size-10 items-center justify-center rounded-[5px] border border-dashed border-line"
        >
          <Spinner size={14} />
        </span>
      ))}
      {editing && editingSrc && (
        <Suspense fallback={null}>
          <ImageAnnotator
            key={editing.id}
            chatId={chatId}
            src={editingSrc}
            alt={editing.alt}
            onCancel={() => setEditing(null)}
            onApply={(next) => {
              notes.replace(k, editing.id, next);
              setEditing(null);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
