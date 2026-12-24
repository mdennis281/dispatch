import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const clientRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");

/**
 * Where this machine keeps the composer's DOM and screenshots. Set
 * DISPATCH_COMPOSER_BASELINE to compare one worktree against another's.
 */
export const localBaseline = resolve(
  clientRoot,
  process.env.DISPATCH_COMPOSER_BASELINE ?? ".verify-shots/composer",
);
