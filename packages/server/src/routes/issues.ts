/**
 * REST for a project's issue tracker and the watcher that polls it.
 *
 *   GET  /api/projects/:id/issues/source  → { configured, detected, remote, effective }
 *   GET  /api/projects/:id/issues/status  → { policy, watch, claims, active, globalEnabled }
 *   POST /api/projects/:id/issues/poll    → IssuePollResult (ignores the interval, nothing else)
 *   GET  /api/projects/:id/issues/open    → ListedIssue[] (the tracker now, with what a poll would do)
 *   POST /api/projects/:id/issues/take    → IssueTakeResult ({ numbers }: hand chosen issues to one chat)
 *   PUT  /api/projects/:id/config/issues  → save the `issues:` block to project.yaml
 *
 * `source` exists for the config pane's autofill: it shows what `origin`
 * implies next to what the manifest authored, so the human can accept the
 * guess or override it (a fork whose issues live upstream, an Enterprise host
 * the guess can't name). `remote` is credential-redacted by the service.
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { IssueConfigSchema, resolveIssuePolicy } from "@dispatch/shared";
import { saveProjectIssues } from "../services/workflow-writer.js";
import { projectOr404 } from "../http/lookups.js";
import { parseBody } from "../http/validate.js";
import { saveSetting } from "./project-config.js";

/** How many issues one chat can be handed at once. */
const TAKE_MAX = 20;
const TakeBody = z.object({
  numbers: z.array(z.number().int().positive()).min(1).max(TAKE_MAX),
});

type ProjectParams = { Params: { id: string } };

export function registerIssueRoutes(app: FastifyInstance): void {
  const { issues, issueWatcher, store, projectConfig } = app.services;

  app.get<ProjectParams>("/api/projects/:id/issues/source", async (req) => {
    const project = await projectOr404(store, req.params.id);
    const configured = projectConfig.getIssues(project.id)?.source ?? null;
    const { remote, source: detected } = await issues.detect(project.repoPath);
    const effective = configured
      ? { source: configured, from: "config" as const }
      : detected
        ? { source: detected, from: "origin" as const }
        : null;
    return { configured, detected, remote, effective };
  });

  app.get<ProjectParams>("/api/projects/:id/issues/status", async (req) => {
    const project = await projectOr404(store, req.params.id);
    const [status, settings] = await Promise.all([
      issueWatcher.status(project.id),
      store.settingsOrNull(),
    ]);
    return {
      config: projectConfig.getIssues(project.id),
      policy: resolveIssuePolicy(projectConfig.getIssues(project.id)),
      globalEnabled: settings?.issueWatcher?.enabled ?? true,
      ...status,
    };
  });

  app.post<ProjectParams>("/api/projects/:id/issues/poll", async (req) => {
    const project = await projectOr404(store, req.params.id);
    return issueWatcher.pollNow(project.id);
  });

  app.get<ProjectParams>("/api/projects/:id/issues/open", async (req) => {
    const project = await projectOr404(store, req.params.id);
    return { issues: await issueWatcher.listOpen(project.id) };
  });

  // The human's hand-over. Bypasses the poll's gates on purpose (see
  // `IssueWatcher.take`): a person pointing at an issue is the authority every
  // one of those gates defers to.
  app.post<ProjectParams>("/api/projects/:id/issues/take", async (req) => {
    const { numbers } = parseBody(req, TakeBody);
    const project = await projectOr404(store, req.params.id);
    return issueWatcher.take(project.id, numbers);
  });

  // `null` removes the block (the project stops being enrolled and loses its
  // authored source/filters); a value replaces it whole. Manifest-only, like
  // `defaults`: the block is read from the loaded config and nowhere else.
  app.put<ProjectParams>("/api/projects/:id/config/issues", async (req) => {
    // Only a literal null removes it. No body at all is an empty block, its defaults.
    const block = req.body === null ? null : parseBody(req, IssueConfigSchema);
    return saveSetting(app, () => saveProjectIssues({ store, projectConfig }, req.params.id, block));
  });
}
