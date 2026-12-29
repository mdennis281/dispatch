/** A payload as JSON on one line, cut at 4,000 characters: for text that is read or searched, not parsed. */
export function cappedJson(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return text.length > 4_000 ? `${text.slice(0, 4_000)}…` : text;
  } catch {
    return String(value);
  }
}
