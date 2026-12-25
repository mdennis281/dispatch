/**
 * Who each worktree belongs to (`worktree`).
 */
import { WorktreeRecordSchema, type WorktreeRecord } from "@dispatch/shared";
import { StateTable } from "./state-table.js";

export class WorktreeTable extends StateTable {
  /**
   * How stale a worktree's `lastSeenAt` may get before a sighting rewrites it.
   *
   * Because of this, `lastSeenAt` is never much older than the last `list()`,
   * so it can't tell you how long a tree has sat idle. WorktreeReaper's grace
   * gate once read it that way and blocked every tree, forever.
   */
  private static readonly LAST_SEEN_REFRESH_MS = 5 * 60_000;

  /** Upsert by path, preserving `seq` (and therefore roster order). */
  private putWorktreeRow(rec: WorktreeRecord): void {
    this.db
      .prepare(
        "INSERT INTO worktree (path, project_id, body) VALUES (?, ?, ?)" +
          " ON CONFLICT(path) DO UPDATE SET project_id = excluded.project_id, body = excluded.body",
      )
      .run(rec.path, rec.projectId, JSON.stringify(rec));
  }

  private worktreeRows(): WorktreeRecord[] {
    return this.rows("SELECT body FROM worktree ORDER BY seq").map((r) =>
      WorktreeRecordSchema.parse(JSON.parse(r.body as string)),
    );
  }

  /**
   * Worktree ATTRIBUTION records, keyed by canonical path.
   *
   * Deliberately not a cache of `git worktree list` — existence is git's
   * answer, re-read on every list. What lives here is what git can't tell us:
   * which chat cut the tree, how (ui/tool/harness/external), and when. Callers
   * canonicalize the path before it gets here; the store treats it as opaque.
   */
  async listWorktreeRecords(): Promise<WorktreeRecord[]> {
    return this.worktreeRows();
  }
  async getWorktreeRecord(path: string): Promise<WorktreeRecord | null> {
    const row = this.db.prepare("SELECT body FROM worktree WHERE path = ?").get(path);
    return row ? WorktreeRecordSchema.parse(JSON.parse(row.body as string)) : null;
  }
  async saveWorktreeRecord(rec: WorktreeRecord): Promise<WorktreeRecord> {
    const validated = WorktreeRecordSchema.parse(rec);
    this.putWorktreeRow(validated);
    return validated;
  }
  async deleteWorktreeRecord(path: string): Promise<void> {
    this.db.prepare("DELETE FROM worktree WHERE path = ?").run(path);
  }

  /**
   * Reconcile one project's rows against what git currently reports.
   *
   * The plan is computed from a READ and only then applied, so a sync that
   * changes nothing takes no write lock at all — `list()` runs on every panel
   * refresh, branch lookup and subApp launch, and grabbing the database's write
   * lock dozens of times a minute to change nothing would contend with the other
   * instance for no reason. Nothing awaits between the read and the apply, so no
   * other in-process caller can interleave with it.
   *
   * A path git has never reported before is back-filled as `external`
   * (unattributed, but VISIBLE — the whole point). A row for this project that
   * git no longer reports is DELETED: git is the authority on existence, and a
   * tombstone would only accumulate and then collide with a path that gets
   * reused. `live` is always the parse of a SUCCESSFUL `git worktree list`, so
   * a repo we merely failed to read never reaches this method.
   */
  async syncWorktreeRecords(
    projectId: string,
    live: Array<{ path: string; branch: string }>,
    opts: { now?: number; key?: (p: string) => string } = {},
  ): Promise<WorktreeRecord[]> {
    const now = opts.now ?? Date.now();
    const key = opts.key ?? ((p: string) => p);
    // Every project's rows, not just this one's: the match below is by
    // NORMALIZED path across the whole roster, so a tree already attributed to
    // another project is found and updated in place rather than duplicated.
    const existing = this.worktreeRows();
    const byKey = new Map(existing.map((r) => [key(r.path), r] as const));
    const liveKeys = new Set(live.map((w) => key(w.path)));

    const upserts: WorktreeRecord[] = [];
    for (const w of live) {
      const prev = byKey.get(key(w.path));
      if (!prev) {
        const rec = WorktreeRecordSchema.parse({
          path: w.path,
          projectId,
          branch: w.branch,
          origin: "external",
          createdAt: now,
          lastSeenAt: now,
        });
        upserts.push(rec);
        byKey.set(key(w.path), rec);
        continue;
      }
      // Bumping `lastSeenAt` on every sighting would make every list() a write.
      // Refresh it only when the row is stale or has changed branch (a worktree
      // can be re-pointed with `git switch`).
      const stale = now - prev.lastSeenAt > WorktreeTable.LAST_SEEN_REFRESH_MS;
      if (prev.branch !== w.branch || stale) {
        const next = WorktreeRecordSchema.parse({ ...prev, branch: w.branch, lastSeenAt: now });
        upserts.push(next);
        byKey.set(key(w.path), next);
      }
    }
    const gone = existing
      .filter((r) => r.projectId === projectId && !liveKeys.has(key(r.path)))
      .map((r) => r.path);

    if (upserts.length === 0 && gone.length === 0) return existing;
    this.db.tx(() => {
      for (const rec of upserts) this.putWorktreeRow(rec);
      const del = this.db.prepare("DELETE FROM worktree WHERE path = ?");
      for (const path of gone) del.run(path);
    });
    return this.worktreeRows();
  }

  /**
   * Upsert by path: `create` fields apply ONLY when the row is new, `update`
   * always.
   *
   * The split is what stops the detector's sweep from downgrading a row it
   * didn't write — a tree created through the tool is `origin: "tool"` with a
   * known chat, and a later reconcile pass that merely re-saw it in
   * `git worktree list` must not restate it as `external` and orphan it.
   *
   * The read and the write are ONE synchronous transaction; the read-then-save
   * shape a caller would otherwise hand-roll interleaves with that same sweep
   * and loses whichever attribution lost the race.
   */
  async upsertWorktreeRecord(
    path: string,
    create: Omit<WorktreeRecord, "path" | "createdAt" | "lastSeenAt">,
    update: Partial<Omit<WorktreeRecord, "path">> = {},
  ): Promise<WorktreeRecord> {
    return this.db.tx(() => {
      const row = this.db.prepare("SELECT body FROM worktree WHERE path = ?").get(path);
      const prev = row ? WorktreeRecordSchema.parse(JSON.parse(row.body as string)) : undefined;
      const now = Date.now();
      const result = WorktreeRecordSchema.parse({
        ...(prev ?? { ...create, createdAt: now }),
        lastSeenAt: now,
        ...update,
        path,
      });
      this.putWorktreeRow(result);
      return result;
    });
  }
}
