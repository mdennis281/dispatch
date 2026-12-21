/**
 * The path the gate in `app.ts` makes its decisions on.
 *
 * It used to be `req.url` up to the `?`, which is still percent-encoded, while
 * find-my-way DECODES the path before it routes. So the gate and the router
 * disagreed about which route a request was for: `GET /api/%73ecrets` failed
 * every check written against `/api/secrets` and was then served BY
 * `/api/secrets`. That walked a viewer straight past the read-only deny-list,
 * and `/%61pi/...` failed the gate's `startsWith("/api/")` and so skipped
 * authentication outright, for every role.
 *
 * Only escapes of RFC 3986 UNRESERVED characters (letters, digits, `-._~`) are
 * decoded. RFC 3986 §6.2.2.2 says those are equivalent to the bare character,
 * so encoding them changes nothing but how a check reads the request — and
 * since none of them is `/`, `?`, `#` or `%`, decoding them cannot move a
 * segment boundary, start a query, or create a fresh escape to decode twice.
 * Every static route segment is spelled entirely in unreserved characters, so
 * this is enough to make the gate see the segment the router will match.
 * Reserved escapes (`%2F` and friends) are left alone, as the router leaves
 * `%2F` alone.
 */
const UNRESERVED_ESCAPE = /%([0-9A-Fa-f]{2})/g;

function isUnreserved(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || // 0-9
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) || // a-z
    code === 0x2d || code === 0x2e || code === 0x5f || code === 0x7e; // - . _ ~
}

/** `url` (path and optional query) → its path, with unreserved escapes decoded. */
export function canonicalRequestPath(url: string): string {
  const raw = url.split("?", 1)[0]!;
  return raw.replace(UNRESERVED_ESCAPE, (escape, hex: string) => {
    const code = Number.parseInt(hex, 16);
    return isUnreserved(code) ? String.fromCharCode(code) : escape;
  });
}
