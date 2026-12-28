/**
 * ReviewerSection — who reviews the PRs agents open in this project.
 *
 * This page exists because the reviewer is assembled from two things that live
 * in different places and fail in different ways, and neither is discoverable on
 * its own:
 *
 *   - the per-project POLICY, in the committed `.dispatch/project.yaml`;
 *   - the app-wide ACCOUNT and its token, in the config dir, because this half
 *     is a secret and the manifest is committed.
 *
 * So the panel's real job is not the toggles. It is to make the dedicated-account
 * path SET UP CORRECTLY, because that path has two failure modes that are both
 * invisible until the first PR: a token that does not authenticate, and an
 * account that authenticates fine but was never invited to the repository —
 * which GitHub rejects only at request time with "Reviews may only be requested
 * from collaborators". Hence the numbered steps and a check that actually asks
 * GitHub, rather than a token box and good luck.
 *
 * CONTROLLED for the policy half (it renders the caller's draft and reports
 * edits upward, so the owning view batches one Save into `project.yaml`), and
 * SELF-MANAGING for the credential half — that one is app-wide server state with
 * its own endpoints, and batching a secret behind the project's Save button
 * would make "did my token save?" depend on a button labelled something else.
 */
import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  Cpu,
  Gauge,
  Loader2,
  Plus,
  Ruler,
  ScanEye,
  Trash2,
  TriangleAlert,
  UserRound,
  Users,
  X,
} from "lucide-react";
import {
  AGENT_TASKS,
  DEFAULT_REVIEW_MAX_ROUNDS,
  DEFAULT_REVIEW_ROUNDS,
  listProviders,
  projectHarnessOf,
  providerDefaults,
  providerIds,
  resolveChatPosture,
  applyReviewAgentDefaults,
  authorReviewerRoster,
  providerFor,
  COPILOT_LOGIN,
  resolveWorkflow,
  reviewRoundCap,
  withDedicatedReviewer,
  type Effort,
  type HarnessKind,
  type LayerSource,
  type PostureProject,
  type PostureSettings,
  type ReviewerCheck,
  type ReviewerIdentity,
  type ReviewerRosterEntry,
  type ReviewerStatus,
  type ReviewerVerify,
  type ReviewRoundsPolicy,
  type WorkflowConfig,
  type WorkflowReviewAgentConfig,
} from "@dispatch/shared";
import { api } from "../../lib/api.js";
import { harnessLabel } from "../../lib/harness.js";
import {
  layeredModelOptionsFor,
  providerRuntimeHint,
  useProviderCatalogs,
} from "../../lib/useProviderCatalogs.js";
import { useSettings } from "../../stores/settings.js";
import { EFFORT_OPTIONS } from "../../lib/efforts.js";
import { Button } from "../ui/Button.js";
import { IconButton } from "../ui/IconButton.js";
import { Select } from "../ui/Select.js";
import { Spinner } from "../ui/Spinner.js";
import { Switch } from "../ui/Switch.js";
import { OptionCard, ToggleRow } from "../ui/ToggleRow.js";
import { cn } from "../../lib/cn.js";
import { LayeredField } from "./LayeredField.js";

/* -------------------------------------------------- what the reviewer runs on */

/** One reviewer field beneath the project's pin: its value, and where it is from. */
interface ReviewerInherited<T> {
  value: T;
  source: LayerSource;
  /** The provenance in words. The layer names alone can't tell the app's
   *  REVIEWER default from its chat default, and both feed the reviewer. */
  from: string;
}

export interface ReviewerRun {
  /** The provider "Same as the project" means. */
  projectProvider: ReviewerInherited<HarnessKind | undefined>;
  /** The provider the review actually runs on: the pin, else the project's. */
  provider: HarnessKind | undefined;
  /** What an unpinned model resolves to on that provider (`undefined` = the
   *  provider's own default). */
  model: ReviewerInherited<string | undefined>;
  /** What an unpinned effort resolves to on that provider. */
  effort: ReviewerInherited<Effort>;
}

/**
 * What a review launched on this project runs on, for each field the project
 * did NOT pin — the same chain the server walks, so a blank here can say what
 * it means. The pane used to say "Provider default · unpinned" while the app's
 * per-provider reviewer model was the one that actually ran.
 *
 * The server's half, for when it changes: `runOn` (agent-tasks.ts) fills an
 * unpinned model and effort from `harness.defaults[provider].reviewer`, for the
 * provider the review ACTUALLY runs on; `launchAgentTask` bottoms effort out at
 * the task's `defaultEffort`; and a model still unset there goes to
 * `createChat`, which resolves it like any new chat — the project's chat model
 * if the project runs that provider, else the app's chat model for it.
 */
export function resolveReviewerRun(
  authored: WorkflowReviewAgentConfig | undefined,
  project: PostureProject | undefined,
  app: PostureSettings,
): ReviewerRun {
  const projectProvider = projectHarnessOf(project, app);
  const provider = authored?.harness ?? projectProvider;
  const name = provider ? harnessLabel(provider) : "";
  const reviewer = provider ? providerDefaults(app.harness, provider).reviewer : undefined;

  const providerSource: LayerSource = project?.harness
    ? "project"
    : app.harness?.defaultHarness
      ? "app"
      : "default";

  let model: ReviewerRun["model"];
  if (reviewer?.model) {
    model = { value: reviewer.model, source: "app", from: `from your app's ${name} reviewer default` };
  } else {
    const chat = resolveChatPosture({ chat: { harness: provider }, project, settings: app }).model;
    model = !chat.effective
      ? { value: undefined, source: "default", from: "— the provider picks" }
      : chat.source === "project"
        ? { value: chat.effective, source: "project", from: "from this project's chat defaults" }
        : { value: chat.effective, source: "app", from: `from your app's ${name} chat default` };
  }

  const effort: ReviewerRun["effort"] = reviewer?.effort
    ? { value: reviewer.effort, source: "app", from: `from your app's ${name} reviewer default` }
    : {
        value: AGENT_TASKS["pr:review"].defaultEffort,
        source: "default",
        from: ", the reviewer's built-in default",
      };

  return {
    projectProvider: {
      value: projectProvider,
      source: providerSource,
      from:
        providerSource === "project"
          ? "from this project's chat defaults"
          : providerSource === "app"
            ? "from your app settings, like this project's chats"
            : "— no provider is set anywhere",
    },
    provider,
    model,
    effort,
  };
}

interface IdentityOption {
  id: ReviewerIdentity;
  label: string;
  blurb: string;
  /** The consequences, shown on the selected card — same shape as the profile picker. */
  effects: string[];
}

const IDENTITIES: IdentityOption[] = [
  {
    id: "self",
    label: "Review as you",
    blurb: "Posts under your own GitHub login. Nothing to set up.",
    effects: [
      "Works immediately — uses the `gh` login this machine already has",
      "GitHub refuses a verdict on your own PR, so reviews land as comments",
      "Inline comments are still review threads, and still block the merge",
      "Nothing sits in GitHub's reviewer queue — Dispatch tracks the request itself",
    ],
  },
  {
    id: "dedicated",
    label: "Dedicated account",
    blurb: "A machine account with its own name and avatar on the PR.",
    effects: [
      "Appears in GitHub's reviewer dropdown, so requesting it IS the trigger",
      "Can genuinely request changes, not just comment",
      "Reviews are attributable — obvious at a glance who said what",
      "Needs one free GitHub account, invited to this repo with Read access",
    ],
  },
];

/**
 * The round cap, as offered here.
 *
 * `1` is one-and-done — the reviewer reads the PR once and never comes back,
 * however many times the author pushes. `WorkflowReviewAgentConfigSchema` has
 * always allowed it (`min(1)`), so a hand-written manifest could ask for it and
 * this picker could not, which is the kind of gap nobody finds until they go
 * looking for it in the file.
 *
 * Spelled out rather than counted, because `1 rounds` is wrong and `1 round`
 * still doesn't say what it costs you: at this setting a push does NOT buy
 * another look — the cap is checked before the "new code re-arms the reviewer"
 * rule, so it stops the loop outright.
 */
const ROUND_OPTIONS = [
  { value: "1", label: "1 round · no re-review" },
  ...[2, 3, 4, 6, 8, 12].map((n) => ({ value: String(n), label: `${n} rounds` })),
];

/** How many lines of diff buy one more round, under a `dynamic` policy. */
const LINES_PER_ROUND_OPTIONS = [100, 200, 250, 500, 750, 1000, 1500, 2000].map((n) => ({
  value: String(n),
  label: `${n} lines`,
}));

/** The diff sizes the preview line walks, so the law is legible before it runs. */
const PREVIEW_SIZES = [50, 600, 1500, 5000];

const nf = new Intl.NumberFormat();

export function ReviewerSection({
  value,
  onChange,
  projectId,
  repo,
  projectDefaults,
  fromManifest,
  inRepo,
  disabled,
}: {
  value: WorkflowConfig;
  onChange: (next: WorkflowConfig) => void;
  /** Lets the setup check ask GitHub whether the account can actually be requested here. */
  projectId?: string;
  /**
   * The project's chat defaults as `project.yaml` has them: what "Same as the
   * project" means, and — on that provider — the model a reviewer inherits
   * when neither the project nor the app pins one for reviews.
   */
  projectDefaults?: PostureProject;
  /** `owner/name` when the view knows it — display only, for the setup steps. */
  repo?: string;
  fromManifest?: boolean;
  /** Whether that manifest is inside the working tree (wording only). */
  inRepo?: boolean;
  disabled?: boolean;
}) {
  // Resolved as though the profile were already `review`, because it is what the
  // draft AUTHORS that this pane edits. `resolveWorkflow` clamps `pr` INERT off
  // the review rung, so resolving the draft as-is would render every control
  // here dead on a `none`/`commit` project — a toggle you can click that springs
  // straight back, under a banner promising these settings are kept either way.
  const pr = resolveWorkflow({ workflow: { ...value, profile: "review" } }).pr;
  // The app layer goes on here for the same reason the server applies it in
  // `resolveReviewer`: `resolveWorkflow` is pure and knows nothing about this
  // install, so without the overlay every control in this pane would render the
  // SHIPPED default while the reviewer actually ran on the app's.
  const app = useSettings((st) => st.app);
  const appDefaults = app.reviewAgent;
  const authored = value.pr?.reviewAgent;
  const resolved = applyReviewAgentDefaults(pr.reviewAgent, authored, appDefaults);
  const rounds = resolved.rounds;
  // What each "App default" option actually resolves to — the install's value
  // where it has one, the shipped value otherwise. Read off the raw app layer
  // rather than off `resolved`, which has the project's own pins mixed in and
  // so would show a project its OWN number as the thing it would inherit.
  const appMaxRounds = appDefaults?.maxRounds ?? DEFAULT_REVIEW_MAX_ROUNDS;
  const appRounds = {
    mode: appDefaults?.rounds?.mode ?? DEFAULT_REVIEW_ROUNDS.mode,
    base: appDefaults?.rounds?.base ?? DEFAULT_REVIEW_ROUNDS.base,
    linesPerRound: appDefaults?.rounds?.linesPerRound ?? DEFAULT_REVIEW_ROUNDS.linesPerRound,
    max: appDefaults?.rounds?.max ?? DEFAULT_REVIEW_ROUNDS.max,
  };
  const isReviewProfile = value.profile === "review";
  // Known once `DedicatedAccount` has read it. Until then, and with no account
  // stored, the server asks nobody extra — so neither does the list claim to.
  const [accountLogin, setAccountLogin] = useState<string>();

  const patchPr = (p: Partial<NonNullable<WorkflowConfig["pr"]>>) =>
    onChange({ ...value, pr: { ...value.pr, ...p } });
  const patch = (p: Partial<NonNullable<NonNullable<WorkflowConfig["pr"]>["reviewAgent"]>>) =>
    patchPr({ reviewAgent: { ...value.pr?.reviewAgent, ...p } });
  // One field of the sizing law at a time, each clearable back to "app default"
  // on its own — the knobs are independent decisions and pinning `max` should
  // not silently pin `linesPerRound` to whatever was on screen at the time.
  const patchRounds = (p: Partial<ReviewRoundsPolicy>) =>
    patch({ rounds: { ...authored?.rounds, ...p } });
  // `null` survives the spread above and reaches the writer, which deletes the
  // key — see `WorkflowReviewAgentConfigSchema`. `undefined` would not: it is
  // dropped by JSON, read as "not mentioned", and merged back to the old pin.

  const { harnesses, catalogs } = useProviderCatalogs();
  const run = resolveReviewerRun(authored, projectDefaults, app);
  // The registry label, as the picker's own rows wear it ("Claude Code", not "Claude").
  const providerName = (k: HarnessKind | undefined) => (k ? providerFor(k).label : "none set");
  const providerOptions = providerIds().map((kind) => ({
    value: kind,
    label: providerFor(kind).label,
    hint: providerRuntimeHint(harnesses, kind),
  }));
  // A model is only pinnable once the provider is: model ids belong to one
  // provider, and a pin that followed the project's provider would name a model
  // the reviewer's runtime doesn't have the day the project switched.
  const catalog = run.provider ? (catalogs[run.provider] ?? []) : [];
  const modelPin = authored?.model ?? undefined;
  const modelShown = modelPin ?? run.model.value ?? "";
  const modelLabelOf = (m: string | undefined) =>
    m ? (catalog.find((c) => c.value === m)?.label ?? m) : "Provider default";
  // Its "Provider default" row only means that when nothing beneath pins a
  // model. See `layeredModelOptionsFor`.
  const modelOptions = layeredModelOptionsFor(catalog, modelShown, run.model.value);
  // The provider's own effort levels, like the project's chat Effort: a level
  // the reviewer's runtime doesn't have is not a choice. A pin outside the list
  // (a hand edit, a provider switch) stays shown rather than going blank.
  const effortPin = authored?.effort ?? undefined;
  const supported =
    harnesses.find((h) => h.kind === run.provider)?.capabilities.efforts ??
    listProviders().find((p) => p.id === run.provider)?.efforts ??
    [];
  const effortOptions = EFFORT_OPTIONS.filter(
    (o) => !supported.length || supported.includes(o.value) || o.value === effortPin,
  );
  const effortLabelOf = (e: Effort) => EFFORT_OPTIONS.find((o) => o.value === e)?.label ?? e;

  return (
    <div className="space-y-4">
      {/* The reviewer is inert without a PR to review. Saying so here beats a
          panel of live-looking controls that quietly do nothing. */}
      {!isReviewProfile && (
        <div className="flex items-start gap-2 rounded-md border border-warn-line bg-warn-ghost px-3 py-2">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warn" />
          <p className="text-2xs leading-snug text-secondary">
            The workflow is <span className="cm-mono">{value.profile}</span>, which opens no PRs.
            These apply once it is set to <span className="font-medium">Review</span>.
          </p>
        </div>
      )}

      {/* GitHub's queue first, Dispatch's reviewer second: the list is who gets
          ASKED when a PR opens, and the agent below is a separate answer to the
          same question. They are not alternatives — a project can have both. */}
      <ReviewerList
        value={pr.reviewerRoster}
        onChange={(roster) => patchPr({ reviewers: authorReviewerRoster(roster) })}
        requireReview={pr.requireReview}
        dedicatedLogin={resolved.enabled && resolved.identity === "dedicated" ? accountLogin : undefined}
        disabled={disabled}
      />

      <div className="rounded-md border border-line bg-panel-2/40">
        <ToggleRow
          checked={resolved.enabled}
          onChange={(v) => patch({ enabled: v })}
          disabled={disabled}
          className="px-3 py-2.5"
          icon={<ScanEye />}
          title="Review PRs with a Dispatch agent"
          // On top of the GitHub list above, not instead of it: off means PRs wait
          // only for the reviewers GitHub was asked for.
          description="A Dispatch chat reviews each PR and posts a GitHub review, in addition to the reviewers above."
        >
          <>
            <div className="grid grid-cols-2 gap-2 border-t border-line-soft p-2">
              {IDENTITIES.map((opt) => (
                <OptionCard
                  key={opt.id}
                  selected={resolved.identity === opt.id}
                  onSelect={() => patch({ identity: opt.id })}
                  disabled={disabled}
                  icon={<UserRound />}
                  label={opt.label}
                  blurb={opt.blurb}
                  effects={opt.effects}
                />
              ))}
            </div>

            {resolved.identity === "dedicated" && (
              <DedicatedAccount projectId={projectId} repo={repo} onAccount={setAccountLogin} />
            )}

            <div className="space-y-2.5 border-t border-line-soft px-3 py-2.5">
              {/* Provider, model and effort each show what the review will
                  ACTUALLY run on, pinned here or not, and where an unpinned one
                  comes from — see `resolveReviewerRun`. */}
              <LayeredField
                label="Provider"
                description="The reviewer can run on a different provider than the project's own chats."
                pinned={!!authored?.harness}
                source={authored?.harness ? "project" : run.projectProvider.source}
                inheritedLabel={`Same as the project (${providerName(run.projectProvider.value)})`}
                inheritedSource={run.projectProvider.source}
                inheritedFrom={run.projectProvider.from}
                // `null`, not `undefined`: the save MERGES, so an omitted key
                // keeps its old value and the old pin would stay in project.yaml.
                // The model goes with it — it belonged to that provider.
                onReset={() => patch({ harness: null, model: null })}
                disabled={disabled}
              >
                <Select<HarnessKind | "">
                  options={providerOptions}
                  value={run.provider ?? ""}
                  inherit={{
                    label: `Same as the project · ${providerName(run.projectProvider.value)}`,
                    hint: run.projectProvider.source === "default" ? "unset" : run.projectProvider.source,
                    active: !authored?.harness,
                    onSelect: () => patch({ harness: null, model: null }),
                  }}
                  // Switching provider drops the model with it — carrying a
                  // Claude model id onto Codex is the mismatch this pairing
                  // exists to prevent. Re-picking the same one keeps it.
                  onChange={(v) => {
                    const harness = (v || null) as HarnessKind | null;
                    if (harness === (authored?.harness ?? null)) return;
                    patch({ harness, model: null });
                  }}
                  leftIcon={<Cpu />}
                  align="end"
                  width={240}
                />
              </LayeredField>

              <LayeredField
                label="Model"
                description={
                  authored?.harness
                    ? `From ${harnessLabel(authored.harness)}'s catalogue.`
                    : "Pin a provider above to pick a model. Until then the reviewer runs this one."
                }
                pinned={modelPin !== undefined}
                source={modelPin !== undefined ? "project" : run.model.source}
                inheritedLabel={modelLabelOf(run.model.value)}
                inheritedSource={run.model.source}
                inheritedFrom={run.model.from}
                onReset={() => patch({ model: null })}
                disabled={disabled}
              >
                {authored?.harness ? (
                  <Select
                    options={modelOptions}
                    value={modelShown}
                    inherit={{
                      label: `Inherit · ${modelLabelOf(run.model.value)}`,
                      hint: run.model.source === "default" ? "provider" : run.model.source,
                      active: modelPin === undefined,
                      onSelect: () => patch({ model: null }),
                    }}
                    onChange={(v) => patch({ model: v || null })}
                    align="end"
                    width={240}
                  />
                ) : (
                  // Read-only: there is no pin to make without a provider, but
                  // the model that WILL run is still the answer to show. Hiding
                  // the row is how an app pin came to apply with nothing on
                  // screen saying so.
                  // A hand-written `model` with no `harness` is honoured by the
                  // server as-is, so a pin still wins here.
                  <span className="inline-flex h-6 items-center px-2 text-xs text-muted">
                    {modelLabelOf(modelPin ?? run.model.value)}
                  </span>
                )}
              </LayeredField>

              <LayeredField
                label="Effort"
                description="Defaults to high. Settings → Review & shipping sets the app default."
                pinned={effortPin !== undefined}
                source={effortPin !== undefined ? "project" : run.effort.source}
                inheritedLabel={effortLabelOf(run.effort.value)}
                inheritedSource={run.effort.source}
                inheritedFrom={run.effort.from}
                onReset={() => patch({ effort: null })}
                disabled={disabled}
              >
                <Select<Effort>
                  options={effortOptions}
                  value={effortPin ?? run.effort.value}
                  inherit={{
                    label: `Inherit · ${effortLabelOf(run.effort.value)}`,
                    hint: run.effort.source === "default" ? "built-in" : run.effort.source,
                    active: effortPin === undefined,
                    onSelect: () => patch({ effort: null }),
                  }}
                  onChange={(v) => patch({ effort: v })}
                  leftIcon={<Gauge />}
                  align="end"
                  width={200}
                />
              </LayeredField>

              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line-soft pt-2.5">
                <label className="flex items-center gap-2">
                  <span className="text-2xs text-faint">Rounds</span>
                  {/* Unset defers to Settings → Review & shipping's round policy. */}
                  <Select
                    options={[
                      {
                        value: "",
                        label: "App default",
                        hint: appRounds.mode === "dynamic" ? "scaled" : "fixed",
                      },
                      { value: "static", label: "Fixed cap" },
                      { value: "dynamic", label: "Scale to the diff" },
                    ]}
                    value={authored?.rounds?.mode ?? ""}
                    onChange={(v) =>
                      patchRounds({ mode: (v || null) as ReviewRoundsPolicy["mode"] })
                    }
                    leftIcon={<Ruler />}
                    width={190}
                  />
                </label>
              </div>
              {/* The knobs on their OWN row. Inlined beside Effort and the mode
                  they made five selects on one line, which wrapped into a
                  staircase at the pane's real width — the ceiling ended up on a
                  line of its own, reading as though it belonged to the next
                  section. */}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                {rounds.mode === "static" ? (
                  <label className="flex items-center gap-2">
                    <span className="text-2xs text-faint">Cap</span>
                    <Select
                      options={[
                        {
                          value: "",
                          label: "App default",
                          hint: `${appMaxRounds}`,
                        },
                        ...ROUND_OPTIONS,
                      ]}
                      value={authored?.maxRounds != null ? String(authored.maxRounds) : ""}
                      onChange={(v) => patch({ maxRounds: v ? Number(v) : null })}
                      width={180}
                    />
                  </label>
                ) : (
                  <>
                    <label className="flex items-center gap-2">
                      <span className="text-2xs text-faint">Start at</span>
                      <Select
                        options={[
                          { value: "", label: "App default", hint: `${appRounds.base}` },
                          ...[1, 2, 3, 4].map((n) => ({
                            value: String(n),
                            label: n === 1 ? "1 round" : `${n} rounds`,
                          })),
                        ]}
                        value={authored?.rounds?.base != null ? String(authored.rounds.base) : ""}
                        onChange={(v) => patchRounds({ base: v ? Number(v) : null })}
                        width={160}
                      />
                    </label>
                    <label className="flex items-center gap-2">
                      <span className="text-2xs text-faint">+1 round per</span>
                      <Select
                        options={[
                          {
                            value: "",
                            label: "App default",
                            hint: `${nf.format(appRounds.linesPerRound)} lines`,
                          },
                          ...LINES_PER_ROUND_OPTIONS,
                        ]}
                        value={
                          authored?.rounds?.linesPerRound != null
                            ? String(authored.rounds.linesPerRound)
                            : ""
                        }
                        onChange={(v) => patchRounds({ linesPerRound: v ? Number(v) : null })}
                        width={170}
                      />
                    </label>
                    <label className="flex items-center gap-2">
                      <span className="text-2xs text-faint">Ceiling</span>
                      <Select
                        options={[
                          { value: "", label: "App default", hint: `${appRounds.max}` },
                          ...ROUND_OPTIONS,
                        ]}
                        value={authored?.rounds?.max != null ? String(authored.rounds.max) : ""}
                        onChange={(v) => patchRounds({ max: v ? Number(v) : null })}
                        width={180}
                      />
                    </label>
                  </>
                )}
              </div>
              {/* The law, run on four diff sizes. A formula in prose is a thing
                  people get wrong by one round; the worked numbers are not. */}
              {rounds.mode === "dynamic" && (
                <p className="text-2xs leading-snug text-faint">
                  {PREVIEW_SIZES.map(
                    (n) => `${nf.format(n)} lines → ${reviewRoundCap(resolved, n)}`,
                  ).join(" · ")}
                  {" · never more than "}
                  {rounds.max}.
                </p>
              )}
              {/* A review is only spent on the code it read, so a push re-arms it;
                  the cap is what stops a PR that never converges. Scaled to the
                  diff it is recomputed every sweep, so a branch that grows past
                  the next bracket earns its extra round there and then. */}
              <p className="text-2xs leading-snug text-faint">
                Each push re-requests review, up to this cap.
              </p>

              <ToggleRow
                checked={resolved.post}
                onChange={(v) => patch({ post: v })}
                disabled={disabled}
                className="border-t border-line-soft pt-2.5"
                title="Post to GitHub"
                description="Off is a dry run: findings stay in the reviewer's chat."
              />

              <div className="border-t border-line-soft pt-2.5">
                <div className="mb-1 text-xs font-medium text-secondary">
                  What to be strict about
                </div>
                <p className="mb-1.5 text-2xs leading-snug text-faint">
                  Optional. Added to the reviewer&rsquo;s brief.
                </p>
                <textarea
                  value={value.pr?.reviewAgent?.instructions ?? ""}
                  onChange={(e) => patch({ instructions: e.target.value })}
                  rows={3}
                  disabled={disabled}
                  placeholder="e.g. be strict about anything spawning a subprocess or touching the shutdown path; skip the generated client types"
                  className={cn(
                    "w-full resize-y rounded-md border border-line bg-inset px-2.5 py-2",
                    "text-xs leading-relaxed text-secondary placeholder:text-faint",
                    "focus:border-accent-line focus:outline-none disabled:opacity-60",
                  )}
                />
              </div>
            </div>
          </>
        </ToggleRow>
      </div>

      {fromManifest && (
        <p className="text-2xs leading-snug text-faint">
          {/* The account and its token are never written there — they belong to
              this install, not to the project. */}
          Saved to <span className="cm-mono">workflow.pr</span> in{" "}
          {inRepo ? "this repo’s " : "this project’s "}
          <span className="cm-mono">project.yaml</span>. The reviewer account&rsquo;s token is not.
        </p>
      )}
    </div>
  );
}

/* -------------------------------------------------------- the GitHub queue */

/**
 * `workflow.pr.reviewers` — the logins `create_pr` and `request_review` ask.
 *
 * Editable here because this is the page you are already on when you ask "who
 * reviews my PRs", and until now the answer was only editable by hand in the
 * YAML. Entries are GitHub logins or `org/team` slugs; a `/` is what routes one
 * to `team_reviewers[]` (see `GitHubService.requestReviewers`), so the slash is
 * load-bearing rather than cosmetic and the row says which one it made.
 *
 * An EMPTY list is a decision, not an unset field — `resolveWorkflow` reads it
 * with `?? base` precisely so `reviewers: []` means "ask nobody" instead of
 * falling back to the profile's Copilot default. So the empty state says what
 * that choice costs rather than looking like a form you forgot to fill in.
 *
 * Each row has a SWITCH as well as a delete, because who reviews here is
 * something people alternate — Copilot on the noisy weeks, a named account on
 * the careful ones — and a list that only supported add and remove made every
 * switch a retype of a login that has to be exactly right (`[bot]` suffix and
 * all) to work at all. Getting it wrong is silent: GitHub takes the request and
 * queues nobody, and the PR waits for a review that is never coming.
 */
export function ReviewerList({
  value,
  onChange,
  requireReview,
  dedicatedLogin,
  disabled,
}: {
  value: ReviewerRosterEntry[];
  onChange: (next: ReviewerRosterEntry[]) => void;
  /** Drives the empty-state warning: with this off, an empty list blocks nothing. */
  requireReview: boolean;
  /** The account Dispatch reviews as here, which is asked without being listed. */
  dedicatedLogin?: string;
  disabled?: boolean;
}) {
  const [entry, setEntry] = useState("");
  const listed = value.filter((r) => r.enabled).map((r) => r.login);
  const asked = dedicatedLogin ? withDedicatedReviewer(value, dedicatedLogin) : listed;
  const unlisted = asked.length > listed.length;

  const add = () => {
    // A pasted `@octocat` is the same reviewer as `octocat`, and GitHub would
    // reject the `@`. Same for a case-different duplicate: logins are
    // case-insensitive, so two rows would ask one person twice.
    const login = entry.trim().replace(/^@/, "");
    if (!login) return;
    const at = value.findIndex((v) => v.login.toLowerCase() === login.toLowerCase());
    // Typing the login of a row that is switched off SWITCHES IT ON. The
    // alternative is a button that visibly does nothing, on the one input where
    // "nothing happened" and "I typed it wrong" look identical.
    if (at >= 0) onChange(value.map((v, i) => (i === at ? { ...v, enabled: true } : v)));
    else onChange([...value, { login, enabled: true }]);
    setEntry("");
  };

  const setEnabled = (login: string, enabled: boolean) =>
    onChange(value.map((v) => (v.login === login ? { ...v, enabled } : v)));

  return (
    <div className="rounded-md border border-line bg-panel-2/40">
      <div className="flex items-center gap-2 px-3 py-2 [&_svg]:size-3.5">
        <Users className="shrink-0 text-muted" />
        <span className="text-sm font-semibold text-primary">Request review from</span>
        <span className="ml-auto truncate text-2xs text-faint">
          asked on every <span className="cm-mono">create_pr</span> and{" "}
          <span className="cm-mono">request_review</span>
        </span>
      </div>

      {value.length > 0 && (
        <ul className="border-t border-line-soft">
          {value.map(({ login, enabled }) => {
            const team = login.includes("/");
            const Icon = team ? Users : login.endsWith("]") ? Bot : UserRound;
            return (
              // Keyed by login, which `normalizeReviewerRoster` guarantees is
              // unique (case-insensitively) — the same guarantee the handlers
              // below lean on when they match a row by its login.
              <li
                key={login}
                className="flex items-center gap-2 border-b border-line-soft px-3 py-1.5 last:border-b-0"
              >
                <Icon className={cn("size-3.5 shrink-0", enabled ? "text-muted" : "text-faint")} />
                <span
                  className={cn(
                    "cm-mono truncate text-xs",
                    enabled ? "text-secondary" : "text-faint line-through decoration-faint",
                  )}
                >
                  {login}
                </span>
                <span className="ml-auto shrink-0 text-2xs text-faint">
                  {enabled ? (team ? "team" : "user") : "off"}
                </span>
                <Switch
                  checked={enabled}
                  onChange={(v) => setEnabled(login, v)}
                  label=""
                  ariaLabel={enabled ? `Stop asking ${login}` : `Ask ${login} again`}
                  disabled={disabled}
                />
                <IconButton
                  size="sm"
                  tip={`Remove ${login} from the list`}
                  disabled={disabled}
                  onClick={() => onChange(value.filter((v) => v.login !== login))}
                >
                  <X />
                </IconButton>
              </li>
            );
          })}
        </ul>
      )}

      {unlisted && (
        <p className="border-t border-line-soft px-3 py-2 text-2xs leading-snug text-faint">
          <span className="cm-mono">{dedicatedLogin}</span> is asked too, as this project&rsquo;s
          dedicated account.
        </p>
      )}

      {asked.length === 0 && (
        <div className="flex items-start gap-2 border-t border-line-soft px-3 py-2">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warn" />
          <p className="text-2xs leading-snug text-secondary">
            {value.length > 0
              ? "Every reviewer here is switched off, so GitHub is asked for no review when a PR opens"
              : "Nobody. GitHub is asked for no review when a PR opens here"}
            {requireReview ? (
              <>
                {" "}
                — and because this project requires a review,{" "}
                <span className="cm-mono">approve_pr</span> will refuse to land one for{" "}
                <span className="cm-mono">no-review</span> with nobody it can suggest asking.
              </>
            ) : (
              "."
            )}
          </p>
        </div>
      )}

      <div className="flex items-center gap-2 border-t border-line-soft px-3 py-2">
        <input
          value={entry}
          onChange={(e) => setEntry(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          placeholder="octocat, or my-org/reviewers for a team"
          className={cn(
            "min-w-0 flex-1 rounded-md border border-line bg-inset px-2.5 py-1.5",
            "cm-mono text-xs text-secondary placeholder:font-sans placeholder:text-faint",
            "focus:border-accent-line focus:outline-none disabled:opacity-60",
          )}
        />
        <Button size="sm" leftIcon={<Plus />} disabled={disabled || !entry.trim()} onClick={add}>
          Add
        </Button>
        {/* Gone once Copilot is IN the list, on or off — a muted row already has
            its own switch two lines up, and a button that re-adds what you can
            see would either duplicate the row or silently do nothing. */}
        {!value.some((v) => v.login.toLowerCase() === COPILOT_LOGIN) && (
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled}
            onClick={() => onChange([...value, { login: COPILOT_LOGIN, enabled: true }])}
          >
            Add Copilot
          </Button>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ the account */

/**
 * The dedicated account: set it up, prove it works, or take it away.
 *
 * Saves and verifies against its own endpoints rather than riding the project's
 * Save button — see the file docblock. The token is write-only: it goes up on a
 * PUT and nothing ever sends it back, so this component can show that an account
 * is configured but can never re-display its secret.
 */
function DedicatedAccount({
  projectId,
  repo,
  onAccount,
}: {
  projectId?: string;
  repo?: string;
  /** Told which account is stored whenever that is read or changes. */
  onAccount: (login: string | undefined) => void;
}) {
  const [status, setStatus] = useState<ReviewerStatus | null>(null);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState<"load" | "save" | "verify" | "remove" | null>("load");
  const [verify, setVerify] = useState<ReviewerVerify | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setBusy("load");
    try {
      setStatus(await api.reviewer.get());
    } catch {
      setStatus({ configured: false });
    } finally {
      setBusy(null);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (status) onAccount(status.configured ? status.login : undefined);
  }, [status, onAccount]);

  const save = async () => {
    if (!token.trim()) return;
    setBusy("save");
    setError(null);
    try {
      const res = await api.reviewer.save({ token: token.trim(), projectId });
      setStatus(res);
      setVerify(res.verify);
      // Drop it from component state the moment it is stored. Nothing reads it
      // back, and a secret sitting in a React tree is a secret in a heap dump.
      setToken("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const recheck = async () => {
    setBusy("verify");
    setError(null);
    try {
      setVerify(await api.reviewer.verify({ projectId }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    setBusy("remove");
    try {
      await api.reviewer.remove();
      setStatus({ configured: false });
      setVerify(null);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-3 border-t border-line-soft px-3 py-2.5">
      {status?.configured ? (
        <div className="flex items-center gap-2">
          <span className="flex min-w-0 items-center gap-1.5">
            <Check className="size-3.5 shrink-0 text-success" />
            <span className="truncate text-xs text-secondary">
              Reviewing as <span className="font-medium">{status.login}</span>
            </span>
          </span>
          <span className="ml-auto flex items-center gap-1">
            <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void recheck()}>
              {busy === "verify" ? <Spinner size={12} /> : "Check again"}
            </Button>
            <IconButton size="sm" tip="Remove this account" disabled={busy !== null} onClick={() => void remove()}>
              {busy === "remove" ? <Spinner size={12} /> : <Trash2 />}
            </IconButton>
          </span>
        </div>
      ) : (
        <SetupSteps repo={repo} />
      )}

      <div className="flex items-center gap-2">
        <input
          type="password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void save();
          }}
          autoComplete="off"
          spellCheck={false}
          placeholder={
            status?.configured
              ? "Paste a new token to replace the current one"
              : "ghp_… or github_pat_… — the reviewer account's token"
          }
          className={cn(
            "min-w-0 flex-1 rounded-md border border-line bg-inset px-2.5 py-1.5",
            "cm-mono text-xs text-secondary placeholder:font-sans placeholder:text-faint",
            "focus:border-accent-line focus:outline-none disabled:opacity-60",
          )}
          disabled={busy !== null}
        />
        <Button
          size="sm"
          variant="default"
          disabled={busy !== null || !token.trim()}
          onClick={() => void save()}
        >
          {busy === "save" ? <Spinner size={12} /> : status?.configured ? "Replace" : "Save"}
        </Button>
      </div>
      <p className="text-2xs leading-snug text-faint">
        {/* Stored beside this install's auth.json and checked against GitHub
            before it is saved. */}
        Kept on this machine, shared by every project, and never shown again.
      </p>

      {error && (
        <div className="flex items-start gap-1.5 text-2xs leading-snug text-danger">
          <AlertTriangle className="mt-0.5 size-3 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {verify && (
        <ul className="space-y-1 border-t border-line-soft pt-2">
          {verify.checks.map((c) => (
            <CheckRow key={c.id} check={c} />
          ))}
        </ul>
      )}

      {busy === "load" && (
        <div className="flex items-center gap-1.5 text-2xs text-faint">
          <Loader2 className="size-3 animate-spin" /> Reading the stored account…
        </div>
      )}
    </div>
  );
}

/** One verification result. Colour carries the verdict; the sentence carries the fix. */
function CheckRow({ check }: { check: ReviewerCheck }) {
  const Icon = check.state === "pass" ? Check : check.state === "warn" ? TriangleAlert : X;
  return (
    <li className="flex items-start gap-1.5">
      <Icon
        className={cn(
          "mt-0.5 size-3 shrink-0",
          check.state === "pass" ? "text-success" : check.state === "warn" ? "text-warn" : "text-danger",
        )}
      />
      <span className="text-2xs leading-snug text-muted">{check.detail}</span>
    </li>
  );
}

/**
 * The four things you have to do on GitHub, in order.
 *
 * Written out rather than linked because every one of them is a place people get
 * it wrong in a way the app cannot fix afterwards: the wrong token TYPE for who
 * owns the repo, `Contents` instead of `Pull requests`, and — the one that costs
 * an afternoon — forgetting that the account has to be a collaborator at all
 * before GitHub will let it be requested.
 *
 * The token step named a path GitHub no longer has (Developer settings), and
 * told everyone to make a fine-grained token, which for the ordinary case here
 * CANNOT WORK: a fine-grained token only reaches repositories owned by its own
 * resource owner, and the reviewer is a machine account that owns nothing — it
 * is a collaborator on YOUR repo. GitHub lists that as a standing gap, and the
 * failure it produces is a token that authenticates fine and then 404s on the
 * repo, which reads as "the reviewer is broken" rather than "wrong token type".
 */
function SetupSteps({ repo }: { repo?: string }) {
  const steps: Array<[string, React.ReactNode]> = [
    [
      "Make the account",
      <>
        Sign up for a second, free GitHub account — GitHub explicitly allows one machine account
        per person for automation. Give it a name you will recognise on a PR, like{" "}
        <span className="cm-mono">dispatch-reviewer</span>.
      </>,
    ],
    [
      "Invite it to the repo",
      <>
        In {repo ? <span className="cm-mono">{repo}</span> : "this repository"} → Settings →
        Access → Collaborators, invite that account with{" "}
        <span className="font-medium">Read</span> access, and accept the invite from the new
        account. Read is enough to be requested as a reviewer, and it means a leaked token still
        cannot push.
      </>,
    ],
    [
      "Make it a token",
      <>
        Signed in as the new account: Settings → Access → Credentials → Personal access tokens.
        Which kind depends on who owns the repo, and getting it wrong produces a token that
        authenticates and then cannot see the repository:
        <span className="mt-1 block">
          <span className="font-medium">Owned by someone else</span> — the usual case, since the
          reviewer is a collaborator on your repo — needs a{" "}
          <span className="font-medium">classic</span> token with the{" "}
          <span className="cm-mono">repo</span> scope (
          <span className="cm-mono">public_repo</span> if the repo is public). Fine-grained
          tokens only reach repositories owned by the account that made them, which a machine
          account never is.
        </span>
        <span className="mt-1 block">
          <span className="font-medium">Owned by the reviewer account</span> (or an org it
          belongs to) — use a <span className="font-medium">fine-grained</span> token scoped to
          this repository, with exactly one permission:{" "}
          <span className="cm-mono">Pull requests: Read and write</span>.
        </span>
      </>,
    ],
    [
      "Paste it below",
      <>
        Dispatch checks it before storing: that it authenticates, that it is not your own
        account, and that it really is a collaborator here.
      </>,
    ],
  ];
  return (
    <ol className="space-y-1.5">
      {steps.map(([title, body], i) => (
        <li key={title} className="flex gap-2">
          <span className="mt-px flex size-4 shrink-0 items-center justify-center rounded-full border border-line text-2xs text-muted">
            {i + 1}
          </span>
          <span className="min-w-0">
            <span className="text-xs font-medium text-secondary">{title}</span>
            <span className="mt-0.5 block text-2xs leading-snug text-faint">{body}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

