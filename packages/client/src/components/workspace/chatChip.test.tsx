import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ChatChip } from "./ChatChip.js";

it("does not call a chat gone because it is not loaded", () => {
  // Every one of the 2,934 rows that said so on a real install had a chat, past the load cap.
  const html = renderToStaticMarkup(<ChatChip chatId="older" />);
  expect(html).not.toContain("gone");
  expect(html).toContain("Open chat");
});

it("still says when nobody opened it", () => {
  expect(renderToStaticMarkup(<ChatChip />)).toContain("unattributed");
});
