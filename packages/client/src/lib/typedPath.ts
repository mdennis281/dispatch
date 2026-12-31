/**
 * A path as a person pastes it, turned into one the server can open.
 *
 * Windows' "Copy as path" wraps the path in quotes, and a path out of a shell
 * often starts with `~`. The server reads both as relative paths and refuses
 * them. Spaces are left alone, because this runs on a field still being typed in.
 */
export function cleanTypedPath(raw: string, home: string | null): string {
  const quoted = /^\s*(["'])(.*)\1\s*$/.exec(raw);
  const path = quoted ? (quoted[2] ?? "") : raw;
  return home && /^~[\\/]/.test(path) ? `${home.replace(/[\\/]+$/, "")}/${path.slice(2)}` : path;
}
