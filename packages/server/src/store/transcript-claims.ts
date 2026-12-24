/**
 * What each transcript says about worktrees, remembered across boots.
 *
 * Nothing here is a source of truth: every row can be rebuilt from the
 * transcript it describes, and is, the moment that file's size or mtime moves.
 * It exists because the rebuild is the expensive part. On the 2026-12-24 boot of
 * a 2,983-chat install the warm pass took 228 s, and re-reading 3.5 GB of
 * transcripts that had not changed since the last boot was about 150 of them.
 */
import type { StateDb } from "./db.js";

/** Migration 22. `size` + `mtime_ms` identify the file; `version` the parser that read it. */
export const TRANSCRIPT_CLAIMS_DDL = `
  CREATE TABLE transcript_claims (
    chat_id  TEXT PRIMARY KEY,
    size     INTEGER NOT NULL,
    mtime_ms REAL    NOT NULL,
    version  INTEGER NOT NULL,
    claims   TEXT    NOT NULL
  ) WITHOUT ROWID;
`;

/** The transcript a row was read from: same stamp, same answer. */
export interface TranscriptStamp {
  size: number;
  mtimeMs: number;
  version: number;
}

/** The saved claims (as JSON text), or null when none match this exact stamp. */
export function readTranscriptClaims(db: StateDb, chatId: string, at: TranscriptStamp): string | null {
  const row = db
    .prepare(
      "SELECT claims FROM transcript_claims WHERE chat_id = ? AND size = ? AND mtime_ms = ? AND version = ?",
    )
    .get(chatId, at.size, at.mtimeMs, at.version);
  return row ? String(row.claims) : null;
}

export function writeTranscriptClaims(
  db: StateDb,
  chatId: string,
  at: TranscriptStamp,
  claims: string,
): void {
  db.prepare(
    "INSERT OR REPLACE INTO transcript_claims (chat_id, size, mtime_ms, version, claims) VALUES (?, ?, ?, ?, ?)",
  ).run(chatId, at.size, at.mtimeMs, at.version, claims);
}

/** Drop the rows of chats that no longer exist. Returns how many went. */
export function pruneTranscriptClaims(db: StateDb, liveChatIds: readonly string[]): number {
  const r = db
    .prepare("DELETE FROM transcript_claims WHERE chat_id NOT IN (SELECT value FROM json_each(?))")
    .run(JSON.stringify(liveChatIds));
  return Number(r.changes);
}
