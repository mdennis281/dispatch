/** What the model was given at a start, for the `init` row: written on the transcript once, and pointed at while it stays the same. */
import { createHash } from "node:crypto";
import { withRuntimeMcpReport, type SentContext } from "@dispatch/shared";
import type { LiveSession } from "./live-session.js";

export class SentContexts {
  /**
   * Per chat, a digest of the sent context last written in full and the init
   * row holding it — outlives the LiveSession on purpose, since a resume is a
   * new one; dropped with the chat (`drop`). See `takeSentContext`.
   */
  private readonly lastSentContext = new Map<string, { key: string; rowId: string }>();

  /** The chat is gone, and the row it would point at may be too. */
  forget(chatId: string): void {
    this.lastSentContext.delete(chatId);
  }

  /**
   * Hand the session's sent context to the init row that is about to be
   * written, at most once per `buildOptions` — see `pendingSentContext`.
   * The runtime's own init report fills in which tools each server exposed.
   */
  takeSentContext(
    session: LiveSession,
    rowId: string,
    tools: unknown,
    mcpStatus: unknown,
  ): { sentContext?: SentContext } {
    const pending = session.pendingSentContext;
    if (!pending) return {};
    session.pendingSentContext = undefined;
    const mcpServers = withRuntimeMcpReport(pending.mcpServers, tools, mcpStatus);
    // Identical prompt to the last one this process wrote for the chat → point
    // at that row instead of writing 50KB again. The idle sweep stops and
    // resumes sessions all day, and every resume rebuilds the same prompt. Per
    // process, so a server restart writes it once more — the price of not
    // putting a hash on the chat record.
    // A digest, not the JSON itself: held per chat for the life of the process,
    // the raw key would keep ~50KB of prompt resident per chat ever resumed.
    const key = createHash("sha256")
      .update(JSON.stringify(pending.sections.map((s) => [s.id, s.label, s.text])))
      .digest("base64");
    const prior = this.lastSentContext.get(session.chatId);
    if (prior?.key === key) {
      return {
        sentContext: {
          ...pending,
          sameAs: prior.rowId,
          sections: pending.sections.map((s) => ({ ...s, text: "" })),
          mcpServers,
        },
      };
    }
    this.lastSentContext.set(session.chatId, { key, rowId });
    return { sentContext: { ...pending, mcpServers } };
  }
}
