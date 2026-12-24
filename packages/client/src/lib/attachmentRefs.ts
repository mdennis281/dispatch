/** What an unsent attachment is called and how it is labelled in the composer's strip. */
import { mediaKind, type ImageRef } from "@dispatch/shared";

export const filenameOf = (img: ImageRef) => img.path.split(/[\\/]/).pop() ?? "image";

/**
 * An attachment the agent READS rather than sees. Same rule as the server's
 * `splitAttachments`: a ref with no type is an image, because every one written
 * before files could be uploaded was.
 */
export const isFileRef = (ref: ImageRef) => !!ref.mimeType && mediaKind(ref.mimeType) !== "image";

/** "PDF", "MD", … — the extension says more at a glance than `application/octet-stream`. */
export const fileTypeLabel = (ref: ImageRef) => {
  const name = ref.alt ?? filenameOf(ref);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toUpperCase() : "file";
};
