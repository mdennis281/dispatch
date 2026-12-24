/** The cards behind the secret and SSH key tools, and what they report back. Driven through the broker. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMPTY_REFRESH_REPORT, SECRET_ANSWERS, type SecretRefreshReport } from "@dispatch/shared";
import type { SecretRefresher } from "../secret-refresh.js";
import { plainKeyProtector, SecretsService } from "../secrets.js";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

let t: ScriptedBroker;
let secrets: SecretsService;
let refresher: { lastReport: ReturnType<typeof vi.fn>; refresh: ReturnType<typeof vi.fn> } | undefined;
const report = (name: string): SecretRefreshReport => ({ ...EMPTY_REFRESH_REPORT, mcpServers: [name] });

async function setup(options: { projectId?: string; withStore?: boolean } = {}): Promise<void> {
  refresher = { lastReport: vi.fn(() => undefined), refresh: vi.fn(async () => report("refreshed")) };
  const configDir = await mkdtemp(join(tmpdir(), "cm-secret-cards-"));
  dirs.push(configDir);
  secrets = new SecretsService({ configDir, protector: plainKeyProtector });
  t = await scriptedBroker({
    ...(options.withStore === false ? {} : { secrets }),
    secretRefresher: () => refresher as unknown as SecretRefresher | undefined,
    projectConfig: {
      getAgent: () => null, getMode: () => null, getMcpServers: () => ({}), getSkills: () => [],
      buildInstructionsInjection: () => null,
      secretReferences: () => ({ USED: ["mcp:a", "subapp:web"], GONE: ["mcp:b"] }),
    } as never,
  });
  await t.start({ projectId: options.projectId ?? "p1" });
}
const dirs: string[] = [];
beforeEach(() => setup());
afterEach(async () => {
  await t.dispose();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const request = (scope: "project" | "global" = "global") =>
  t.broker.requestSecret("c1", { name: "KEY", scope, why: "to deploy" });
const answer = async (label: string) =>
  t.broker.answerQuestion((await t.card()).id, { optionId: label, answer: label });

describe("asking for a secret", () => {
  it("says what it is for and whether it replaces one, and reports what was refreshed", async () => {
    await secrets.set({ name: "KEY", scope: "project", projectId: "p1" }, "old");
    // "Saved" is read off the store's own timestamp, so the old value has to be older.
    await new Promise((r) => setTimeout(r, 5));
    const pending = request("project");
    const card = await t.card();
    expect(card.input).toEqual({
      questions: [{
        header: "Secret", question: "Replace KEY: to deploy", multiSelect: false,
        options: [
          { label: SECRET_ANSWERS.saved, description: "Stored in Settings → Secrets." },
          { label: SECRET_ANSWERS.skip, description: "Don't provide it." },
        ],
      }],
      secret: {
        name: "KEY", scope: "project", projectId: "p1", projectName: "P", why: "to deploy", exists: true,
        requestedAt: expect.any(Number),
      },
    });
    await secrets.set({ name: "KEY", scope: "project", projectId: "p1" }, "new");
    await answer(SECRET_ANSWERS.saved);
    expect(await pending).toEqual({
      status: "saved", name: "KEY", scope: "project", replaced: true, refresh: report("refreshed"),
    });
    expect(refresher!.refresh).toHaveBeenCalledExactlyOnceWith([{ name: "KEY", scope: "project", projectId: "p1" }]);
  });

  it("uses the report the save already produced, and an empty one when nothing can refresh", async () => {
    refresher!.lastReport.mockReturnValue(report("on save"));
    const first = request();
    await t.card();
    await secrets.set({ name: "KEY", scope: "global" }, "v");
    await answer(SECRET_ANSWERS.saved);
    expect(await first).toMatchObject({ status: "saved", replaced: false, refresh: report("on save") });
    expect(refresher!.refresh).not.toHaveBeenCalled();
    refresher = undefined;
    const second = request();
    await t.card();
    await secrets.set({ name: "KEY", scope: "global" }, "v2");
    await answer(SECRET_ANSWERS.saved);
    expect(await second).toMatchObject({ status: "saved", replaced: true, refresh: EMPTY_REFRESH_REPORT });
  });

  it("passes on why the human said no", async () => {
    const pending = request();
    t.broker.declineQuestion((await t.card()).id, "ask me tomorrow");
    expect(await pending).toEqual({ status: "skipped", message: "ask me tomorrow" });
  });

  it("explains why it cannot ask", async () => {
    expect(await t.broker.requestSecret("nobody", { name: "K", scope: "global", why: "x" })).toEqual({
      status: "unavailable", message: "No live session is available to ask through.",
    });
    await t.dispose();
    await setup({ withStore: false });
    expect(await request()).toEqual({ status: "unavailable", message: "The secret store isn't available." });
    await t.dispose();
    await setup({ projectId: "" });
    expect(await request("project")).toEqual({
      status: "unavailable", message: "This chat has no project; use scope 'global'.",
    });
  });
});

describe("deleting and listing secrets", () => {
  it("deletes only what exists and only with a yes", async () => {
    const remove = () => t.broker.deleteSecret("c1", { name: "KEY", scope: "global" });
    expect(await t.broker.deleteSecret("nobody", { name: "KEY", scope: "global" })).toEqual({
      status: "declined", message: "no live session or secret store",
    });
    expect(await remove()).toEqual({ status: "not_found" });
    await secrets.set({ name: "KEY", scope: "global" }, "v");
    const refused = remove();
    const card = await t.card();
    expect([card.toolName, card.title, card.description, card.input]).toEqual([
      "secret_delete", "Delete the global secret KEY?",
      "Anything referencing it is refreshed and sees an empty value.", { name: "KEY", scope: "global" },
    ]);
    t.broker.resolvePermission(card.id, { decision: "deny", message: "still needed" });
    expect(await refused).toEqual({ status: "declined", message: "still needed" });
    expect(await secrets.get({ name: "KEY", scope: "global" })).toBeTruthy();
    const allowed = remove();
    t.broker.resolvePermission((await t.card()).id, { decision: "allow" });
    expect(await allowed).toEqual({ status: "deleted", refresh: report("refreshed") });
    expect(await secrets.get({ name: "KEY", scope: "global" })).toBeFalsy();
  });

  it("lists who uses each secret, and what the project references but nobody has stored", async () => {
    await secrets.set({ name: "USED", scope: "project", projectId: "p1" }, "v");
    await secrets.set({ name: "SPARE", scope: "global" }, "v");
    const listed = await t.broker.listSecrets("c1");
    expect(listed.secrets.map((s) => [s.name, s.usedBy]).sort()).toEqual([
      ["SPARE", []], ["USED", ["mcp:a", "subapp:web"]],
    ]);
    expect(listed.missing).toEqual([{ name: "GONE", usedBy: ["mcp:b"] }]);
    // A chat that is not live has no project to look through.
    expect((await t.broker.listSecrets("nobody")).missing).toEqual([]);
  });
});

describe("the SSH key card", () => {
  const question = { header: "SSH key", question: "Grant Deploy?", multiSelect: false, options: [{ label: "Yes", description: "" }] };
  const ask = (chatId = "c1") =>
    (t.broker as unknown as { askSshKey(...a: unknown[]): Promise<unknown> }).askSshKey(
      chatId, { keyId: "k1", keyName: "Deploy", reason: "r" }, question,
    );

  it("hands back the choice, or why there is none", async () => {
    const chosen = ask();
    const card = await t.card();
    expect(card.input).toEqual({ questions: [question], sshKey: { keyId: "k1", keyName: "Deploy", reason: "r" } });
    t.broker.answerQuestion(card.id, { optionId: "Yes", answer: "Yes" }, { owner: true });
    expect(await chosen).toEqual({ answer: "Yes" });
    const declined = ask();
    t.broker.declineQuestion((await t.card()).id, "not that one");
    expect(await declined).toEqual({ answer: null, message: "not that one" });
    expect(await ask("nobody")).toEqual({ answer: null, message: "No live session is available to ask through." });
  });
});
