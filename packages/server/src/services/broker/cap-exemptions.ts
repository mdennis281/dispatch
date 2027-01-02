/** Who runs outside `maxActiveSessions`, as the app settings say. {@link SlotRules.uncapped} reads it. */
import type { AppSettings } from "../../store/index.js";

export class CapExemptions {
  /** `AppSettings.reviewersSkipCap`. */
  reviewers = false;
  /** `AppSettings.uncappedProjects`. */
  projects: ReadonlySet<string> = new Set();

  /**
   * Take the saved settings. Says whether they let anyone NEW past the cap
   * ("widened"), only took exemptions away ("narrowed"), or changed nothing.
   * The last case matters: every pump re-reads settings, so reporting a change
   * that isn't one would pump forever.
   */
  apply(s: Pick<AppSettings, "reviewersSkipCap" | "uncappedProjects">): "widened" | "narrowed" | undefined {
    const reviewers = s.reviewersSkipCap === true;
    const projects = new Set(s.uncappedProjects);
    const widened = (reviewers && !this.reviewers) || [...projects].some((id) => !this.projects.has(id));
    const same = reviewers === this.reviewers && projects.size === this.projects.size;
    if (!widened && same) return undefined;
    this.reviewers = reviewers;
    this.projects = projects;
    return widened ? "widened" : "narrowed";
  }
}
