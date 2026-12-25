import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const clientRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");

/**
 * Where this machine keeps a suite's DOM and screenshots. Set DISPATCH_<SUITE>_BASELINE
 * (DISPATCH_COMPOSER_BASELINE, DISPATCH_SIDEBAR_BASELINE) to compare one worktree
 * against another's.
 */
export const localBaseline = (suite: "composer" | "sidebar"): string =>
  resolve(clientRoot, process.env[`DISPATCH_${suite.toUpperCase()}_BASELINE`] ?? `.verify-shots/${suite}`);
