/**
 * Undo git's C-style path quoting (`"caf\303\251.ts"`), applied when a path
 * holds a byte outside printable ASCII or a quote/backslash. Everything else
 * comes through bare.
 *
 * One decoder for every git parser in the server. `worktree.ts` used to carry
 * its own that ran the quoted token through `JSON.parse` — which throws on
 * git's octal escapes, so its fallback handed back `caf\303\251.ts` with the
 * backslashes still in it, and the diff view filed a non-ASCII file under a
 * name that exists nowhere on disk.
 *
 * The octal escapes are UTF-8 BYTES, so the whole path is reassembled as bytes
 * and decoded once. A character that arrives unescaped is pushed as its own
 * UTF-8 encoding, not its UTF-16 code unit: under `core.quotePath=false`
 * (`growth.ts`) git still quotes a path for a control character but leaves its
 * non-ASCII letters raw, and pushing `é` as the single byte 0xE9 decodes to
 * U+FFFD.
 */
export function unquotePath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch !== "\\") {
      const cp = String.fromCodePoint(inner.codePointAt(i)!);
      bytes.push(...Buffer.from(cp, "utf8"));
      i += cp.length - 1;
      continue;
    }
    const next = inner[i + 1] ?? "";
    if (/[0-7]/.test(next)) {
      const oct = /^[0-7]{1,3}/.exec(inner.slice(i + 1))![0];
      bytes.push(parseInt(oct, 8));
      i += oct.length;
      continue;
    }
    const map: Record<string, number> = { n: 10, t: 9, r: 13, b: 8, f: 12, v: 11, a: 7, '"': 34, "\\": 92 };
    bytes.push(map[next] ?? next.charCodeAt(0));
    i += 1;
  }
  return Buffer.from(bytes).toString("utf8");
}
