/**
 * The environment variables that say which chat a process was started for.
 *
 * WHY THE ENVIRONMENT. Ownership used to be a walk down parent pids, and a
 * parent pid stops meaning anything the moment the parent exits: a node
 * `detached: true` spawn and `cmd /c start /b` both leave a child no walk can
 * reach. Children inherit the environment whatever happens to their parent, so
 * a tag set once at the top is still there on the process that outlives it.
 *
 * SECRETS. An environment block holds API keys and tokens. Everything that
 * reads one keeps these names and nothing else: no other variable is logged,
 * stored, or sent anywhere.
 */
import { readFile } from "node:fs/promises";

/** Chat id. With {@link OWNER_INSTANCE_ENV}, a contract with the harness plugins. */
export const OWNER_CHAT_ENV = "DISPATCH_OWNER_CHAT";
/** Which Dispatch instance that chat belongs to: chat ids alone are not enough. */
export const OWNER_INSTANCE_ENV = "DISPATCH_OWNER_INSTANCE";
/** What started it, e.g. `terminal:web`, `subapp:web`, `mcp:playwright`. Optional. */
export const OWNER_ORIGIN_ENV = "DISPATCH_OWNER_ORIGIN";

/** What a process's environment says about who it was started for. */
export interface OwnerTag {
  chatId: string;
  instanceId?: string;
  origin?: string;
}

/** A tag from its three raw values; `undefined` without a chat id. */
export function ownerTag(
  chatId: string | undefined,
  instanceId: string | undefined,
  origin: string | undefined,
): OwnerTag | undefined {
  if (!chatId) return undefined;
  return { chatId, ...(instanceId && { instanceId }), ...(origin && { origin }) };
}

/** The tag in a NUL-separated environment block (`/proc/<pid>/environ`). */
export function parseEnviron(block: string): OwnerTag | undefined {
  const read = (name: string): string | undefined =>
    new RegExp(`(?:^|\\0)${name}=([^\\0]*)`).exec(block)?.[1];
  return ownerTag(read(OWNER_CHAT_ENV), read(OWNER_INSTANCE_ENV), read(OWNER_ORIGIN_ENV));
}

/**
 * Add tags to a Linux table. Another user's `environ` is unreadable, which is
 * expected, and so is a process that exited since `ps` listed it.
 *
 * Not cached: procfs is memory, and on Linux a pid keeps its start time across
 * `exec`, so a cached answer could describe the program it used to be.
 */
export async function withLinuxTags<T extends { pid: number; owner?: OwnerTag }>(
  rows: T[],
  read: (pid: number) => Promise<string> = (pid) => readFile(`/proc/${pid}/environ`, "utf8"),
): Promise<T[]> {
  return Promise.all(
    rows.map(async (row) => {
      const owner = await read(row.pid).then(parseEnviron, () => undefined);
      return owner ? { ...row, owner } : row;
    }),
  );
}
