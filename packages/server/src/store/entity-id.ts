/**
 * What may become a path segment or a project id, and the errors for what may not.
 *
 * Its own module so `read-fault.ts` can tell a caller's bad id from a fault in
 * the store without importing the Store that imports it.
 */
import { basename } from "node:path";
import { GLOBAL_PROJECT_ID } from "@dispatch/shared";

/**
 * Every id that is allowed to become a path segment.
 *
 * Deliberately an ALLOWLIST, not a traversal check. `resolve`-then-`relative`
 * containment (what `Store.safeAssetPath` does for asset names) stops the
 * escapes — `../`, an absolute path, a UNC root, a drive-relative `a:b` — but
 * it happily admits `a/b` (a nested path where a flat id was meant, invisible
 * to the `listDir` that enumerates the namespace), `chat.json:evil` (a Windows
 * alternate data stream), and names with trailing dots or spaces that Windows
 * silently rewrites. An id is a nanoid or a hand-written slug, so nothing
 * legitimate needs any of those: all 368 ids in a real store — chats, projects,
 * agents and modes — match this, the longest of them 21 characters.
 *
 * 64 is not arbitrary: `slugifyConfigName` (services/project-config.ts) already
 * mints config-sourced agent and mode ids as `[a-z0-9-]` capped at 64, so the
 * other id-minting path in this codebase independently landed on a strict
 * subset of this. Comfortably above anything we generate, comfortably below
 * anything that could push a path near MAX_PATH.
 */
const ENTITY_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Whether `id` can be used as a path segment. Cheap; no filesystem access. */
export function isEntityId(id: unknown): id is string {
  return typeof id === "string" && ENTITY_ID.test(id);
}

/**
 * Raised when an id that is about to become a path is not one. Carries no path,
 * so echoing it back to a client cannot confirm what does or doesn't exist on
 * disk.
 */
export class InvalidEntityIdError extends Error {
  readonly statusCode = 400;
  constructor(readonly kind: string) {
    super(`invalid ${kind} id`);
    this.name = "InvalidEntityIdError";
  }
}

/**
 * Return `id` if it may become a path segment, else throw.
 *
 * THIS IS THE CHOKEPOINT. Ids reach the filesystem from two directions, and
 * both were unguarded: `:id` route params, where a single-segment percent-
 * encoded traversal survives Fastify's router (`GET /api/chats/..%2f..%2fx`
 * arrives as `id === "../../x"`), and REQUEST BODIES — `POST /api/projects`,
 * `/api/agents` and `/api/modes` all took `body.id` verbatim, which made the
 * WRITE side attacker-controlled too. Guarding here rather than at each route
 * means a new route, service or MCP tool cannot reintroduce it by forgetting.
 */
export function assertEntityId(kind: string, id: string): string {
  if (!isEntityId(id)) throw new InvalidEntityIdError(kind);
  // A NO-OP for anything the allowlist admits — there are no separators left to
  // strip. It is here for two reasons anyway.
  //
  // Structurally, it means the containment guarantee survives someone later
  // widening ENTITY_ID: whatever the regex comes to accept, what reaches the
  // path has no directory component.
  //
  // And practically, CodeQL's `js/path-injection` recognises `path.basename` as
  // a barrier but does NOT recognise a regex test as one. It tracked the taint
  // straight through `return id` and kept alert #27 open on `main` after the
  // real fix landed, with the flow running through this very function. A
  // standing false positive on a high-severity rule is not free: it red-gates
  // every future PR that touches these lines (which is how the original bug was
  // found), and it trains people to wave alerts through.
  return basename(id);
}

/**
 * Raised when the reserved project id is not available on this install.
 *
 * Fatal on purpose. The alternative is a boot that leaves a real project's
 * chats resolving to the synthesized global project — a silent posture change
 * on somebody's live conversations — and a log line nobody reads.
 *
 * Carries the message VERBATIM rather than wrapping it in advice. It used to
 * append "fix the underlying error and start again", which was true of the
 * migration this replaced and is wrong of a refusal: the fix is a procedure
 * the caller spells out, and a trailing sentence of generic consolation
 * landed after the numbered steps telling the reader to do something else.
 */
export class ReservedProjectIdError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ReservedProjectIdError";
  }
}

/**
 * Raised when a write targets the reserved pseudo-project, which has no row on
 * disk and must not acquire one. A 400 rather than a 403: the id is simply not
 * a project anybody may create or remove.
 */
export class ReservedProjectError extends Error {
  readonly statusCode = 400;
  constructor() {
    super(`"${GLOBAL_PROJECT_ID}" is reserved and cannot be created, edited or deleted`);
    this.name = "ReservedProjectError";
  }
}
