/**
 * A `user` row DISPATCH sent on its own must not be attributed to the human:
 * no bubble, and no "You" in the header above the card. See the peer and
 * channel tests for the other two authors.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MessagePart } from "@dispatch/shared";
import { UserRow } from "./UserRow.js";
import { SPEECH_BUBBLE } from "./ComposedParts.js";

const render = (parts: MessagePart[]): string =>
  renderToStaticMarkup(
    <UserRow
      chatId="c1"
      row={{ kind: "user", id: "u1", chatId: "c1", ts: 1_700_000_000_000, text: "x", parts }}
    />,
  );
const brief: MessagePart = { kind: "brief", label: "Scheduled run #16", text: "Run #16." };
const saysYou = (html: string): boolean => />You</.test(html);

describe("user row app authorship", () => {
  it("names Dispatch on a turn it wrote entirely", () => {
    const html = render([brief, { kind: "context", label: "1 memory", text: "…" }]);
    expect(saysYou(html)).toBe(false);
    expect(html).toContain(">Dispatch<");
    expect(html).not.toContain(SPEECH_BUBBLE);
  });

  it("gives a schedule's saved prompt the card, with its line breaks kept", () => {
    const html = render([brief, { kind: "instructions", label: "Scheduled prompt", text: "one\ntwo" }]);
    expect(saysYou(html)).toBe(false);
    expect(html).not.toContain(SPEECH_BUBBLE);
    expect(html).toContain("Scheduled prompt");
    expect(html).toContain("one\ntwo");
  });

  it("stays the human's when the brief reports their answer on a card", () => {
    const html = render([
      { kind: "brief", label: "Revised review", text: "- **Comment:** still misaligned", humanAction: true },
    ]);
    expect(saysYou(html)).toBe(true);
    expect(html).not.toContain(SPEECH_BUBBLE);
  });

  it("stays the human's when they typed part of it", () => {
    const html = render([brief, { kind: "instructions", label: "What I want", text: "fix it" }]);
    expect(saysYou(html)).toBe(true);
    expect(html).toContain(SPEECH_BUBBLE);
  });
});
