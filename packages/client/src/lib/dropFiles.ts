/**
 * Every uploadable File in a paste/drop, and how many FOLDERS were skipped.
 *
 * A dropped folder arrives as a File too — zero bytes, no type — and reading it
 * fails deep inside the upload with an error that names nothing. Only the entry
 * API can tell the two apart, and only during the drop event itself.
 */
export function filesFrom(dt: DataTransfer | null | undefined): { files: File[]; folders: number } {
  if (!dt) return { files: [], folders: 0 };
  const files: File[] = [];
  let folders = 0;
  const items = dt.items ? Array.from(dt.items).filter((it) => it.kind === "file") : [];
  if (items.length) {
    for (const it of items) {
      if (it.webkitGetAsEntry?.()?.isDirectory) {
        folders++;
        continue;
      }
      const f = it.getAsFile();
      if (f) files.push(f);
    }
  } else if (dt.files?.length) {
    files.push(...Array.from(dt.files));
  }
  return { files, folders };
}
