

/**
 * Left padding for a chat row at each nesting depth, and the geometry that hangs
 * off it: the thread rail drawn beside a row's children, and the fold chevron a
 * child row wears when it has children of its own.
 *
 * Spelled out as LITERALS, one entry per depth, rather than computed from
 * `MAX_CHAT_NEST_DEPTH` — Tailwind scans source for literal candidates, so a
 * `pl-` template compiles to no CSS and the failure mode is a tree with no
 * indentation at all. Same reason `rowMarkers` writes its tone table longhand.
 *
 * The three tables are one measurement in three places, so read them together: a
 * row at depth n starts at `ROW_INDENT[n]`; the rail for its children runs down
 * `RAIL_INSET[n]`, which is the centre of that row's own status glyph; and the
 * chevron of a row at depth n is centred on the rail its PARENT drew,
 * `DISCLOSURE_INSET[n - 1]`, so a foldable row reads as a node ON the thread
 * rather than a button beside it.
 */
export const ROW_INDENT = ["pl-2.5", "pl-7", "pl-12"] as const;

export const RAIL_INSET = ["left-4", "left-[35px]"] as const;

export const DISCLOSURE_INSET = ["left-1.5", "left-[25px]"] as const;

/**
 * Table lookup that survives `MAX_CHAT_NEST_DEPTH` being raised first: a depth
 * past the end of a table draws at the deepest indent the table has, which is
 * the same clamp `buildChatTree` applies to the row's position.
 */
export const atDepth = <T,>(table: readonly [T, ...T[]], depth: number): T => {
  const clamped = Math.min(Math.max(depth, 0), table.length - 1);
  // The fallback is the tuple's own first element, which is what makes this
  // total — TS cannot see that a clamped index is in range, and a `!` here
  // would assert exactly what this proves.
  return table[clamped] ?? table[0];
};
