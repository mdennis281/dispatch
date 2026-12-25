/** The skills a session exposes, copied to where its runtime looks for them. */
import { join } from "node:path";
import { providerFor, type SentContextSkill } from "@dispatch/shared";
import { bundledSkills } from "../bundled-skills.js";
import { cleanupMaterializedSkills, materializeSkills, skillsTargetDir } from "../skill-materializer.js";
import type { LiveSession } from "./live-session.js";
import type { SessionServices } from "./options.js";

export interface SessionSkillsInput {
  session: LiveSession;
  cwd: string | undefined;
  services: Pick<SessionServices, "projectConfig" | "authored">;
}

/**
 * Skills: the managed repo's `.dispatch/skills/` is the SOURCE OF TRUTH,
 * but the SDK only DISCOVERS `<cwd>/.claude/skills/` (there's no option to
 * point it elsewhere). So materialize the config skills into the session cwd's
 * `.claude/skills/` — a MERGE that never clobbers a skill the repo already
 * ships — then flip `skills: 'all'` so every discovered skill (the repo's own
 * AND the config-authored ones) is enabled. Tracked dirs are removed on
 * teardown.
 *
 * Two sources are merged, PROJECT FIRST so it wins: the project's authored
 * skills, then the manager's own bundled skills (how MCP config works here,
 * etc. — see `bundled-skills.ts`). Because materialization skips any target
 * dir that already exists, a project or repo skill of the same name silently
 * overrides the bundled one rather than fighting it.
 */
export async function exposeSkills(input: SessionSkillsInput): Promise<SentContextSkill[]> {
  const { session, cwd } = input;
  const { projectConfig, authored } = input.services;
  const { projectId } = session;
  const sentSkills: SentContextSkill[] = [];
  let exposed: LiveSession["exposedSkills"];
  if (cwd) {
    const projectSkills =
      projectConfig && projectId ? projectConfig.getSkills(projectId) : [];
    // Three scopes, most-specific first — materialization skips a target dir
    // that already exists, so the FIRST writer of a name owns it. That is how
    // `project > global > shipped` precedence is enforced: not by a comparison
    // anywhere, just by this order. `appSkills()` supplies the last two.
    const skills = authored
      ? [...projectSkills, ...authored.appSkills()]
      : [...projectSkills, ...bundledSkills()];
    if (skills.length) {
      try {
        const made = await materializeSkills(
          cwd,
          skills,
          providerFor(session.harnessKind).skillsDir,
        );
        // Added to the list, never replacing it. A start that was called off and the
        // one after it can both be here, and whichever comes second finds the
        // folders in place and makes none. Its empty list, written over the other's,
        // left them in the checkout until the server restarted.
        session.materializedSkillDirs = [...new Set([...(session.materializedSkillDirs ?? []), ...made])];
      } catch {
        /* best-effort: a copy failure must never block a turn from starting */
      }
      // First of a name wins, exactly as materialization decides it above.
      const seen = new Set<string>();
      const base = skillsTargetDir(cwd, providerFor(session.harnessKind).skillsDir);
      exposed = [];
      for (const s of skills) {
        if (seen.has(s.name)) continue;
        seen.add(s.name);
        sentSkills.push({ name: s.name, description: s.description });
        exposed.push({ name: s.name, dir: join(base, s.dir) });
      }
    }
  }
  // Whole, and only now. Emptied before the copy, it was still empty when the start that
  // replaced this one came to read it, and that chat ran with its skills switched off.
  session.exposedSkills = exposed;
  return sentSkills;
}

/** Remove ONLY the skill dirs we materialized for this session's query (never a
 *  repo-owned skill). Idempotent — clears the tracked list so it runs once. */
export function cleanupSkills(session: LiveSession): void {
  const dirs = session.materializedSkillDirs;
  session.materializedSkillDirs = undefined;
  if (dirs?.length) void cleanupMaterializedSkills(dirs);
}
