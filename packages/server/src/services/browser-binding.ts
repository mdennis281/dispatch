/**
 * Which browser a session belongs to. A refresh from any other one ends the
 * session: the cookie was copied.
 */

/** Stable enough to catch token theft without revoking on patch-version churn. */
export function normalizeUserAgent(ua: string): string {
  const major = (pattern: RegExp, name: string): string | undefined => {
    const version = pattern.exec(ua)?.[1];
    return version ? `${name}/${version}` : undefined;
  };
  const browser =
    major(/Edg\/(\d+)/, "edge") ??
    major(/Firefox\/(\d+)/, "firefox") ??
    major(/(?:Chrome|CriOS)\/(\d+)/, "chrome") ??
    major(/Version\/(\d+).*Safari/, "safari") ??
    "other/0";
  const os = /Windows NT/.test(ua)
    ? "windows"
    : /Android/.test(ua)
      ? "android"
      : /(?:iPhone|iPad|iPod)/.test(ua)
        ? "ios"
        : /Mac OS X/.test(ua)
          ? "macos"
          : /Linux/.test(ua)
            ? "linux"
            : "other";
  const device = /Mobile|Android|iPhone|iPod/.test(ua)
    ? "mobile"
    : /iPad|Tablet/.test(ua)
      ? "tablet"
      : "desktop";
  return `${browser}|${os}|${device}`;
}

/**
 * Whether `seen` is the browser a session was bound to, or a later version of
 * it. The version is part of the binding, and holding it exactly meant that
 * Chrome updating itself signed people out. Never an earlier one: browsers do
 * not go back.
 */
export function sameOrNewerBrowser(bound: string, seen: string): boolean {
  const parts = (binding: string) => {
    const [browser = "", ...system] = binding.split("|");
    const [name, major] = browser.split("/");
    return { who: [name, ...system].join("|"), major: Number(major) };
  };
  const was = parts(bound);
  const is = parts(seen);
  return was.who === is.who && is.major >= was.major;
}
