/**
 * REST for persistent terminals (named shells).
 *   GET    /api/terminals?scope=&projectId=&chatId=&q= → TerminalInfo[] (catalog)
 *   GET    /api/terminals/:id/output?tail=&since=&q=&stream= → TerminalLine[]
 *   POST   /api/terminals               → open an empty named shell
 *   POST   /api/terminals/run           → run a command in one
 *   POST   /api/terminals/kill-all      → kill every live shell a query selects
 *   DELETE /api/terminals/:id?purge=1   → kill one (purge also drops its transcript)
 *   GET    /api/terminals/backends      → { backends, ports } registered by plugins (#414)
 *
 * The GETs are read-only snapshots so a (re)connecting client re-materializes the
 * live Terminals view; live output rides the `terminal-output` / `terminal-update`
 * bus events, so the write routes return the command result and let the stream
 * do the narration.
 *
 * The write routes exist because the shells were originally agent-only: the only
 * way to get one was `mcp__dispatch-workspace__terminal`, so for anyone who had never had an
 * agent open a shell the Terminals tab was empty forever and the feature was
 * indistinguishable from missing. They are a thin wrapper over exactly what the
 * MCP tool calls — same TerminalService, same per-chat cap, same cwd rule (the
 * chat's worktree, else the project checkout) — so a UI-opened shell and an
 * agent-opened one are the same object, visible to both.
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { HttpError, isGlobalProject, parseRegistryQuery } from "@dispatch/shared";
import { optionalText, parseBody, parseParams, parseQuery, queryFlag, queryNumber, requiredText } from "../http/validate.js";
import { chatRoot } from "./files.js";

const TerminalParams = z.object({ id: requiredText });

const OutputQuery = z.object({
  tail: queryNumber(),
  since: queryNumber(),
  q: optionalText,
  stream: z.enum(["stdout", "stderr", "command"]).optional(),
});

const OpenBody = z.object({ chatId: requiredText, name: requiredText.transform((v) => v.trim()) });

const RunBody = OpenBody.extend({
  command: requiredText,
  timeoutMs: z.number().optional(),
  /**
   * Same escape hatch the agent's `terminal` tool has. Without it the panel's
   * command line could only run things that FINISH: a human typing `pnpm dev`
   * here would wedge that shell until the timeout, which is the exact trap
   * the background mode was added to remove.
   */
  background: z.boolean().optional(),
});

/** The chat's default shell cwd, or the reason it has none. */
async function resolveCwd(app: FastifyInstance, chatId: string): Promise<{ cwd: string; projectId: string }> {
  const chat = await app.cm.store.getChat(chatId);
  if (!chat) throw new HttpError(404, "chat not found");
  const project = await app.cm.store.getProject(chat.projectId);
  if (!project) throw new HttpError(404, "project not found");
  // The global chat has no repo, and a shell there would be a working route
  // around the posture that makes a project-less chat safe — the mode denies
  // `mcp__dispatch-workspace__terminal`, and these routes are a thin wrapper
  // over the same service that tool uses. Refused at the ONE place both write
  // routes resolve through, rather than on each of them.
  if (isGlobalProject(project.id)) {
    throw new HttpError(
      400,
      "The global chat has no repository to open a shell in. Spawn a chat into the " +
        "project you want to work in and run it there.",
    );
  }
  return { cwd: chatRoot(chat, project), projectId: project.id };
}

export function registerTerminalRoutes(app: FastifyInstance): void {
  const { terminals, terminalBackends } = app.services;

  // The plugin terminal backends and the ports they forward — the snapshot the
  // `terminal-backends` event later replaces. Both lists are empty on an
  // install with no backend plugin, which is how the SPA knows to show no
  // picker and no location badge at all.
  app.get("/api/terminals/backends", async () => ({
    backends: terminalBackends?.list() ?? [],
    ports: terminalBackends?.ports() ?? [],
  }));

  // The catalog read. `?chatId=` keeps its old meaning; with no ids it sweeps
  // app-wide, and it includes ARCHIVED shells — ones whose process is gone but
  // whose transcript is still readable, which is the point of persisting them.
  app.get("/api/terminals", async (req) =>
    terminals.catalog(parseRegistryQuery(req.query as Record<string, unknown>)));

  app.get("/api/terminals/:id/output", async (req) => {
    const { id } = parseParams(req, TerminalParams);
    return terminals.scrollback(id, parseQuery(req, OutputQuery));
  });

  app.post("/api/terminals", async (req) => {
    const { chatId, name } = parseBody(req, OpenBody);
    const { cwd, projectId } = await resolveCwd(app, chatId);
    const { terminal, error } = terminals.create(chatId, name, cwd, { projectId, origin: "ui" });
    // The cap is a 409, not a 500: nothing is broken, the caller just has to
    // close a shell first — and the UI shows the message verbatim.
    if (!terminal) throw new HttpError(409, error ?? "could not open terminal");
    return terminal;
  });

  app.post("/api/terminals/run", async (req) => {
    const { chatId, name, command, timeoutMs, background } = parseBody(req, RunBody);
    const { cwd, projectId } = await resolveCwd(app, chatId);
    return terminals.run({
      chatId,
      projectId,
      origin: "ui",
      name,
      command,
      cwd,
      timeoutMs,
      background: background === true,
    });
  });

  /**
   * Bulk close, scoped by the SAME query the catalog is read with — so the
   * button says "kill what I am looking at" and means it.
   *
   * Deliberately not on the MCP surface. A human pressing this in the Workspace
   * modal can see the rows it will take; an agent asking for `scope: "all"`
   * cannot, and would be one argument away from stopping another chat's dev
   * server. Agents close their own shells one at a time, through DELETE below.
   *
   * The query's scope invariants carry over unchanged: `scope=chat` with no
   * `chatId` kills NOTHING rather than widening to the whole machine — the one
   * mistake a bulk kill really must not make.
   */
  app.post("/api/terminals/kill-all", async (req) =>
    terminals.killMatching(parseRegistryQuery((req.body ?? {}) as Record<string, unknown>)));

  // Closing a shell keeps its transcript (retention will take it eventually);
  // `?purge=1` is the explicit "and forget what it said", for a human who means
  // both. Conflating them is how a failed build's output used to become
  // unrecoverable the moment someone tidied up the tab.
  app.delete("/api/terminals/:id", async (req) => {
    const { id } = parseParams(req, TerminalParams);
    if (parseQuery(req, z.object({ purge: queryFlag.optional() })).purge) {
      await terminals.purge(id);
      return { ok: true };
    }
    if (!terminals.kill(id)) throw new HttpError(404, "terminal not found");
    return { ok: true };
  });
}
