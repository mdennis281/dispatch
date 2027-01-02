/**
 * The session record, and what an owner is told about everyone's.
 *
 * Sessions are per instance (`auth-sessions.json` in the data dir) while
 * accounts are shared, so "last connected" here means connected to THIS Dispatch.
 */
import { describeUserAgent } from "@dispatch/shared";
import type { AuthAccountActivity, AuthSessionSummary, SessionAddress, SessionNetwork } from "@dispatch/shared";

/** A phone hopping between networks adds one per hop, for up to 90 days. */
const MAX_ADDRESSES = 20;
/** Ended sessions are never deleted from the file, so an answer has to stop somewhere. */
const MAX_ENDED = 10;

export interface RefreshFamily {
  id: string;
  userId: string;
  securityVersion?: number;
  authEpoch?: number;
  currentHash: string;
  /**
   * The last token the browser is KNOWN to hold, because it sent it. Its
   * successor is only known to have been sent.
   *
   * So this one coming back is not a replay until a successor has been seen: an
   * answer that never arrived (a laptop going back to sleep, a page reloaded
   * over a stalled server) leaves the browser with this cookie and no way to
   * say so. It used to end the session. On the installed app that had ended
   * nearly every session there was.
   *
   * Theft is still caught. A copied cookie gets its holder a successor of their
   * own, the first successor to come back drops the others, and the other
   * holder's next refresh then ends the session for both.
   */
  previousHash?: string;
  /** The other successors of `previousHash`: given out before `currentHash`, not seen since. */
  unseenHashes?: string[];
  rotatedAt?: number;
  uaBinding: string;
  userAgent: string;
  ip?: string;
  /** Every address it has refreshed from, see {@link noteAddress}. Absent on rows from before this was kept. */
  addresses?: SessionAddress[];
  createdAt: number;
  lastUsedAt: number;
  /**
   * Last authenticated request. Optional because sessions written before this
   * field existed have none — they fall back to `lastUsedAt`, which is the same
   * value they would have had anyway.
   */
  lastSeenAt?: number;
  expiresAt: number;
  absoluteExpiresAt: number;
  revokedAt?: number;
}

/**
 * Whether a session would still be let in. Everything `authenticateAccess`
 * checks, not just `revokedAt`: changing a password ends the other sessions by
 * bumping the account's version and stamps nothing on their rows, so they went
 * on being listed as active.
 */
export function isLive(row: RefreshFamily, version: number, epoch: number, now = Date.now()): boolean {
  return !row.revokedAt && row.expiresAt > now && row.absoluteExpiresAt > now &&
    row.securityVersion === version && row.authEpoch === epoch;
}

/** The one address a row from before the history existed can vouch for. */
function addressesOf(row: RefreshFamily): SessionAddress[] {
  if (row.addresses) return row.addresses;
  return row.ip ? [{ ip: row.ip, firstSeenAt: row.lastUsedAt, lastSeenAt: row.lastUsedAt }] : [];
}

/**
 * Move a session to the address it just refreshed from, keeping the ones before
 * it: `ip` alone is overwritten every ten minutes, so an address that used the
 * session once and left was gone by the time anybody looked. Call it BEFORE
 * moving `lastUsedAt`, which is what dates the first entry of an older row.
 */
export function noteAddress(row: RefreshFamily, ip: string | undefined, now: number): void {
  if (!ip) return;
  const known = addressesOf(row);
  const firstSeenAt = known.find((a) => a.ip === ip)?.firstSeenAt ?? now;
  row.addresses = [{ ip, firstSeenAt, lastSeenAt: now }, ...known.filter((a) => a.ip !== ip)].slice(0, MAX_ADDRESSES);
  row.ip = ip;
}

const seenAt = (row: RefreshFamily): number => row.lastSeenAt ?? row.lastUsedAt;

export function sessionSummary(row: RefreshFamily, network: SessionNetwork, currentId?: string): AuthSessionSummary {
  return {
    id: row.id,
    current: row.id === currentId,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    lastSeenAt: seenAt(row),
    expiresAt: row.expiresAt,
    absoluteExpiresAt: row.absoluteExpiresAt,
    userAgent: row.userAgent,
    client: describeUserAgent(row.userAgent),
    ip: row.ip,
    addresses: addressesOf(row),
    network,
  };
}

/**
 * When an ended session ended. Unknown if what ended it was a credential
 * change, which leaves no time behind. Its expiry, once past, is not the
 * answer: that would say it had access for weeks after the password changed.
 */
function endedAt(row: RefreshFamily, version: number, epoch: number, now: number): number | undefined {
  if (row.revokedAt) return row.revokedAt;
  if (row.securityVersion !== version || row.authEpoch !== epoch) return undefined;
  const expiry = Math.min(row.expiresAt, row.absoluteExpiresAt);
  return expiry <= now ? expiry : undefined;
}

export async function accountActivity(input: {
  userId: string;
  rows: readonly RefreshFamily[];
  version: number;
  epoch: number;
  currentId: string;
  describe: (ip: string | undefined) => Promise<SessionNetwork>;
}): Promise<AuthAccountActivity> {
  const now = Date.now();
  const mine = input.rows.filter((row) => row.userId === input.userId).sort((a, b) => seenAt(b) - seenAt(a));
  const live = mine.filter((row) => isLive(row, input.version, input.epoch, now));
  const ended = mine.filter((row) => !live.includes(row));
  const summarize = async (row: RefreshFamily) => sessionSummary(row, await input.describe(row.ip), input.currentId);
  return {
    userId: input.userId,
    ...(mine[0] ? { lastSeenAt: seenAt(mine[0]) } : {}),
    sessions: await Promise.all(live.map(summarize)),
    ended: await Promise.all(ended.slice(0, MAX_ENDED).map(async (row) => {
      const at = endedAt(row, input.version, input.epoch, now);
      return { ...await summarize(row), ...(at ? { endedAt: at } : {}) };
    })),
    endedCount: ended.length,
  };
}
