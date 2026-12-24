import { File as FileIcon, Pencil, X } from "lucide-react";
import type { ImageRef } from "@dispatch/shared";
import { fileTypeLabel, filenameOf, isFileRef } from "../../../lib/attachmentRefs.js";
import { AssetImage } from "../../ui/AssetImage.js";
import { Spinner } from "../../ui/Spinner.js";

/** What is attached to the unsent message, with a placeholder for each upload in flight. */
export function AttachmentStrip({
  chatId,
  attachments,
  uploading,
  onEdit,
  onRemove,
}: {
  chatId: string;
  attachments: ImageRef[];
  /** How many uploads are in flight. */
  uploading: number;
  onEdit: (img: ImageRef) => void;
  onRemove: (id: string) => void;
}) {
  if (attachments.length === 0 && uploading <= 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 pt-2.5">
      {attachments.map((img) => (
        <div
          key={img.id}
          className="group/att relative flex items-center gap-2 rounded-md border border-line bg-inset py-1 pl-1 pr-2"
        >
          {isFileRef(img) ? (
            // A file has nothing to annotate — just say what it is.
            <span
              className="flex size-8 shrink-0 items-center justify-center rounded-[5px] border border-line-soft text-muted [&_svg]:size-4"
              aria-hidden
            >
              <FileIcon />
            </span>
          ) : (
            <button
              type="button"
              onClick={() => onEdit(img)}
              title="Click to annotate or crop"
              aria-label="Edit image"
              className="group/thumb relative size-8 shrink-0 overflow-hidden rounded-[5px] border border-line-soft"
            >
              <AssetImage chatId={chatId} img={img} className="size-full object-cover" />
              <span className="absolute inset-0 flex items-center justify-center bg-scrim text-primary opacity-0 transition-opacity group-hover/thumb:opacity-100 [&_svg]:size-3.5">
                <Pencil />
              </span>
            </button>
          )}
          <div className="leading-tight">
            <div className="max-w-[160px] truncate text-xs text-secondary" title={img.alt ?? filenameOf(img)}>
              {img.alt ?? filenameOf(img)}
            </div>
            <div className="cm-mono !text-2xs text-faint">
              {img.width && img.height
                ? `${img.width}×${img.height}`
                : isFileRef(img)
                  ? fileTypeLabel(img)
                  : (img.mimeType ?? "image")}
            </div>
          </div>
          <button
            onClick={() => onRemove(img.id)}
            className="ml-1 text-faint opacity-0 transition-opacity hover:text-danger group-hover/att:opacity-100 [&_svg]:size-3"
            aria-label="remove attachment"
          >
            <X />
          </button>
        </div>
      ))}
      {Array.from({ length: uploading }).map((_, i) => (
        <div
          key={`up-${i}`}
          className="flex items-center gap-2 rounded-md border border-line bg-inset py-1 pl-2 pr-3"
        >
          <Spinner size={14} />
          <span className="text-xs text-muted">uploading…</span>
        </div>
      ))}
    </div>
  );
}
