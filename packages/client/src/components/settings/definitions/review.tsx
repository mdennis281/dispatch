/**
 * What happens to work AFTER a chat writes it: who reviews the PR, how many
 * rounds that may take, what is cleaned up once it merges, and the switches
 * that start chats from outside (issues) or decide where a new project's
 * config lands.
 */
import {
  AGENT_TASKS,
  DEFAULT_REVIEW_MAX_ROUNDS,
  DEFAULT_REVIEW_ROUNDS,
  reviewRoundCap,
} from "@dispatch/shared";
import type {
  Effort,
  ProjectConfigLocation,
  ProviderDescriptor,
  ReviewRoundsMode,
  ReviewRoundsPolicy,
} from "@dispatch/shared";
import type { AppSettings } from "../../../lib/api.js";
import { modelOptionsFor } from "../../../lib/useProviderCatalogs.js";
import { useDraft, useDraftField, useSettingsData } from "../schema/context.js";
import { boolean, group, select, type SectionSettings, type SettingsEnv } from "../schema/types.js";
import { patchProviderDefaults, useEffortOptions } from "./chat.js";

/**
 * The app's round policy, field by field with `??` rather than a spread: the
 * stored fields are nullable (null = "clear this pin" on the project side) and
 * a spread would let a null overwrite the shipped default.
 */
function roundsOf(s: AppSettings) {
  const r = s.reviewAgent?.rounds;
  return {
    mode: r?.mode ?? DEFAULT_REVIEW_ROUNDS.mode,
    base: r?.base ?? DEFAULT_REVIEW_ROUNDS.base,
    linesPerRound: r?.linesPerRound ?? DEFAULT_REVIEW_ROUNDS.linesPerRound,
    max: r?.max ?? DEFAULT_REVIEW_ROUNDS.max,
  };
}

const patchRounds = (p: Partial<ReviewRoundsPolicy>) => (latest: AppSettings) => ({
  reviewAgent: { ...latest.reviewAgent, rounds: { ...latest.reviewAgent?.rounds, ...p } },
});

/** A select over a fixed list of round counts, bound to one rounds field. */
function roundsChoice(
  id: string,
  label: string,
  description: string,
  key: "base" | "linesPerRound" | "max",
  choices: number[],
  format: (n: number) => string,
  mode: ReviewRoundsMode,
) {
  return select<string>({
    id,
    label,
    description,
    keywords: "review rounds cap scale diff",
    visible: (env: SettingsEnv) => !!env.draft && roundsOf(env.draft).mode === mode,
    useControl: () => {
      const d = useDraft();
      if (!d) return null;
      const rounds = roundsOf(d.draft);
      return {
        value: String(rounds[key]),
        set: (v) => d.update(patchRounds({ [key]: Number(v) })),
        options: choices.map((n) => ({ value: String(n), label: format(n) })),
        // The law, run on four diff sizes: a formula in prose is a thing people
        // get wrong by one round, worked numbers are not.
        note:
          key === "max"
            ? [50, 600, 1500, 5000]
                .map(
                  (n) =>
                    `${n.toLocaleString()} lines → ${reviewRoundCap(
                      { maxRounds: d.draft.reviewAgent?.maxRounds ?? DEFAULT_REVIEW_MAX_ROUNDS, rounds },
                      n,
                    )}`,
                )
                .join(" · ")
            : undefined,
      };
    },
  });
}

const rounds = (n: number) => (n === 1 ? "1 round" : `${n} rounds`);

export function reviewSettings(providers: ProviderDescriptor[]): SectionSettings {
  return {
    section: "review",
    groups: [
      // Per provider, because a reviewer model is a model id and belongs to one
      // catalogue. A project's own reviewer block still wins over both. Only the
      // round policy lives on `reviewAgent`; the account and its token are a
      // secret that never goes near a settings PUT.
      ...providers.map((provider) =>
        group(`Reviewer · ${provider.label}`, [
          select<string>({
            id: `review.${provider.id}.model`,
            label: "Reviewer model",
            description: "What reviews PRs when the project doesn't pin a reviewer.",
            keywords: "pr pull request review model",
            width: 260,
            useControl: () => {
              const d = useDraft();
              const { catalogs } = useSettingsData();
              if (!d) return null;
              return {
                value: d.draft.harness?.defaults?.[provider.id]?.reviewer?.model ?? "",
                set: (model) =>
                  d.update(
                    patchProviderDefaults(provider.id, (c) => ({
                      reviewer: { ...c.reviewer, model: model || undefined },
                    })),
                  ),
                options: modelOptionsFor(catalogs[provider.id] ?? []),
              };
            },
          }),
          select<Effort | "">({
            id: `review.${provider.id}.effort`,
            label: "Reviewer effort",
            description: "How hard the reviewer thinks.",
            keywords: "pr pull request review effort reasoning",
            useControl: () => {
              const d = useDraft();
              const effortOptions = useEffortOptions(provider);
              if (!d) return null;
              return {
                value: d.draft.harness?.defaults?.[provider.id]?.reviewer?.effort ?? "",
                set: (effort) =>
                  d.update(
                    patchProviderDefaults(provider.id, (c) => ({
                      reviewer: { ...c.reviewer, effort: effort || undefined },
                    })),
                  ),
                options: [
                  { value: "", label: "Task default", hint: AGENT_TASKS["pr:review"].defaultEffort },
                  ...effortOptions,
                ],
              };
            },
          }),
        ]),
      ),
      // The cap is what stops a PR that never converges; scaling it to the diff
      // is so one number needn't serve both a typo fix and a 4,000-line refactor.
      group(
        "Review rounds",
        [
          select<ReviewRoundsMode>({
            id: "review.rounds.mode",
            label: "Sizing",
            description: "How the per-PR cap on review rounds is decided.",
            keywords: "review rounds cap fixed dynamic scale diff",
            useControl: () => {
              const d = useDraft();
              if (!d) return null;
              return {
                value: roundsOf(d.draft).mode,
                set: (mode) => d.update(patchRounds({ mode })),
                options: [
                  { value: "static", label: "Fixed cap", hint: "every PR the same" },
                  { value: "dynamic", label: "Scale to the diff", hint: "bigger PR, more rounds" },
                ],
              };
            },
          }),
          select<string>({
            id: "review.rounds.cap",
            label: "Cap",
            description: "Review rounds per pull request.",
            keywords: "review rounds max maximum",
            visible: (env) => !!env.draft && roundsOf(env.draft).mode === "static",
            useControl: () => {
              const field = useDraftField(
                (s) => String(s.reviewAgent?.maxRounds ?? DEFAULT_REVIEW_MAX_ROUNDS),
                (v, l) => ({ reviewAgent: { ...l.reviewAgent, maxRounds: Number(v) } }),
              );
              if (!field) return null;
              return {
                ...field,
                options: [1, 2, 3, 4, 6, 8, 12].map((n) => ({
                  value: String(n),
                  label: n === 1 ? "1 round · no re-review" : `${n} rounds`,
                })),
              };
            },
          }),
          roundsChoice("review.rounds.base", "Start at", "What the smallest diff gets.", "base", [1, 2, 3, 4], rounds, "dynamic"),
          roundsChoice(
            "review.rounds.linesPerRound",
            "+1 round per",
            "Lines added plus deleted that buy one more round.",
            "linesPerRound",
            [100, 200, 250, 500, 750, 1000, 1500, 2000],
            (n) => `${n} lines`,
            "dynamic",
          ),
          roundsChoice(
            "review.rounds.max",
            "Ceiling",
            "No diff buys more rounds than this.",
            "max",
            [2, 3, 4, 6, 8, 12, 20],
            rounds,
            "dynamic",
          ),
        ],
        "How many times Dispatch’s reviewer may review one PR. Projects can override.",
      ),
      group("Worktrees", [
        // On by default — see the schema comment on `worktreeCleanup`. Removal is
        // gated on merged + clean + pushed + nothing running in it; this switch
        // is for turning the whole thing off, not for making it safer.
        boolean({
          id: "review.worktreeCleanup",
          label: "Clean up merged worktrees",
          description:
            "Deletes a worktree once its branch merges, if it’s clean, pushed and idle. Locking it with git worktree lock keeps one.",
          keywords: "worktree cleanup janitor delete merged",
          onLabel: "Automatic",
          offLabel: "Off",
          useControl: () =>
            useDraftField(
              (s) => s.worktreeCleanup?.enabled !== false,
              (enabled, l) => ({
                worktreeCleanup: { enabled, deleteBranch: l.worktreeCleanup?.deleteBranch ?? true },
              }),
            ),
        }),
        // `git worktree remove` leaves the local branch behind, so without this a
        // drained backlog leaves one dead ref per tree.
        boolean({
          id: "review.worktreeCleanup.deleteBranch",
          label: "Delete the branch too",
          description: "Also delete the merged local branch.",
          keywords: "branch delete worktree cleanup",
          onLabel: "Yes",
          offLabel: "Keep",
          visible: (env) => env.draft?.worktreeCleanup?.enabled !== false,
          useControl: () =>
            useDraftField(
              (s) => s.worktreeCleanup?.deleteBranch !== false,
              (deleteBranch, l) => ({
                worktreeCleanup: { enabled: l.worktreeCleanup?.enabled ?? true, deleteBranch },
              }),
            ),
        }),
      ]),
      group("Issues", [
        // The master switch only. Enrolment is per project, so this is never what
        // turns the feature ON — it is the one place that turns every project OFF.
        boolean({
          id: "review.issueWatcher",
          label: "Start chats from new issues",
          description: "Off stops issue chats in every project. Each project opts in under Project settings → Issues.",
          keywords: "issue tracker github watcher",
          useControl: () =>
            useDraftField(
              (s) => s.issueWatcher?.enabled !== false,
              (enabled) => ({ issueWatcher: { enabled } }),
            ),
        }),
      ]),
      group("New projects", [
        // Only ever consulted when a config dir is PLACED for the first time — a
        // project that already has one keeps it whatever this says, which is
        // what makes the setting safe to flip on a live install.
        select<ProjectConfigLocation>({
          id: "review.projectConfigLocation",
          label: "New project config",
          description: "Where a new project's config directory goes.",
          keywords: ".dispatch config location repo external",
          width: 280,
          useControl: () => {
            const field = useDraftField(
              (s) => s.projectConfigLocation ?? "external",
              (projectConfigLocation: ProjectConfigLocation) => ({ projectConfigLocation }),
            );
            if (!field) return null;
            return {
              ...field,
              options: [
                { value: "external", label: "Outside the repo", hint: "nothing to commit" },
                { value: "repo", label: "In the repo (.dispatch/)", hint: "committed, shared with the team" },
              ],
            };
          },
        }),
      ]),
    ],
  };
}
