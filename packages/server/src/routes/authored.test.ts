import { afterEach, beforeEach, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AuthoredConfigService } from "../services/authored-config.js";
import { registerErrorPath } from "../http/error-path.js";
import { registerAuthoredRoutes } from "./authored.js";
import { removeTemp } from "../temp.testkit.js";

let root: string;
let app: FastifyInstance;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dispatch-authored-route-"));
  const authored = new AuthoredConfigService({ globalRoot: join(root, "global") });
  app = Fastify();
  app.decorate("services", { authored } as FastifyInstance["services"]);
  registerErrorPath(app, { isContractPath: () => false, ownsNotFound: true });
  registerAuthoredRoutes(app);
});
afterEach(async () => {
  await app.close();
  await removeTemp(root);
});

it("round-trips a global skill without nesting its frontmatter", async () => {
  const put = await app.inject({
    method: "PUT",
    url: "/api/authored/skill/cut-release",
    payload: { description: "Use when cutting a release", body: "1. Tag it." },
  });
  expect(put.statusCode).toBe(200);
  expect(put.json()).toMatchObject({ kind: "skill", scope: "global", name: "cut-release", writable: true });

  const read = await app.inject({ method: "GET", url: "/api/authored/skill/global/cut-release" });
  expect(read.json()).toMatchObject({ description: "Use when cutting a release", body: "1. Tag it." });

  // Saving what the editor was handed must not grow a second `---` block.
  await app.inject({
    method: "PUT",
    url: "/api/authored/skill/cut-release",
    payload: { description: read.json().description, body: read.json().body },
  });
  const file = await readFile(join(root, "global", "skills", "cut-release", "SKILL.md"), "utf8");
  expect(file.match(/^---$/gm)).toHaveLength(2);

  const list = await app.inject({ method: "GET", url: "/api/authored/skill" });
  expect(list.json().filter((i: { scope: string }) => i.scope === "global")).toHaveLength(1);
});

it("writes and deletes a global persona", async () => {
  const put = await app.inject({
    method: "PUT",
    url: "/api/authored/persona/skeptic",
    payload: { body: "# Skeptic\n\nDoubt everything." },
  });
  expect(put.statusCode).toBe(200);
  const path = join(root, "global", "personas", "skeptic.md");
  expect(existsSync(path)).toBe(true);
  expect((await app.inject({ method: "DELETE", url: "/api/authored/persona/skeptic" })).statusCode).toBe(204);
  expect(existsSync(path)).toBe(false);
  expect((await app.inject({ method: "DELETE", url: "/api/authored/persona/skeptic" })).statusCode).toBe(404);
});

it("rejects bad names, empty bodies, unknown kinds and the project scope", async () => {
  const bad = await app.inject({ method: "PUT", url: "/api/authored/skill/Bad%20Name", payload: { body: "x" } });
  expect(bad.statusCode).toBe(400);
  const empty = await app.inject({ method: "PUT", url: "/api/authored/skill/ok", payload: { body: "  " } });
  expect(empty.statusCode).toBe(400);
  expect((await app.inject({ method: "GET", url: "/api/authored/mode" })).statusCode).toBe(400);
  expect((await app.inject({ method: "GET", url: "/api/authored/skill/project/ok" })).statusCode).toBe(400);
});

it("customizes a shipped skill by copying its whole directory, and refuses a second time", async () => {
  const res = await app.inject({
    method: "POST",
    url: "/api/authored/skill/plugin-authoring/customize",
    payload: { from: "shipped" },
  });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({ scope: "global", name: "plugin-authoring" });
  // The supporting files the SKILL.md links to came along with it.
  const shipped = (await app.inject({ method: "GET", url: "/api/authored/skill" }))
    .json()
    .find((i: { scope: string; name: string }) => i.scope === "shipped" && i.name === "plugin-authoring");
  const shippedDir = dirname(shipped.path);
  const copied = join(root, "global", "skills", "plugin-authoring");
  for (const rel of await listFiles(shippedDir)) {
    expect(existsSync(join(copied, rel)), rel).toBe(true);
  }
  const again = await app.inject({
    method: "POST",
    url: "/api/authored/skill/plugin-authoring/customize",
    payload: { from: "shipped" },
  });
  expect(again.statusCode).toBe(409);
});

it("keeps frontmatter keys the editor never showed when saving a skill", async () => {
  const dir = join(root, "global", "skills", "tooled");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), "---\nname: tooled\ndescription: old\nallowed-tools: Bash, Read\n---\n\nold body\n");
  await app.inject({ method: "PUT", url: "/api/authored/skill/tooled", payload: { description: "new", body: "new body" } });
  const file = await readFile(join(dir, "SKILL.md"), "utf8");
  expect(file).toContain("allowed-tools: Bash, Read");
  expect(file).toContain("description: new");
  expect(file).toContain("new body");
});

async function listFiles(dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? join(prefix, e.name) : e.name;
    if (e.isDirectory()) out.push(...(await listFiles(join(dir, e.name), rel)));
    else out.push(rel);
  }
  return out;
}
