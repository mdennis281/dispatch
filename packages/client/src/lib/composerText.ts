/**
 * Text that reaches the composer without being typed: pasted, dictated, or a file path.
 * The box is plain text, so all of it ends up as literal characters.
 */
import type { Editor, JSONContent } from "@tiptap/react";

/**
 * The message in the box, as Send would send it. Paragraphs join with a single newline
 * (the default is "\n\n", which doubled every newline) and hard breaks, which getText
 * otherwise drops entirely, also become "\n".
 */
export function messageText(editor: Editor): string {
  return editor
    .getText({ blockSeparator: "\n", textSerializers: { hardBreak: () => "\n" } })
    .trim();
}

/** Literal text as editor content, newlines becoming hard breaks. */
export function textToContent(text: string): JSONContent[] {
  const content: JSONContent[] = [];
  text.split("\n").forEach((part, i) => {
    if (i > 0) content.push({ type: "hardBreak" });
    if (part) content.push({ type: "text", text: part });
  });
  return content;
}

/**
 * A dictated phrase, spaced to follow `before` (the text left of the cursor).
 * Speech arrives as bare phrases with no spacing of its own, so we supply the
 * join: a space before it unless the draft is empty or already ends in
 * whitespace, and a trailing space so the next phrase — spoken or typed —
 * doesn't run into this one.
 */
export function spokenText(before: string, text: string): string {
  return before && !/\s$/.test(before) ? ` ${text} ` : `${text} `;
}

/**
 * File paths as message text. One per line, with a trailing space so the cursor
 * lands ready for the sentence that follows — the path is almost never the last
 * thing someone types.
 */
export function pathsText(paths: string[]): string {
  return `${paths.join("\n")} `;
}

/**
 * One pasted hyperlink. Markdown `[label](url)`, but only when the label differs
 * from the bare URL, so pasting a plain link stays a plain link rather than
 * `[url](url)`.
 */
export function pastedLinkText(href: string, label: string): string {
  const linkable = /^(https?:|mailto:)/i.test(href);
  return linkable && label && label !== href ? `[${label}](${href})` : href || label;
}

/**
 * Turn pasted rich HTML into literal text for this plain-text composer. Hyperlinks
 * become markdown (see `pastedLinkText`). `<br>` and block boundaries become
 * newlines; everything else collapses to its text. The markdown is kept literal on
 * purpose: it's only interpreted when the message is rendered, after send — never
 * live in the box.
 */
export function richPasteToText(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("a").forEach((a) => {
    const href = a.getAttribute("href")?.trim() ?? "";
    const label = (a.textContent ?? "").trim();
    a.replaceWith(doc.createTextNode(pastedLinkText(href, label)));
  });
  doc.querySelectorAll("br").forEach((br) => br.replaceWith(doc.createTextNode("\n")));
  // A block element implies a line break between its text and whatever follows.
  doc
    .querySelectorAll("p, div, li, tr, h1, h2, h3, h4, h5, h6, blockquote")
    .forEach((el) => el.append(doc.createTextNode("\n")));
  return (doc.body.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
}
