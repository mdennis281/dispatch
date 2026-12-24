/**
 * CheckpointService — per-turn, NON-DESTRUCTIVE git checkpoints of a worktree so
 * a chat message can roll back CODE + conversation.
 *
 * Mechanics (no branch switch, working tree preserved):
 *   snapshot()  After an assistant turn we snapshot the CURRENT worktree content
 *               into a git tree and commit object, then point a hidden ref
 *               `refs/cm/checkpoints/<chatId>/<n>` at it. We never touch HEAD, the
 *               branch, the real index, or the working files. Capture is done via a
 *               throwaway temp index (GIT_INDEX_FILE) so `git add -A` + `write-tree`
 *               see the live worktree without disturbing the user's staging area.
 *               The messageId→ref mapping is persisted in checkpoints.json (Store)
 *               and a `checkpoint` domain event is published on the bus.
 *
 *   rollback()  Restore the worktree files to a checkpoint ref's tree, EXACTLY:
 *               tracked/modified files are overwritten with the snapshot content,
 *               files deleted since the snapshot are recreated, and files added
 *               since the snapshot are removed. Done through a temp index +
 *               `checkout-index`, so HEAD/branch/other refs are untouched — newer
 *               checkpoints survive. Returns the SDK session fork target (message
 *               uuid) so the SessionBroker can fork the conversation to match.
 *
 * All git work respects `.gitignore` (via `git add -A` / `--exclude-standard`), so
 * ignored trees like node_modules are never snapshotted or deleted.
 */
import { execBinary } from "./exec-binary.js";
import { rm, rmdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import type { Checkpoint } from "@dispatch/shared";
import type { Store } from "../store/index.js";
import type { EventBus } from "../bus.js";
import { KeyedMutex } from "../store/fsq.js";
import { pathKey } from "./path-key.js";
import { readFault } from "../store/read-fault.js";
import { logger } from "../log.js";

const log = logger("checkpoints");

/** Hidden ref namespace holding per-chat checkpoint commits. */
export const CHECKPOINT_REF_NS = "refs/cm/checkpoints";

/**
 * Rollback points kept per chat. Older ones lose their ref and their row.
 *
 * A checkpoint ref pins a whole commit — tree included — inside the USER'S
 * repository, and because the ref stays reachable `git gc` packs those objects
 * rather than pruning them. So they are permanent, they are invisible to any
 * accounting of the app's own data dir, and nothing bounded them: one repo here
 * carried 4,057 refs across 124 chats, and 81 MiB of its 97 MiB pack was objects
 * reachable from nothing but `refs/cm/checkpoints`.
 *
 * 200 is chosen to be far past what a human scrolls back through while still
 * bounding the tail. It is a per-chat cap rather than a global one because the
 * refs are namespaced per chat and a busy chat should not evict a quiet one's
 * history.
 */
export const MAX_CHECKPOINTS_PER_CHAT = 200;

/**
 * Refs per `update-ref --stdin` transaction. Bounded so one bad ref fails a
 * batch rather than the whole 9,600-ref backlog one repo here carried, and so a
 * single git process never holds `packed-refs.lock` for the entire sweep.
 */
const REF_DELETE_BATCH = 1000;

/** Dependencies injected into the service (store + bus; `gitBin` for tests). */
export interface CheckpointServiceDeps {
  store: Store;
  bus: EventBus;
  /** git executable (default "git"). */
  gitBin?: string;
  /** Rollback points kept per chat. Defaults to {@link MAX_CHECKPOINTS_PER_CHAT}. */
  maxPerChat?: number;
}

/** Everything needed to snapshot the worktree for one turn. */
export interface SnapshotInput {
  chatId: string;
  /** The transcript message id this checkpoint restores TO. */
  messageId: string;
  /** Absolute path to the worktree to snapshot. */
  worktreePath: string;
  /** SDK message uuid to fork/resume the session at on rollback. */
  sessionMessageUuid?: string;
}

/** Result of a rollback: the checkpoint restored + the conversation fork target. */
export interface RollbackResult {
  checkpoint: Checkpoint;
  ref: string;
  worktreePath: string;
  /** SDK message uuid the SessionBroker should fork the conversation at. */
  sessionMessageUuid?: string;
  /** Files that existed after the checkpoint and were removed to match it. */
  removed: string[];
}

/** Fixed identity so `commit-tree` never fails on a repo with no user config. */
const GIT_ENV = {
  GIT_AUTHOR_NAME: "Dispatch",
  GIT_AUTHOR_EMAIL: "cm@localhost",
  GIT_COMMITTER_NAME: "Dispatch",
  GIT_COMMITTER_EMAIL: "cm@localhost",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
} as const;

/** Config flags forced on every call for byte-exact, deterministic snapshots. */
const GIT_CONFIG_ARGS = [
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.safecrlf=false",
];

/**
 * git ref names allow a limited charset; map anything else to '-'. We deliberately
 * do NOT trim leading/trailing '-': nanoid ids can begin or end with '-', and
 * trimming would alias distinct chatIds (e.g. "-abc" and "abc") onto one ref
 * namespace — cross-contaminating `nextIndex` and `listCheckpointRefs`. A leading
 * '-' is safe here since it only ever appears mid-refname (after "refs/cm/…/").
 */
function sanitizeRefSegment(s: string): string {
  const cleaned = s.replace(/[^A-Za-z0-9_-]/g, "-");
  return cleaned.length > 0 ? cleaned : "chat";
}

export class CheckpointService {
  private readonly store: Store;
  private readonly bus: EventBus;
  private readonly gitBin: string;
  /** Serialize snapshot/rollback per chat so ref numbering never races. */
  private readonly locks = new KeyedMutex();

  private readonly maxPerChat: number;

  constructor(deps: CheckpointServiceDeps) {
    this.store = deps.store;
    this.bus = deps.bus;
    this.gitBin = deps.gitBin ?? "git";
    // Floor of 1: a zero or negative cap would delete the checkpoint the caller
    // just took, which is never what a misconfiguration should mean.
    this.maxPerChat = Math.max(1, deps.maxPerChat ?? MAX_CHECKPOINTS_PER_CHAT);
  }

  /* --------------------------------------------------------------- git glue */

  private async git(
    args: string[],
    cwd: string,
    extraEnv?: Record<string, string>,
  ): Promise<string> {
    const res = await execBinary(this.gitBin, [...GIT_CONFIG_ARGS, ...args], {
      cwd,
      env: extraEnv ? { ...GIT_ENV, ...extraEnv } : { ...GIT_ENV },
      stripFinalNewline: true,
    });
    return res.stdout;
  }

  /** Run git allowing a non-zero exit (returns stdout, empty on failure). */
  private async gitTry(args: string[], cwd: string): Promise<string> {
    const res = await execBinary(this.gitBin, [...GIT_CONFIG_ARGS, ...args], {
      cwd,
      env: { ...GIT_ENV },
      stripFinalNewline: true,
      reject: false,
    });
    return res.exitCode === 0 ? res.stdout : "";
  }

  /**
   * Run git, reporting whether it actually RAN and succeeded.
   *
   * {@link gitTry} cannot answer that: it returns `""` both for a command that
   * printed nothing and for one that never started. `update-ref -d` prints
   * nothing on SUCCESS, so the two are indistinguishable exactly where the
   * difference decides whether a ref was reclaimed or silently stranded. A
   * missing cwd doesn't even reach git — execa resolves with no exit code at
   * all — which this reports as failure along with a non-zero exit.
   */
  private async gitOk(args: string[], cwd: string): Promise<boolean> {
    const res = await execBinary(this.gitBin, [...GIT_CONFIG_ARGS, ...args], {
      cwd,
      env: { ...GIT_ENV },
      stripFinalNewline: true,
      reject: false,
    });
    return res.exitCode === 0;
  }

  /**
   * Delete one ref, trying each candidate checkout until one works.
   *
   * Checkpoint refs live in the repository's SHARED ref store, so any live
   * checkout of the right repo can delete any of them — which is what makes a
   * fallback meaningful rather than a guess. The recorded worktree is tried
   * first because it is known to be the right repo; the fallback exists because
   * that directory is routinely gone (WorktreeReaper removes the worktree of a
   * chat whose branch has landed and leaves the chat, and its rows, behind).
   */
  private async deleteRef(ref: string, cwds: Array<string | undefined>): Promise<boolean> {
    for (const cwd of cwds) {
      if (!cwd) continue;
      if (await this.gitOk(["update-ref", "-d", ref], cwd)) return true;
    }
    return false;
  }

  /** Allocate a fresh, absolute temp index path (git creates the file). */
  private tempIndexPath(): string {
    return join(tmpdir(), `cm-idx-${randomBytes(8).toString("hex")}`);
  }

  private refPrefix(chatId: string): string {
    return `${CHECKPOINT_REF_NS}/${sanitizeRefSegment(chatId)}`;
  }

  /** Next monotonic `<n>` for this chat's checkpoint refs (max existing + 1). */
  private async nextIndex(chatId: string, cwd: string): Promise<number> {
    const prefix = this.refPrefix(chatId);
    const out = await this.gitTry(
      ["for-each-ref", "--format=%(refname)", prefix],
      cwd,
    );
    let max = 0;
    for (const line of out.split("\n")) {
      const l = line.trim();
      if (!l.startsWith(`${prefix}/`)) continue;
      const seg = l.slice(prefix.length + 1);
      if (seg.includes("/")) continue;
      const n = Number.parseInt(seg, 10);
      if (Number.isFinite(n) && n > max) max = n;
    }
    return max + 1;
  }

  /* ---------------------------------------------------------------- snapshot */

  /**
   * Snapshot the current worktree content into a hidden checkpoint ref and record
   * the messageId→ref mapping. Non-destructive: HEAD, the branch, the real index,
   * and the working files are all left exactly as they were.
   */
  async snapshot(input: SnapshotInput): Promise<Checkpoint> {
    const { chatId, messageId, worktreePath, sessionMessageUuid } = input;
    return this.locks.run(`cp:${chatId}`, async () => {
      const tmpIndex = this.tempIndexPath();
      let commit: string;
      let ref: string;
      try {
        const env = { GIT_INDEX_FILE: tmpIndex };
        // Stage the entire live worktree into a throwaway index, then hash it.
        await this.git(["add", "-A"], worktreePath, env);
        const tree = await this.git(["write-tree"], worktreePath, env);
        // Parent on HEAD when the repo has a commit (keeps context; refs pin it
        // alive regardless). A commit-less repo just gets a parentless snapshot.
        const head = await this.gitTry(
          ["rev-parse", "--verify", "--quiet", "HEAD"],
          worktreePath,
        );
        const commitArgs = ["commit-tree", tree];
        if (head) commitArgs.push("-p", head);
        commitArgs.push("-m", `cm checkpoint ${chatId} ${messageId}`);
        commit = await this.git(commitArgs, worktreePath);
        const n = await this.nextIndex(chatId, worktreePath);
        ref = `${this.refPrefix(chatId)}/${n}`;
        await this.git(["update-ref", ref, commit], worktreePath);
      } finally {
        await rm(tmpIndex, { force: true }).catch(() => {});
      }

      const cp: Checkpoint = {
        messageId,
        chatId,
        ref,
        sessionMessageUuid,
        worktreePath,
        createdAt: Date.now(),
      };
      const saved = await this.store.saveCheckpoint(cp);
      // AFTER the save, so the cap counts the checkpoint we just took and the
      // window slides by one instead of the newest row racing its own eviction.
      // Best-effort: a repo that will not let go of an old ref is a disk-space
      // problem, and it must not fail the snapshot that already landed.
      await this.enforceCap(chatId, worktreePath).catch(log.swallow("old checkpoints not evicted", { chatId }));
      this.bus.publish({ type: "checkpoint", chatId, messageId, ref });
      return saved;
    });
  }

  /**
   * Retire rollback points past {@link maxPerChat}, oldest first.
   *
   * Driven from the STORE's rows rather than from `for-each-ref`, because the
   * rows are what the UI offers a human — so the ref and the row go together and
   * a freshly loaded chat can never show a rollback button for a ref that is
   * gone. A row whose ref git no longer knows about is dropped anyway: it is
   * already dead, and keeping it would make the cap unreachable.
   *
   * That holds for the STORE, not for a client that loaded the chat earlier:
   * `stores/checkpoints.ts` hydrates once and only ever appends, and nothing
   * publishes a retirement, so an open page keeps rendering an anchor retired
   * underneath it and clicking it 404s until the chat is reselected. Closing
   * that needs a `checkpoint-retired` event and a `remove` on the client store —
   * deliberately not in this change, which is about the refs. It takes a chat at
   * the 200-turn cap with the page open to reach.
   *
   * Each ref is deleted in the worktree its checkpoint was TAKEN in, FALLING
   * BACK to the worktree of the snapshot that just landed. A chat's rows do not
   * all name the same directory — chats move between checkouts and the reaper
   * removes the old one underneath them — and testing `cp.worktreePath ||
   * fallback` only covers an EMPTY path, not a dead one. Without the retry a
   * retired row whose worktree is gone drops the row and strands the ref, so
   * the cap would bound the rows and not the refs: the opposite of the point.
   *
   * The row goes whether or not the ref did. `fallbackCwd` is the worktree
   * `snapshot` just ran four git commands in, so a failure of both means the
   * repository is unreachable — and keeping rows for refs we can never reach
   * would let the cap stop bounding anything at all.
   */
  private async enforceCap(chatId: string, fallbackCwd: string): Promise<void> {
    const all = await this.store.getCheckpoints(chatId); // ascending, oldest first
    const excess = all.length - this.maxPerChat;
    if (excess <= 0) return;
    for (const cp of all.slice(0, excess)) {
      await this.deleteRef(cp.ref, [cp.worktreePath, fallbackCwd]);
      await this.store.deleteCheckpoint(chatId, cp.messageId);
    }
  }

  /**
   * Drop every checkpoint ref a chat owns. Call BEFORE `store.deleteChat`.
   *
   * Deleting a chat used to drop its `checkpoint` rows and nothing else, which
   * left the refs — and so the commits and trees they pin — in the user's
   * repository forever, with the only record of where they came from gone. They
   * are unreachable from any branch but not unreferenced, so no amount of
   * `git gc` reclaims them and no tool reports them.
   *
   * Ordering is the whole point: the rows are the only map from a chat to the
   * worktrees its refs live in, so this must run while they still exist.
   *
   * PASS `fallbackCwd` — the project's primary checkout. It is not an optional
   * nicety: WorktreeReaper removes the worktree of any chat whose branch has
   * landed while leaving the chat and its rows intact, so for a chat deleted
   * some time after its work merged, EVERY recorded path is already gone. With
   * only those to go on this finds nothing, returns empty, and the refs it
   * exists to reclaim stay in the repository — after which `deleteChat` drops
   * the rows and the last record of where they were goes too. Refs are shared
   * repo-wide, so the primary checkout can always delete them.
   *
   * Returns the refs actually deleted. Best-effort — a repo that has itself been
   * moved or removed simply has nothing to clean, and that must not block
   * deleting the chat.
   */
  async forget(chatId: string, fallbackCwd?: string): Promise<string[]> {
    // The SAME per-chat lock `snapshot` and `rollback` take. The auto-checkpoint
    // subscriber fires detached (`void (async () => …)()` in services/container)
    // and `git add -A` on a real worktree is not instant, so deleting a chat
    // moments after its last turn can otherwise sweep while a snapshot is still
    // running — and the ref that snapshot goes on to write would be orphaned by
    // the `deleteChat` that follows. Waiting here means the sweep sees it.
    return this.locks.run(`cp:${chatId}`, () => this.sweepRefs(chatId, fallbackCwd));
  }

  /** {@link forget}'s body, minus the lock — the caller already holds it. */
  private async sweepRefs(chatId: string, fallbackCwd?: string): Promise<string[]> {
    const all = await this.store.getCheckpoints(chatId).catch(readFault("checkpoint list", { chatId }, []));
    const deleted: string[] = [];
    // One pass per distinct worktree. `update-ref -d` needs SOME checkout of the
    // repo to run in, and a chat that moved worktrees mid-life has refs recorded
    // against each — deduped so a chat with 200 checkpoints in one worktree
    // doesn't spawn 200 identical prefix sweeps, and filtered to directories
    // that still exist so a reaped worktree costs nothing instead of a git spawn
    // per entry that can only fail.
    const cwds = new Set<string>();
    for (const cp of all) {
      if (cp.worktreePath && existsSync(cp.worktreePath)) cwds.add(cp.worktreePath);
    }
    if (fallbackCwd && existsSync(fallbackCwd)) cwds.add(fallbackCwd);
    for (const cwd of cwds) {
      // Re-listed per worktree rather than trusting the rows: `nextIndex` can
      // have allocated a ref whose store write never landed (a crash between the
      // two), and those orphans are exactly what nothing else will ever collect.
      for (const ref of await this.listCheckpointRefs(chatId, cwd)) {
        // `gitOk`, not `gitTry`: this is the return value's only claim, and
        // `gitTry` reports "" for a successful `update-ref -d` and a failed one
        // alike. Counting a ref that survived (a concurrent gc holding
        // packed-refs.lock, a read-only ref store) as reclaimed would report the
        // leak as fixed at the exact moment the rows recording where it lives
        // are about to be dropped. A ref that fails here is simply not claimed —
        // the next cwd in the loop re-lists and retries it.
        if (await this.gitOk(["update-ref", "-d", ref], cwd)) deleted.push(ref);
      }
    }
    return deleted;
  }

  /* ------------------------------------------------- removed-worktree cleanup */

  /**
   * Drop every checkpoint taken in `worktreePath`, rows AND refs, once that
   * worktree has been removed. `repoCwd` is any live checkout of the same
   * repository (the primary one, in practice): refs are shared repo-wide, and
   * the worktree itself is by definition no longer there to run git in.
   *
   * A checkpoint in a removed worktree does nothing useful. `rollback` restores
   * files INTO the recorded directory and throws when it is gone, before
   * `broker.fork` ever runs, so the conversation rewind that
   * `sessionMessageUuid` would drive is unreachable too. Meanwhile its ref pins
   * a whole commit and tree that `git gc` can never collect: on one install,
   * 13,031 of 24,806 rows were exactly this.
   *
   * Rows are matched by {@link pathKey}, not by string: `chat.worktrees[0]` and
   * the path a caller hands `WorktreeService.remove()` can differ in case and in
   * trailing separators.
   */
  async forgetWorktree(
    worktreePath: string,
    repoCwd: string,
  ): Promise<{ rows: number; refs: number }> {
    const key = pathKey(worktreePath);
    const groups = (await this.store.listCheckpointWorktrees()).filter(
      (g) => pathKey(g.worktreePath) === key,
    );
    let rows = 0;
    let refs = 0;
    for (const g of groups) {
      // The per-chat lock `snapshot` holds, so a snapshot that was mid-flight in
      // this worktree when it was removed lands its row BEFORE we read the rows —
      // otherwise its ref would be written after the sweep and orphaned.
      const r = await this.locks.run(`cp:${g.chatId}`, () => this.retireGroups([g], repoCwd));
      rows += r.rows;
      refs += r.refs;
    }
    return { rows, refs };
  }

  /**
   * Retire every checkpoint whose recorded worktree no longer exists on disk.
   *
   * The backstop for {@link forgetWorktree}: it catches worktrees removed
   * without going through `WorktreeService.remove()` (a `git worktree remove`
   * an agent ran itself, a directory deleted by hand) and the rows that piled up
   * before that hook existed.
   *
   * `repoFor` maps a chat to its project's primary checkout. A chat it cannot
   * place, or whose checkout is ALSO missing, is skipped rather than having its
   * rows dropped: the rows are the only record of which refs to delete, and a
   * repository that vanished along with the worktree is more likely a drive
   * that is offline than one that is gone.
   *
   * Refs are deleted per REPOSITORY, not per chat — one `update-ref --stdin`
   * transaction rewrites `packed-refs` once, where a spawn per ref would rewrite
   * a multi-megabyte file ten thousand times.
   */
  async sweepMissingWorktrees(
    repoFor: (chatId: string) => Promise<string | null>,
  ): Promise<{ rows: number; refs: number; skipped: number }> {
    const byRepo = new Map<string, Array<{ chatId: string; worktreePath: string }>>();
    let skipped = 0;
    const exists = new Map<string, boolean>();
    for (const g of await this.store.listCheckpointWorktrees()) {
      let present = exists.get(g.worktreePath);
      if (present === undefined) {
        present = existsSync(g.worktreePath);
        exists.set(g.worktreePath, present);
      }
      if (present) continue;
      const repo = await repoFor(g.chatId).catch(() => null);
      if (!repo || !existsSync(repo)) {
        skipped += g.count;
        continue;
      }
      const list = byRepo.get(repo) ?? [];
      list.push(g);
      byRepo.set(repo, list);
    }
    let rows = 0;
    let refs = 0;
    // No per-chat lock here, deliberately. `snapshot` only ever writes into a
    // chat's CURRENT worktree, which exists, so it never adds rows to a group
    // this selected; and `enforceCap` retiring the same old rows concurrently
    // is harmless, since deleting a ref that is already gone succeeds.
    for (const [repo, groups] of byRepo) {
      const r = await this.retireGroups(groups, repo);
      rows += r.rows;
      refs += r.refs;
      skipped += r.skipped;
    }
    return { rows, refs, skipped };
  }

  /**
   * Delete the refs of every row in `groups`, then — only if git accepted that —
   * the rows. A failed transaction (a concurrent gc holding `packed-refs.lock`)
   * keeps the rows so the next sweep can retry: dropping them first would lose
   * the only map to refs that are still pinning objects.
   */
  private async retireGroups(
    groups: Array<{ chatId: string; worktreePath: string }>,
    repoCwd: string,
  ): Promise<{ rows: number; refs: number; skipped: number }> {
    if (!groups.length || !existsSync(repoCwd)) {
      return { rows: 0, refs: 0, skipped: 0 };
    }
    const wanted = new Set<string>();
    const counts: number[] = [];
    for (const g of groups) {
      const cps = await this.store.getCheckpointsIn(g.chatId, g.worktreePath);
      counts.push(cps.length);
      for (const cp of cps) wanted.add(cp.ref);
    }
    // Only the refs git actually has. Deleting a missing ref would succeed
    // anyway; listing first is what makes the logged count a count of objects
    // freed rather than of rows read.
    const live = new Set(
      (await this.gitTry(["for-each-ref", "--format=%(refname)", CHECKPOINT_REF_NS], repoCwd))
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean),
    );
    const doomed = [...wanted].filter((ref) => live.has(ref));
    if (!(await this.deleteRefs(doomed, repoCwd))) {
      return { rows: 0, refs: 0, skipped: counts.reduce((a, b) => a + b, 0) };
    }
    let rows = 0;
    for (const g of groups) rows += await this.store.deleteCheckpointsIn(g.chatId, g.worktreePath);
    return { rows, refs: doomed.length, skipped: 0 };
  }

  /** Delete refs in `update-ref --stdin` transactions. True only if all landed. */
  private async deleteRefs(refs: string[], cwd: string): Promise<boolean> {
    for (let i = 0; i < refs.length; i += REF_DELETE_BATCH) {
      const input = refs
        .slice(i, i + REF_DELETE_BATCH)
        .map((ref) => `delete ${ref}\n`)
        .join("");
      const res = await execBinary(this.gitBin, [...GIT_CONFIG_ARGS, "update-ref", "--stdin"], {
        cwd,
        env: { ...GIT_ENV },
        input,
        reject: false,
      });
      if (res.exitCode !== 0) return false;
    }
    return true;
  }

  /* ---------------------------------------------------------------- rollback */

  /**
   * Restore the worktree to the checkpoint recorded for `messageId`, and return
   * the conversation fork target. Newer checkpoint refs are preserved (we only
   * ever read the target ref and rewrite working files — never touch HEAD/refs).
   */
  async rollback(chatId: string, messageId: string): Promise<RollbackResult> {
    const cp = await this.store.getCheckpoint(chatId, messageId);
    if (!cp) {
      throw new Error(
        `No checkpoint for chat ${chatId} at message ${messageId}`,
      );
    }
    const worktreePath = cp.worktreePath;
    if (!worktreePath) {
      throw new Error(`Checkpoint ${cp.ref} has no worktreePath to restore`);
    }
    return this.locks.run(`cp:${chatId}`, async () => {
      const removed = await this.restoreTree(cp.ref, worktreePath);
      return {
        checkpoint: cp,
        ref: cp.ref,
        worktreePath,
        sessionMessageUuid: cp.sessionMessageUuid,
        removed,
      };
    });
  }

  /**
   * Make the worktree match `ref`'s tree exactly. Returns the paths that were
   * present after the checkpoint and had to be deleted to match it.
   */
  private async restoreTree(ref: string, cwd: string): Promise<string[]> {
    const target = await this.lsTree(ref, cwd);
    const current = await this.lsCurrentFiles(cwd);

    const tmpIndex = this.tempIndexPath();
    try {
      const env = { GIT_INDEX_FILE: tmpIndex };
      // Load the snapshot tree into a temp index and write every file back out,
      // overwriting modifications and recreating anything deleted since.
      await this.git(["read-tree", `${ref}^{tree}`], cwd, env);
      await this.git(["checkout-index", "-a", "-f"], cwd, env);
    } finally {
      await rm(tmpIndex, { force: true }).catch(() => {});
    }

    // Remove files that exist now but weren't in the snapshot (post-checkpoint
    // additions). Ignored files never appear in `current`, so they're left alone.
    const removed: string[] = [];
    for (const rel of current) {
      if (target.has(rel)) continue;
      try {
        await rm(join(cwd, rel), { force: true });
        removed.push(rel); // only report a file we actually deleted
      } catch {
        /* e.g. a Windows lock held by a runner — leave it, don't claim removal */
      }
    }
    // Removing a file can leave its (now-empty) parent dirs behind; git ignores
    // empty dirs but they show in the file tree / Monaco. Prune them bottom-up.
    await this.pruneEmptyDirs(cwd, removed);
    return removed;
  }

  /**
   * Best-effort removal of directories left empty by deletions. `rmdir` (non-
   * recursive) fails on a non-empty dir — exactly the guard we want, so a dir
   * still holding snapshot files is kept. Deepest-first so children go before parents.
   */
  private async pruneEmptyDirs(cwd: string, removed: string[]): Promise<void> {
    const dirs = new Set<string>();
    for (const rel of removed) {
      let d = dirname(rel);
      while (d && d !== "." && d !== "/" && !d.startsWith("..")) {
        dirs.add(d);
        const parent = dirname(d);
        if (parent === d) break;
        d = parent;
      }
    }
    const ordered = [...dirs].sort(
      (a, b) => b.split(/[\\/]/).length - a.split(/[\\/]/).length,
    );
    for (const rel of ordered) {
      await rmdir(join(cwd, rel)).catch(() => {});
    }
  }

  /** Paths (repo-relative, '/'-separated) contained in a ref's tree. */
  private async lsTree(ref: string, cwd: string): Promise<Set<string>> {
    const out = await this.git(
      ["ls-tree", "-r", "-z", "--name-only", ref],
      cwd,
    );
    return new Set(out.split("\0").filter((p) => p.length > 0));
  }

  /** Tracked + untracked (non-ignored) files currently present in the worktree. */
  private async lsCurrentFiles(cwd: string): Promise<string[]> {
    const out = await this.git(
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      cwd,
    );
    return [...new Set(out.split("\0").filter((p) => p.length > 0))];
  }

  /* ------------------------------------------------------------- accessors */

  /** Full checkpoint-ref names for a chat, ascending by index (for UI/tests). */
  async listCheckpointRefs(chatId: string, cwd: string): Promise<string[]> {
    const prefix = this.refPrefix(chatId);
    const out = await this.gitTry(
      ["for-each-ref", "--format=%(refname)", prefix],
      cwd,
    );
    return out
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith(`${prefix}/`))
      .sort((a, b) => {
        const na = Number.parseInt(a.slice(prefix.length + 1), 10) || 0;
        const nb = Number.parseInt(b.slice(prefix.length + 1), 10) || 0;
        return na - nb;
      });
  }
}
