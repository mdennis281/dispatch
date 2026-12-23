import { describe, expect, it } from "vitest";
import { searchSettings } from "./search.js";

const sections = [
  {
    id: "chat",
    label: "Chat",
    groups: [
      { title: "Defaults", settings: [{ id: "chat.mode", label: "Default mode", keywords: "permission" }] },
      {
        title: "Claude Code",
        settings: [
          { id: "chat.claude.model", label: "Model", description: "What a new chat runs on." },
          { id: "chat.claude.effort", label: "Effort", keywords: "reasoning" },
        ],
      },
    ],
  },
  {
    id: "review",
    label: "Review & shipping",
    groups: [
      {
        title: "Reviewer · Claude Code",
        settings: [
          { id: "review.claude.model", label: "Reviewer model" },
          { id: "review.claude.effort", label: "Reviewer effort", keywords: "reasoning" },
        ],
      },
    ],
  },
  {
    id: "notifications",
    label: "Notifications",
    groups: [{ title: "Webhook", settings: [{ id: "notifications.webhook.url", label: "Webhook URL" }] }],
  },
];

const ids = (q: string) => searchSettings(sections, q).map((h) => [h.id, h.groups.flatMap((g) => g.settings.map((s) => s.id))]);

describe("searchSettings", () => {
  it("returns nothing for a blank query", () => {
    expect(searchSettings(sections, "   ")).toEqual([]);
  });

  it("finds the same setting kind across several sections", () => {
    expect(ids("effort")).toEqual([
      ["chat", ["chat.claude.effort"]],
      ["review", ["review.claude.effort"]],
    ]);
  });

  it("matches description and keywords, not only labels", () => {
    expect(ids("reasoning").map(([id]) => id)).toEqual(["chat", "review"]);
    expect(ids("runs on")).toEqual([["chat", ["chat.claude.model"]]]);
  });

  it("lets a section label narrow the hit", () => {
    // "chat model" must not pull in the reviewer's model, which only says "model".
    expect(ids("chat model")).toEqual([["chat", ["chat.claude.model"]]]);
  });

  it("lets a group title narrow the hit", () => {
    expect(ids("claude model")).toEqual([
      ["chat", ["chat.claude.model"]],
      ["review", ["review.claude.model"]],
    ]);
  });

  it("returns a whole section for its own name", () => {
    expect(ids("notifications")).toEqual([["notifications", ["notifications.webhook.url"]]]);
  });

  it("floats a section whose setting LABEL matched ahead of a keyword-only one", () => {
    // Chat's "Default mode" matches only through its keyword; the reviewer's
    // rows match "review" in their own label.
    const out = searchSettings(
      [
        { id: "a", label: "A", groups: [{ settings: [{ id: "a.1", label: "Thing", keywords: "review" }] }] },
        { id: "b", label: "B", groups: [{ settings: [{ id: "b.1", label: "Review rounds" }] }] },
      ],
      "review",
    ).map((h) => h.id);
    expect(out).toEqual(["b", "a"]);
  });

  it("counts the hits and points at the first in page order", () => {
    const [chat] = searchSettings(sections, "claude");
    expect(chat).toMatchObject({ id: "chat", count: 2, first: { id: "chat.claude.model" } });
  });

  it("drops groups with no matching setting", () => {
    const [chat] = searchSettings(sections, "effort");
    expect(chat!.groups.map((g) => g.title)).toEqual(["Claude Code"]);
  });

  it("requires every term and does not subsequence-match", () => {
    expect(searchSettings(sections, "webhook effort")).toEqual([]);
    expect(searchSettings(sections, "efrt")).toEqual([]);
  });
});
