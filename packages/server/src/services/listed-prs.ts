/**
 * Which tracked PRs go with a list of chats: `GET /api/prs/listed`.
 *
 * The catalog never drops a PR, and every client read it whole on each connect:
 * 3,650 rows and 3.6 MB on the install this was measured on. 2,765 of those are of
 * chats past the load cap, which no screen draws at connect. Without them it is 0.9 MB.
 */
import { prRecordKey, reviewTargetKey, type Chat, type PrRecord } from "@dispatch/shared";

/** The chats' own PRs and the ones they review, every open PR, and every PR no chat opened. */
export function prsBesideChats(
  records: readonly PrRecord[],
  chats: readonly Chat[],
): PrRecord[] {
  const ids = new Set(chats.map((chat) => chat.id));
  // By key as well as by `chatId`: a reviewer did not open the PR it reads.
  const keys = new Set(chats.flatMap((chat) => [
    reviewTargetKey(chat),
    ...chat.prs.map((ref) => (ref.repo ? prRecordKey(ref.repo, ref.number) : null)),
  ]));
  return records.filter((pr) => pr.state === "open" || !pr.chatId || ids.has(pr.chatId) || keys.has(pr.key));
}
