/**
 * Stop and a message the runtime is still holding. Codex holds one while it
 * compacts, and used to send it as a new turn once the stopped one had ended,
 * under an "Interrupted." that said nothing more would come.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

// One second is not enough for a broker over a real store when the machine is busy.
vi.setConfig({ expect: { poll: { timeout: 10_000 } } });

const STOPPED = { type: "turn-end", ok: false, subtype: "interrupted" } as const;

describe("stopping a turn with a message still waiting in the runtime", () => {
  let t: ScriptedBroker;
  /** What the runtime has been given and not started on. */
  let waiting: string[];
  /** `waiting` at the moment the runtime was told to stop. */
  let waitingAtStop: string[] | undefined;

  beforeEach(async () => {
    t = await scriptedBroker();
    await t.start();
    t.runtime().emit({ type: "init", sessionId: "s1", model: "gpt-5.6-sol" });
    await expect.poll(async () => (await t.rows("c1")).map((r) => r.kind)).toContain("system");
    waiting = ["and then this"];
    waitingAtStop = undefined;
    Object.assign(t.runtime(), {
      pending: () => waiting.length,
      dropPending: async () => void (waiting = []),
      interrupt: async () => {
        waitingAtStop = [...waiting];
        t.runtime().emit(STOPPED);
      },
    });
  });
  afterEach(() => t.dispose());

  /** The turn end has been handled, whichever way the chat went. */
  const turnEnded = () =>
    expect.poll(async () => (await t.rows("c1")).some((r) => r.kind === "result")).toBe(true);

  it("drops it, so the chat that says it was interrupted has nothing left to answer", async () => {
    expect(await t.broker.interrupt("c1")).toBe(true);
    await turnEnded();
    // Before the runtime ends the turn: that is when the message would go out.
    expect(waitingAtStop).toEqual([]);
    expect(t.events).toContainEqual({ type: "notice", chatId: "c1", level: "info", text: "Interrupted." });
    await expect.poll(() => t.broker.getStatus("c1")).toBe("idle");
  });

  it("keeps it when a pause stops the turn: a pause owes the chat its messages", async () => {
    await t.broker.pauseAll();
    await turnEnded();
    expect(waitingAtStop).toEqual(["and then this"]);
    expect(waiting).toEqual(["and then this"]);
  });

  it("keeps it when another message cuts in: nobody asked to drop the first", async () => {
    await t.broker.sendMessage("c1", "this first", { sendMode: "interrupt" });
    await turnEnded();
    expect(waitingAtStop).toEqual(["and then this"]);
    expect(waiting).toEqual(["and then this"]);
  });
});
