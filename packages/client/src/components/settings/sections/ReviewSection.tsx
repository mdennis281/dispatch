import { Cpu } from "lucide-react";
import {
  AGENT_TASKS,
  DEFAULT_REVIEW_MAX_ROUNDS,
  DEFAULT_REVIEW_ROUNDS,
  listProviders,
  reviewRoundCap,
} from "@dispatch/shared";
import type {
  Effort,
  HarnessDefaults,
  HarnessKind,
  ProjectConfigLocation,
  ReviewRoundsMode,
  ReviewRoundsPolicy,
} from "@dispatch/shared";
import { Field } from "../../sidebar/Modal.js";
import { Select, type SelectOption } from "../../ui/Select.js";
import { SectionLabel } from "../../ui/Panel.js";
import { Switch } from "../../ui/Switch.js";
import { EFFORT_OPTIONS } from "../../../lib/efforts.js";
import { modelOptionsFor } from "../../../lib/useProviderCatalogs.js";
import type { AppPaneProps } from "./types.js";

/**
 * What happens to work AFTER a chat writes it: who reviews the PR, how many
 * rounds that may take, what is cleaned up once it merges, and the switches
 * that start chats from outside (issues) or decide where a new project's
 * config lands.
 *
 * Split out of Chat, which had grown to hold both "what does a new chat start
 * as" and all of this — so the reviewer model sat in the same card as the chat
 * model, and the worktree janitor sat under the transcript filter. Chat is now
 * only the former.
 */
const configLocationOptions: SelectOption<ProjectConfigLocation>[] = [
  {
    value: "external",
    label: "Outside the repo",
    hint: "nothing to commit",
  },
  {
    value: "repo",
    label: "In the repo (.dispatch/)",
    hint: "committed, shared with the team",
  },
];

export function ReviewSection({ draft, patch, harnesses, catalogs }: AppPaneProps) {
  const harness = draft.harness ?? {};

  // The install's reviewer defaults — the layer UNDER every project's own
  // `workflow.pr.reviewAgent`. Only the round policy lives on `reviewAgent`:
  // the reviewer model and effort are per provider (the cards below, because a
  // model id belongs to one catalogue), and the account and its token are a
  // secret that never goes near a settings PUT.
  const reviewAgent = draft.reviewAgent ?? {};
  // Field by field with `??`, not a spread: the stored fields are nullable
  // (null = "clear this pin" on the project side) and a spread would let a null
  // overwrite the shipped default instead of falling back to it.
  const appRounds = {
    mode: reviewAgent.rounds?.mode ?? DEFAULT_REVIEW_ROUNDS.mode,
    base: reviewAgent.rounds?.base ?? DEFAULT_REVIEW_ROUNDS.base,
    linesPerRound: reviewAgent.rounds?.linesPerRound ?? DEFAULT_REVIEW_ROUNDS.linesPerRound,
    max: reviewAgent.rounds?.max ?? DEFAULT_REVIEW_ROUNDS.max,
  };
  const patchRounds = (p: Partial<ReviewRoundsPolicy>) =>
    patch({ reviewAgent: { ...reviewAgent, rounds: { ...reviewAgent.rounds, ...p } } });

  const patchHarnessDefault = (kind: HarnessKind, p: HarnessDefaults) =>
    patch({
      harness: {
        ...harness,
        defaults: { ...harness.defaults, [kind]: { ...harness.defaults?.[kind], ...p } },
      },
    });

  return (
    <div className="space-y-4">
      <div>
        <SectionLabel className="mb-1.5 px-0">Reviewer</SectionLabel>
        {/* Per provider, because a reviewer model is a model id and belongs to
            one catalogue. A project's own reviewer block still wins over both. */}
        <div className="grid gap-2 sm:grid-cols-2">
          {listProviders().map(({ id: kind, label, efforts: seedEfforts }) => {
            const defaults = harness.defaults?.[kind] ?? {};
            const efforts =
              harnesses.find((h) => h.kind === kind)?.capabilities.efforts ?? seedEfforts;
            const effortOptions = EFFORT_OPTIONS.filter((o) => efforts.includes(o.value));
            const modelOptions: SelectOption<string>[] = modelOptionsFor(catalogs[kind] ?? []);
            return (
              <div key={kind} className="rounded-md border border-line bg-inset/40 p-2.5">
                <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-secondary [&_svg]:size-3.5">
                  <Cpu /> {label}
                </div>
                <div className="space-y-2">
                  <Field label="Reviewer model" hint="when the project doesn't pin one">
                    <Select
                      width={210}
                      className="w-full"
                      value={defaults.reviewer?.model ?? ""}
                      onChange={(model) =>
                        patchHarnessDefault(kind, {
                          reviewer: { ...defaults.reviewer, model: model || undefined },
                        })
                      }
                      options={modelOptions}
                    />
                  </Field>
                  <Field label="Reviewer effort">
                    <Select<Effort | "">
                      width={180}
                      className="w-full"
                      value={defaults.reviewer?.effort ?? ""}
                      onChange={(effort) =>
                        patchHarnessDefault(kind, {
                          reviewer: { ...defaults.reviewer, effort: effort || undefined },
                        })
                      }
                      options={[
                        {
                          value: "",
                          label: "Task default",
                          hint: AGENT_TASKS["pr:review"].defaultEffort,
                        },
                        ...effortOptions,
                      ]}
                    />
                  </Field>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="border-t border-line-soft pt-3">
        <SectionLabel className="mb-1.5 px-0">Review rounds</SectionLabel>
        <p className="mb-2 text-2xs leading-snug text-faint">
          How many times Dispatch&rsquo;s own reviewer may go round on one pull request
          before it stops. A project&rsquo;s Reviewer pane overrides any of this; what it
          leaves alone lands here. The cap is what stops a PR that never converges &mdash;
          and scaling it to the diff is the answer to a fixed number having to serve both a
          typo fix and a 4,000-line refactor.
        </p>
        <Field label="Sizing" hint="how the per-PR cap is decided">
          <Select<ReviewRoundsMode>
            width={220}
            align="start"
            value={appRounds.mode}
            onChange={(mode) => patchRounds({ mode })}
            options={[
              { value: "static", label: "Fixed cap", hint: "every PR the same" },
              { value: "dynamic", label: "Scale to the diff", hint: "bigger PR, more rounds" },
            ]}
          />
        </Field>
        {appRounds.mode === "static" ? (
          <Field label="Cap" hint="rounds per pull request">
            <Select
              width={220}
              align="start"
              value={String(reviewAgent.maxRounds ?? DEFAULT_REVIEW_MAX_ROUNDS)}
              onChange={(v) => patch({ reviewAgent: { ...reviewAgent, maxRounds: Number(v) } })}
              options={[1, 2, 3, 4, 6, 8, 12].map((n) => ({
                value: String(n),
                label: n === 1 ? "1 round · no re-review" : `${n} rounds`,
              }))}
            />
          </Field>
        ) : (
          <>
            <Field label="Start at" hint="what the smallest diff gets">
              <Select
                width={220}
                align="start"
                value={String(appRounds.base)}
                onChange={(v) => patchRounds({ base: Number(v) })}
                options={[1, 2, 3, 4].map((n) => ({
                  value: String(n),
                  label: n === 1 ? "1 round" : `${n} rounds`,
                }))}
              />
            </Field>
            <Field label="+1 round per" hint="lines added plus deleted">
              <Select
                width={220}
                align="start"
                value={String(appRounds.linesPerRound)}
                onChange={(v) => patchRounds({ linesPerRound: Number(v) })}
                options={[100, 200, 250, 500, 750, 1000, 1500, 2000].map((n) => ({
                  value: String(n),
                  label: `${n} lines`,
                }))}
              />
            </Field>
            <Field label="Ceiling" hint="no diff buys more than this">
              <Select
                width={220}
                align="start"
                value={String(appRounds.max)}
                onChange={(v) => patchRounds({ max: Number(v) })}
                options={[2, 3, 4, 6, 8, 12, 20].map((n) => ({
                  value: String(n),
                  label: `${n} rounds`,
                }))}
              />
            </Field>
            {/* The law, run on four diff sizes: a formula in prose is a thing
                people get wrong by one round, worked numbers are not. */}
            <p className="mt-1 text-2xs leading-snug text-faint">
              {[50, 600, 1500, 5000]
                .map(
                  (n) =>
                    `${n.toLocaleString()} lines → ` +
                    `${reviewRoundCap({ maxRounds: reviewAgent.maxRounds ?? DEFAULT_REVIEW_MAX_ROUNDS, rounds: appRounds }, n)}`,
                )
                .join(" · ")}
            </p>
          </>
        )}
      </div>

      <div className="border-t border-line-soft pt-3">
        <SectionLabel className="mb-1.5 px-0">Worktrees</SectionLabel>
        {/* On by default, unlike the spawn toggle under Chat — see the schema
            comment on `worktreeCleanup`. Removal is gated on merged + clean +
            pushed + nothing running in it; this switch is for turning the whole
            thing off, not for making it safer. */}
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-xs font-medium text-secondary">Clean up merged worktrees</div>
            <p className="mt-0.5 text-2xs leading-snug text-faint">
              Removes a worktree once its branch has merged, the tree is clean, everything is
              pushed and nothing is running in it — when the owning chat goes idle, and hourly
              for the ones whose chat never came back. <span className="font-mono">git
              worktree lock</span> keeps any tree permanently.
            </p>
          </div>
          <Switch
            checked={draft.worktreeCleanup?.enabled !== false}
            onChange={(v) =>
              patch({
                worktreeCleanup: {
                  enabled: v,
                  deleteBranch: draft.worktreeCleanup?.deleteBranch ?? true,
                },
              })
            }
            label={draft.worktreeCleanup?.enabled !== false ? "Automatic" : "Off"}
          />
        </div>
        {draft.worktreeCleanup?.enabled !== false && (
          <div className="mt-2.5 flex items-start justify-between gap-3 pl-3">
            <div className="min-w-0">
              <div className="text-xs font-medium text-secondary">Delete the branch too</div>
              <p className="mt-0.5 text-2xs leading-snug text-faint">
                <span className="font-mono">git worktree remove</span> leaves the local branch
                behind, so without this a drained backlog leaves one dead ref per tree.
              </p>
            </div>
            <Switch
              checked={draft.worktreeCleanup?.deleteBranch !== false}
              onChange={(v) =>
                patch({
                  worktreeCleanup: {
                    enabled: draft.worktreeCleanup?.enabled ?? true,
                    deleteBranch: v,
                  },
                })
              }
              label={draft.worktreeCleanup?.deleteBranch !== false ? "Yes" : "Keep"}
            />
          </div>
        )}
      </div>

      <div className="border-t border-line-soft pt-3">
        <SectionLabel className="mb-1.5 px-0">Issues</SectionLabel>
        {/* The master switch only. Enrolment is per project (Project settings →
            Issues), so this is never what turns the feature ON — it is the one
            place that turns every project OFF at once. */}
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-xs font-medium text-secondary">Start chats from new issues</div>
            <p className="mt-0.5 text-2xs leading-snug text-faint">
              Polls the tracker of every project that opted in (Project settings → Issues) and
              starts a chat for each batch of newly opened issues. Off here stops all of them,
              whatever the projects say.
            </p>
          </div>
          <Switch
            checked={draft.issueWatcher?.enabled !== false}
            onChange={(v) => patch({ issueWatcher: { enabled: v } })}
            label={draft.issueWatcher?.enabled !== false ? "On" : "Off"}
          />
        </div>
      </div>

      <div className="border-t border-line-soft pt-3">
        <SectionLabel className="mb-1.5 px-0">New projects</SectionLabel>
        {/* Only ever consulted when a config dir is PLACED for the first time —
            a project that already has one keeps it whatever this says, which is
            what makes the setting safe to flip on a live install. */}
        <Field label="New project config" hint="where a new project's config dir goes">
          <Select
            width={280}
            align="start"
            value={draft.projectConfigLocation ?? "external"}
            onChange={(projectConfigLocation) => patch({ projectConfigLocation })}
            options={configLocationOptions}
          />
        </Field>
      </div>
    </div>
  );
}
