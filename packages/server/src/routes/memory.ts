/**
 * REST CRUD for per-project agent memory (durable, cross-chat facts). The Memory
 * panel drives these; the agent's `mcp__dispatch-memory__remember|recall|forget` tools
 * hit the same MemoryService, and every mutation publishes a `memory-update` /
 * `memory-deleted` bus event so open UIs live-update.
 *
 *   GET    /api/projects/:projectId/memory         → ProjectMemory[]
 *   GET    /api/projects/:projectId/memory/stats   → { entries, pruneCandidates }
 *   GET    /api/projects/:projectId/memory/:name   → ProjectMemory | 404
 *   POST   /api/projects/:projectId/memory         → create/update (dedupe by name)
 *   PUT    /api/projects/:projectId/memory/:name   → update (name from the path)
 *   DELETE /api/projects/:projectId/memory/:name   → 204 | 404
 *
 * House rules — the human-owned, size-capped always-on block:
 *   GET    /api/house-rules[?projectId=]                  → HouseRules
 *   PUT    /api/house-rules/:scope  { text, projectId? }  → HouseRulesFile | 400
 *
 * Claude Code's own auto-memory for the project's repo:
 *   GET    /api/projects/:projectId/claude-memory         → ClaudeMemoryListing
 *   PUT    /api/projects/:projectId/claude-memory/:file   → ClaudeMemoryFile (edit)
 *   DELETE /api/projects/:projectId/claude-memory/:file   → 204
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { HouseRulesScopeSchema, HttpError, MemoryTypeSchema } from "@dispatch/shared";
import { projectOr404 } from "../http/lookups.js";
import { optionalText, parseBody, parseParams, parseQuery, requiredText } from "../http/validate.js";

const MemoryBody = z.object({
  description: z.string().default(""),
  type: MemoryTypeSchema.default("project"),
  body: z.string().default(""),
});
const NewMemoryBody = MemoryBody.extend({ name: requiredText });

const HouseRulesQuery = z.object({ projectId: optionalText });
// Empty text is an answer here: it removes the file.
const HouseRulesBody = z.object({ text: z.string(), projectId: optionalText });
const HouseRulesPath = z.object({ scope: HouseRulesScopeSchema });

const ClaudeMemoryBody = z.object({ content: z.string() });

type InProject = { Params: { projectId: string } };
type NamedMemory = { Params: { projectId: string; name: string } };
type ClaudeFile = { Params: { projectId: string; file: string } };

export function registerMemoryRoutes(app: FastifyInstance): void {
  const { store } = app.cm;
  const { memory, houseRules, claudeMemory, harnesses } = app.services;

  app.get<InProject>("/api/projects/:projectId/memory", async (req) => {
    const project = await projectOr404(store, req.params.projectId);
    return memory.list(project.id);
  });

  /**
   * Access telemetry for a project's memories — usefulness counts (how often each
   * was recalled/surfaced) plus the current prune candidates. Read-only curation
   * data for the Memory panel. Registered before `/memory/:name` so "stats" isn't
   * swallowed as a memory name.
   */
  app.get<InProject>("/api/projects/:projectId/memory/stats", async (req) => {
    const project = await projectOr404(store, req.params.projectId);
    const [entries, prunable] = await Promise.all([
      memory.accessStats(project.id),
      memory.pruneCandidates(project.id),
    ]);
    return { entries, pruneCandidates: prunable.map((m) => m.name) };
  });

  app.get<NamedMemory>("/api/projects/:projectId/memory/:name", async (req) => {
    const found = await memory.read(req.params.projectId, req.params.name);
    if (!found) throw new HttpError(404, "memory not found");
    return found;
  });

  app.post<InProject>("/api/projects/:projectId/memory", async (req, reply) => {
    const input = parseBody(req, NewMemoryBody);
    const project = await projectOr404(store, req.params.projectId);
    return reply.code(201).send(await memory.write(project.id, input));
  });

  app.put<NamedMemory>("/api/projects/:projectId/memory/:name", async (req) => {
    const input = parseBody(req, MemoryBody);
    const project = await projectOr404(store, req.params.projectId);
    return memory.write(project.id, { ...input, name: req.params.name });
  });

  app.delete<NamedMemory>("/api/projects/:projectId/memory/:name", async (req, reply) => {
    const removed = await memory.delete(req.params.projectId, req.params.name);
    if (!removed) throw new HttpError(404, "memory not found");
    return reply.code(204).send();
  });

  /* ------------------------------------------------------------ house rules */

  app.get("/api/house-rules", async (req) => {
    const { projectId } = parseQuery(req, HouseRulesQuery);
    if (projectId) await projectOr404(store, projectId);
    return houseRules.read(projectId);
  });

  app.put("/api/house-rules/:scope", async (req) => {
    const { scope } = parseParams(req, HouseRulesPath);
    const { text, projectId } = parseBody(req, HouseRulesBody);
    // Without an id the service refuses it, and says that one is needed.
    if (scope === "project" && projectId) await projectOr404(store, projectId);
    return houseRules.write(scope, text, projectId);
  });

  /* ----------------------------------------------------- Claude Code memory */

  // Claude Code's auto-memory is Claude's alone, and Claude is a plugin now
  // (#428). With it switched off nothing reads that directory, so editing it
  // would be curating a file for no one — the routes answer as absent, the
  // same way the client stops offering the section.
  function requireClaude(): void {
    if (!harnesses.find("claude")) throw new HttpError(404, "the Claude provider is not enabled");
  }

  /** The folder Claude Code files the project's memory under. Without one there is no memory to show. */
  async function repoPathOf(projectId: string): Promise<string> {
    const { repoPath } = await projectOr404(store, projectId);
    if (!repoPath) throw new HttpError(404, "this project has no folder");
    return repoPath;
  }

  app.get<InProject>("/api/projects/:projectId/claude-memory", async (req) => {
    requireClaude();
    return claudeMemory.list(await repoPathOf(req.params.projectId));
  });

  app.put<ClaudeFile>("/api/projects/:projectId/claude-memory/:file", async (req) => {
    requireClaude();
    const { content } = parseBody(req, ClaudeMemoryBody);
    return claudeMemory.write(await repoPathOf(req.params.projectId), req.params.file, content);
  });

  app.delete<ClaudeFile>("/api/projects/:projectId/claude-memory/:file", async (req, reply) => {
    requireClaude();
    await claudeMemory.delete(await repoPathOf(req.params.projectId), req.params.file);
    return reply.code(204).send();
  });
}
