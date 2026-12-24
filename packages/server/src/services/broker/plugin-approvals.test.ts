/** How a plugin's approval card ends, beyond what `session-broker.plugin-approval.test.ts` pins: the chat's status and the audit. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

let t: ScriptedBroker;
afterEach(async () => {
  vi.restoreAllMocks();
  await t.dispose();
});

const origin = { pluginId: "weather", pluginName: "Weather" };
const owner = { owner: true, name: "sam" };
const raise = (title = "Restart the station?") => t.broker.requestPluginApproval("c1", origin, { title });
const status = () => t.broker.getStatus("c1");

describe("a plugin's approval card", () => {
  it("lets the turn run on after the last card, as a tool call or an answer", async () => {
    t = await scriptedBroker();
    await t.start();
    const [first, second] = [raise(), raise("And the pump?")];
    const [a, b] = t.broker.pendingPermissionSnapshot();
    expect(t.broker.answerPluginApproval(a!.id, "allow", owner)).toEqual({ ok: true });
    expect(status()).toBe("awaiting-input");
    expect(await first).toMatchObject({ decision: "approved", by: "sam" });
    t.broker.answerPluginApproval(b!.id, "deny", owner);
    expect(await second).toMatchObject({ decision: "denied" });
    expect(t.events.filter((e) => e.type === "chat-status").at(-1)).toMatchObject({ status: "running", activity: { state: "responding" } });
    const third = raise();
    t.broker.answerPluginApproval((await t.card()).id, "allow", owner);
    await third;
    expect(t.events.filter((e) => e.type === "chat-status").at(-1)).toMatchObject({ status: "running", activity: { state: "tool" } });
  });

  it("stands when the audit row cannot be written, and says that it is missing", async () => {
    t = await scriptedBroker();
    await t.start();
    vi.spyOn(t.store, "appendApprovalAudit").mockRejectedValue(new Error("disk full"));
    const asked = raise();
    t.broker.answerPluginApproval((await t.card()).id, "allow", owner);
    expect(await asked).toMatchObject({ decision: "approved" });
    await expect.poll(() => t.events.filter((e) => e.type === "error")).toEqual([
      { type: "error", chatId: "c1", message: "failed to record an approval in the audit table", detail: "disk full" },
    ]);
  });

  it("is told apart from every other card, and knows when it is no longer there", async () => {
    t = await scriptedBroker();
    await t.start();
    const asked = raise();
    const { id } = await t.card();
    void t.broker.askUser("c1", [{ header: "H", question: "Ready?", options: [] }]);
    const other = t.broker.pendingPermissionSnapshot()[1]!.id;
    expect([t.broker.isPluginApproval(id), t.broker.isPluginApproval(other), t.broker.isPluginApproval("none")]).toEqual([true, false, false]);
    expect(t.broker.answerPluginApproval(other, "allow", owner)).toEqual({ ok: false, message: "That approval request is no longer pending." });
    // The session ending is nobody's "no", and leaves the chat's status to whoever ended it, last card or not.
    t.broker.declineQuestion(other);
    await t.broker.stop("c1");
    expect(await asked).toMatchObject({ decision: "cancelled" });
    expect(t.events.filter((e) => e.type === "chat-status").map((e) => "status" in e && e.status).slice(-2)).toEqual(["awaiting-input", "done"]);
  });
});
