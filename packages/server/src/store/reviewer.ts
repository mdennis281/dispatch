/**
 * The PR reviewer's machine account, in `reviewer.json`.
 */
import { rm } from "node:fs/promises";
import { ReviewerCredentialSchema, type ReviewerCredential } from "@dispatch/shared";
import { readJson, writeJsonAtomic, type KeyedMutex } from "./fsq.js";
import type { StorePaths } from "./paths.js";

export class ReviewerFile {
  constructor(
    private readonly paths: StorePaths,
    private readonly mutex: KeyedMutex,
  ) {}

  /**
   * The reviewer's machine account, token included. **Server-side only** — every
   * route that answers with this must redact it through `reviewerStatus()`.
   *
   * A malformed file reads as "not configured" rather than throwing. The
   * alternative is an unparseable credential taking the whole config view down,
   * and the recovery from "not configured" is the same setup panel you would
   * need anyway.
   */
  async getReviewer(): Promise<ReviewerCredential | null> {
    const raw = await readJson(this.paths.reviewerFile());
    if (raw === undefined) return null;
    const parsed = ReviewerCredentialSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  async saveReviewer(cred: ReviewerCredential): Promise<ReviewerCredential> {
    const validated = ReviewerCredentialSchema.parse(cred);
    await this.mutex.run("reviewer", () =>
      writeJsonAtomic(this.paths.reviewerFile(), validated),
    );
    return validated;
  }

  /** Forget the account. Removing the file, not blanking it — a file holding an
   *  empty token is indistinguishable from a corrupt one on the next read. */
  async clearReviewer(): Promise<void> {
    await this.mutex.run("reviewer", async () => {
      await rm(this.paths.reviewerFile(), { force: true });
    });
  }
}
