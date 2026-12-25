import { expect, it } from "vitest";
import { ChatSchema, PrRecordSchema } from "@dispatch/shared";
import { prsBesideChats } from "./listed-prs.js";

const pr = (number: number, more: object) =>
  PrRecordSchema.parse({ key: `o/r#${number}`, repo: "o/r", number, url: "u", state: "merged", firstSeenAt: 1, lastChangedAt: 1, ...more });
const chat = (id: string, more: object = {}) => ChatSchema.parse({ id, projectId: "p1", title: id, createdAt: 1, ...more });

it("sends what the listed chats show, every open PR and every PR without a chat, and leaves the rest", () => {
  const records = [
    pr(1, { chatId: "listed" }),
    pr(2, { chatId: "older" }),
    pr(3, { chatId: "older", state: "open" }),
    pr(4, {}),
    pr(5, { chatId: "older" }),
    pr(6, { chatId: "older" }),
    pr(7, { chatId: "older" }),
    pr(8, { chatId: "older", state: "closed" }),
  ];
  const chats = [
    chat("listed"),
    chat("reviewer", { reviewOf: "o/r#5" }),
    // Reviewers from before `reviewOf` name their PR only in the label.
    chat("old reviewer", { purpose: { kind: "pr:review", label: "Reviewing PR #6 in o/r" } }),
    chat("names it", { prs: [{ number: 7, url: "u", branch: "b", repo: "o/r" }, { number: 8, url: "u", branch: "b" }] }),
  ];
  expect(prsBesideChats(records, chats).map((row) => row.number)).toEqual([1, 3, 4, 5, 6, 7]);
});
