import { describe, expect, it } from "vitest";
import { accountActivity, markEnded, noteAddress, type RefreshFamily } from "./account-sessions.js";

const DAY = 86_400_000;
const row = (over: Partial<RefreshFamily>): RefreshFamily => ({
  id: "s", userId: "u", securityVersion: 1, authEpoch: 0, currentHash: "", uaBinding: "", userAgent: "",
  createdAt: 0, lastUsedAt: Date.now() - 40 * DAY, expiresAt: Date.now() - DAY, absoluteExpiresAt: Date.now() + DAY, ...over,
});
const activity = (rows: RefreshFamily[]) => accountActivity({ userId: "u", rows, version: 1, epoch: 0, currentId: "",
  describe: async () => ({ scope: "private" }) });

describe("when a session ended", () => {
  it("is its expiry if it simply ran out", async () => {
    const expired = row({});
    expect((await activity([expired])).ended[0]!.endedAt).toBe(expired.expiresAt);
  });
  it("is when the credentials changed, or its expiry if it was over by then", async () => {
    const now = Date.now();
    const live = row({ id: "live", expiresAt: now + DAY });
    const expired = row({ id: "expired" });
    for (const r of [live, expired]) { markEnded(r, 1, 0, now); r.securityVersion = 0; }
    // Marked again, by sign-in being turned off a week later say.
    for (const r of [live, expired]) { markEnded(r, 1, 0, now + 7 * DAY); r.revokedAt = now + 7 * DAY; }
    const ended = Object.fromEntries((await activity([live, expired])).ended.map((s) => [s.id, s.endedAt]));
    expect(ended).toEqual({ live: now, expired: expired.expiresAt });
  });
  it("is unknown if the credentials changed without the row hearing of it", async () => {
    for (const over of [{ securityVersion: 0 }, { authEpoch: -1 }]) {
      expect((await activity([row(over)])).ended[0]!.endedAt).toBeUndefined();
    }
  });
});

describe("noteAddress", () => {
  it("dates the first entry of a row from before the history, and caps the list", () => {
    const old = row({ ip: "10.0.0.1", lastUsedAt: 5 });
    noteAddress(old, "10.0.0.2", 9);
    expect(old.addresses).toEqual([{ ip: "10.0.0.2", firstSeenAt: 9, lastSeenAt: 9 }, { ip: "10.0.0.1", firstSeenAt: 5, lastSeenAt: 5 }]);
    noteAddress(old, "10.0.0.1", 12);
    expect(old.addresses![0]).toEqual({ ip: "10.0.0.1", firstSeenAt: 5, lastSeenAt: 12 });
    for (let i = 0; i < 40; i++) noteAddress(old, `10.1.0.${i}`, 20 + i);
    expect(old.addresses).toHaveLength(20);
    expect(old.ip).toBe("10.1.0.39");
  });
});
