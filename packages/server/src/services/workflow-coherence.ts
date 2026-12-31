/**
 * Config warnings about a workflow whose settings are each valid but add up to
 * nothing: see {@link checkWorkflowCoherence}.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { MANIFEST_FILE, resolveWorkflow, type Project, type ProjectConfigError, type WorkflowConfig } from "@dispatch/shared";
import { resolveReviewer, type ReviewerPolicyStore } from "./reviewer.js";

/**
 * Catch a workflow that PROMISES more than the repo can deliver, at config
 * load rather than three PRs later.
 *
 * The specific shape being caught: `profile: review` + `autoMerge: on-green`
 * on a repo that has NO CI workflows and configures NO reviewers. "Green" is
 * then trivially true — zero checks reported, nothing failing — so auto-merge
 * would land every PR on the strength of no evidence at all, with nobody
 * having looked at it either. That is exactly what happened on the run this
 * check was written for, and it went unnoticed until a human read the PRs by
 * hand. The new-project case ("this repo's CI flow is always trash at first")
 * is the same shape.
 *
 * Deliberately a WARNING, never fatal: a small repo with no CI is a legitimate
 * state, `pr.requireChecks` already refuses the merge at the moment it
 * matters, and breaking a project's config load over a policy opinion would be
 * a wildly disproportionate response.
 */
export async function checkWorkflowCoherence(
  store: ReviewerPolicyStore,
  project: Project,
  manifest: { workflow?: WorkflowConfig; ship?: string },
  errors: ProjectConfigError[],
): Promise<void> {
  const wf = resolveWorkflow({ workflow: manifest.workflow, shipCmd: manifest.ship });
  if (wf.autoMerge !== "on-green") return;
  // `pr` promises no review and lands without checks by design: nothing to warn about.
  if (!wf.reviewLoop) return;
  if (wf.pr.reviewers.length > 0) return;
  // The list can be empty and somebody still asked: a dedicated reviewer needs
  // no entry in it. Judged on the manifest being loaded, not the stored row.
  const { reviewers } = await resolveReviewer(store, {
    ...project,
    workflow: manifest.workflow,
    shipCmd: manifest.ship,
  });
  if (reviewers.length > 0) return;

  let hasCi: boolean;
  try {
    const entries = await readdir(join(project.repoPath, ".github", "workflows"));
    hasCi = entries.some((f) => /\.ya?ml$/i.test(f));
  } catch (err) {
    // ENOENT = no workflows dir, which IS the condition. Any other error means
    // we couldn't tell, and a warning on a guess is worse than no warning.
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return;
    hasCi = false;
  }
  if (hasCi) return;

  // The gate above is the ASKED list, so a roster whose every row is switched
  // off lands here too — and "the list is empty, add a login" would be
  // misdirection about a login the reader can see, one switch away, on the
  // same config screen this error is shown on.
  const muted = wf.pr.reviewerRoster.length > 0;
  errors.push({
    scope: "manifest",
    file: MANIFEST_FILE,
    message:
      "`workflow.autoMerge: on-green` is vacuous here: this repo has no GitHub Actions " +
      "workflows, so no check ever reports and \"green\" is trivially true — and " +
      (muted
        ? "every reviewer in `workflow.pr.reviewers` is switched off, so nobody is asked " +
          "to look either. Add a CI workflow, switch a reviewer back on, or turn " +
          "auto-merge off. "
        : "`workflow.pr.reviewers` is empty, so nobody is asked to look either. Add a CI " +
          "workflow, list reviewers under `workflow.pr.reviewers`, or turn auto-merge off. ") +
      "Until then `pr.requireChecks`/`pr.requireReview` will refuse the merge.",
  });
}
