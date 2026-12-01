/** Small, dependency-free formatting helpers used across the UI. */

/** "3m ago", "just now", "2h ago" — compact relative time from an epoch-ms. */
export function relTime(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return `${d}d ago`;
}

/**
 * "just now" / "5m ago" / "3d ago", then the calendar date once it is a month
 * old — for lists (memories, commits, stashes, metrics) where "214d ago" says
 * less than the date does. Floors, unlike `relTime`: "1h ago" must not appear
 * at 59 minutes. Three components each carried a private copy of this.
 */
export function agoOrDate(ts: number, now = Date.now()): string {
  const diff = now - ts;
  if (diff < 60_000) return "just now";
  const min = Math.floor(diff / 60_000);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  return new Date(ts).toLocaleDateString();
}

/**
 * Ultra-compact adaptive "age" for tight spots (chat list): `now`, then `5m`,
 * `1h`, `5h`, `1d`, `1w`, `3mo`, `2y` — one unit, no suffix. Steps up through
 * seconds → minutes → hours → days → weeks → months → years. Months use `mo`
 * (not `m`, which is minutes) to stay unambiguous.
 */
export function relTimeShort(ts: number, now = Date.now()): string {
  const s = Math.max(0, (now - ts) / 1000);
  if (s < 60) return "now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d`;
  const w = Math.floor(d / 7);
  if (d < 30) return `${w}w`;
  const mo = Math.floor(d / 30);
  if (mo < 12) return `${mo}mo`;
  return `${Math.floor(d / 365)}y`;
}

/** "2h 40m", "45m", "<1m", "3d 2h" — compact time remaining until a future ts. */
export function untilShort(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((ts - now) / 1000));
  if (s < 60) return "<1m";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) {
    const rem = m % 60;
    return rem ? `${h}h ${rem}m` : `${h}h`;
  }
  const d = Math.floor(h / 24);
  const hr = h % 24;
  return hr ? `${d}d ${hr}h` : `${d}d`;
}

/**
 * "now", "3s", "12s" — a countdown for something SECONDS away.
 *
 * `untilShort` above floors everything under a minute to the literal "<1m",
 * which is the right answer for a quota window resetting in 40 minutes and the
 * wrong one for a socket retry: the reconnect backoff is capped at 10s
 * (`MAX_BACKOFF` in lib/ws), so every value it will ever be handed rounds to
 * "<1m" and a per-second ticker re-renders a constant. Falls through to
 * `untilShort` past a minute so a caller cannot be surprised by "3600s".
 */
export function countdown(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((ts - now) / 1000));
  if (s < 1) return "now";
  if (s < 60) return `${s}s`;
  return untilShort(ts, now);
}

/** "HH:MM" 24h clock for transcript timestamps. */
export function clock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes(),
  ).padStart(2, "0")}`;
}

/**
 * "840ms", "1.2s", "45s", "2m 14s", "2h 34m" — a duration at any scale.
 *
 * Steps up through the units because this is not only a tool-call formatter:
 * a turn footer or a backgrounded command runs for hours, and `9225s` is a
 * number a reader has to do arithmetic on before it means anything.
 */
export function dur(ms: number | undefined): string | null {
  if (ms === undefined) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}

/** Split an `mcp__<server>__<tool>` name into its parts. */
export function parseMcpName(
  name: string,
): { server: string; tool: string } | null {
  const m = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(name);
  if (!m) return null;
  return { server: m[1]!, tool: m[2]! };
}

/** Pretty short label for any tool name (Bash, Write, chrome › navigate…). */
export function toolLabel(name: string): string {
  const mcp = parseMcpName(name);
  if (mcp) return `${mcp.server} › ${mcp.tool}`;
  return name;
}

/** Truncate the middle of a long path, keeping head + tail. */
export function midTruncate(s: string, max = 42): string {
  if (s.length <= max) return s;
  const head = Math.ceil((max - 1) / 2);
  const tail = Math.floor((max - 1) / 2);
  return `${s.slice(0, head)}…${s.slice(s.length - tail)}`;
}

/** "980", "12.3k", "1.2M" — compact token/count formatting. */
export function compactTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Compact byte size for payload labels ("48 KB", "2.1 MB"). */
export function kb(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Byte size for MEMORY figures, which run to gigabytes — `kb()` tops out at MB
 * and would render a 20 GB process tree as "20805.3 MB".
 *
 * Two significant-ish digits below 10 and none above, so a column of these
 * stays the same width and stays scannable: "962 MB", "1.3 GB", "20 GB".
 */
export function bytes(n: number): string {
  const abs = Math.abs(n);
  if (abs < 1024) return `${Math.round(n)} B`;
  if (abs < 1024 ** 2) return `${Math.round(n / 1024)} KB`;
  if (abs < 1024 ** 3) return `${Math.round(n / 1024 ** 2)} MB`;
  const gb = n / 1024 ** 3;
  return `${gb < 10 ? gb.toFixed(1) : Math.round(gb)} GB`;
}

/**
 * A CPU percentage, where `null` means NOT MEASURED and must not read as zero.
 *
 * The distinction is load-bearing: a rate needs two samples, so a just-opened
 * page, a brand-new process and a recycled pid all legitimately have no answer.
 * Rendering those as "0%" on a machine that is pegged is the reading that makes
 * somebody stop looking.
 */
export function pct(n: number | null): string {
  if (n === null) return "—";
  return n < 10 ? `${n.toFixed(1)}%` : `${Math.round(n)}%`;
}

/** JSON pretty-print that never throws. */
export function safeJson(v: unknown, space = 2): string {
  try {
    return JSON.stringify(v, null, space);
  } catch {
    return String(v);
  }
}

/**
 * A numeric settings field's raw text → the number to store, or `undefined`.
 *
 * Blank (or all non-digits) is `undefined` on purpose: every field this feeds
 * treats an absent value as "use the default", so clearing the box must never
 * save a zero. Four settings panes each carried their own copy of this.
 */
export function numberField(raw: string): number | undefined {
  const n = parseInt(raw.replace(/[^\d]/g, ""), 10);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Clamp to a 0–100 bar width. NaN (a 0/0 ratio) clamps to 0 — `Math.min`
 * would pass it straight through and render `width: NaN%`. Infinity (x/0)
 * still reads as full, which is what an over-limit meter should show.
 */
export function clampPct(p: number): number {
  return Number.isNaN(p) ? 0 : Math.max(0, Math.min(100, p));
}
