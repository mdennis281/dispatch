/**
 * What a NEW chat starts as, and what every transcript shows.
 *
 * Anything that answers "what happens when I open a chat" is here; anything
 * about the window filling up is in Sessions, and anything about what happens
 * to the work afterwards (review, cleanup) is in Review & shipping.
 */
import { useMemo } from "react";
import { TriangleAlert } from "lucide-react";
import {
  permissionLevelLabel,
  DEFAULT_EFFORT,
  DEFAULT_MODE_ID,
  GLOBAL_MODE,
  SHELL_TRANSCRIPT_CATEGORIES,
  accountLabel,
  modesForProject,
} from "@dispatch/shared";
import type {
  Effort,
  HarnessDefaults,
  HarnessKind,
  ProviderDescriptor,
  ShellTranscriptFilter,
} from "@dispatch/shared";
import type { SelectOption } from "../../ui/Select.js";
import { Button } from "../../ui/Button.js";
import { ShellFilterPanel } from "../../chat/ShellFilterPanel.js";
import { TerminalLocationsPicker, offerTerminalLocations } from "../../config/TerminalLocationsPicker.js";
import { isKnownModeId, modeLabel } from "../../chat/ModeControl.js";
import { EFFORT_OPTIONS } from "../../../lib/efforts.js";
import { useProjects, useRealProjects } from "../../../stores/projects.js";
import { useSubscriptions } from "../../../stores/subscriptions.js";
import { useView } from "../../../stores/view.js";
import { modelOptionsFor, providerRuntimeHint } from "../../../lib/useProviderCatalogs.js";
import type { AppSettings } from "../../../lib/api.js";
import { useDraft, useDraftField, useSettingsData } from "../schema/context.js";
import { boolean, custom, group, select, type SectionSettings } from "../schema/types.js";

/** One provider's chat defaults, merged against the latest draft. */
export const patchProviderDefaults =
  (kind: HarnessKind, p: (current: HarnessDefaults) => HarnessDefaults) =>
  (latest: AppSettings): Partial<AppSettings> => {
    const harness = latest.harness ?? {};
    const current = harness.defaults?.[kind] ?? {};
    return {
      harness: { ...harness, defaults: { ...harness.defaults, [kind]: { ...current, ...p(current) } } },
    };
  };

/** The effort levels a provider offers — the runtime's answer once it's in, the seed list before. */
export function useEffortOptions(provider: ProviderDescriptor) {
  const { harnesses } = useSettingsData();
  const efforts = harnesses.find((h) => h.kind === provider.id)?.capabilities.efforts ?? provider.efforts;
  return EFFORT_OPTIONS.filter((o) => efforts.includes(o.value));
}

function providerGroup(provider: ProviderDescriptor) {
  const { id: kind, label } = provider;
  return group(label, [
    select<string>({
      id: `chat.${kind}.model`,
      label: "Model",
      description: `What a new ${label} chat runs on.`,
      keywords: "default model",
      width: 260,
      useControl: () => {
        const d = useDraft();
        const { catalogs } = useSettingsData();
        if (!d) return null;
        return {
          value: d.draft.harness?.defaults?.[kind]?.model ?? "",
          set: (model) => d.update(patchProviderDefaults(kind, () => ({ model: model || undefined }))),
          options: modelOptionsFor(catalogs[kind] ?? []),
        };
      },
    }),
    select<Effort | "">({
      id: `chat.${kind}.effort`,
      label: "Effort",
      description: `How hard a new ${label} chat thinks before answering.`,
      keywords: "default effort reasoning thinking",
      useControl: () => {
        const d = useDraft();
        const effortOptions = useEffortOptions(provider);
        if (!d) return null;
        return {
          value: d.draft.harness?.defaults?.[kind]?.effort ?? "",
          set: (effort) => d.update(patchProviderDefaults(kind, () => ({ effort: effort || undefined }))),
          // Unset is a real choice, like Model's "Provider default": with only
          // the levels on offer, the first pick here was a one-way door off the
          // built-in default.
          options: [
            {
              value: "",
              label: `Default (${EFFORT_OPTIONS.find((o) => o.value === DEFAULT_EFFORT)?.label ?? DEFAULT_EFFORT})`,
              hint: "unpinned",
            },
            ...effortOptions,
          ],
        };
      },
    }),
    select<string>({
      id: `chat.${kind}.account`,
      label: "Account",
      description: `Which ${label} login a new chat starts on.`,
      keywords: "subscription login default account",
      // Only once the provider HAS a choice of account — the implicit one alone
      // is not a decision anyone needs to see.
      visible: (env) => env.accounts.filter((a) => a.provider === kind).length > 1,
      useControl: () => {
        const d = useDraft();
        const accounts = useSubscriptions((s) => s.list);
        if (!d) return null;
        const mine = accounts.filter((a) => a.provider === kind);
        return {
          value: d.draft.harness?.defaults?.[kind]?.subscriptionId ?? mine.find((a) => a.isDefault)?.id ?? "",
          set: (subscriptionId) =>
            d.update(patchProviderDefaults(kind, () => ({ subscriptionId: subscriptionId || undefined }))),
          options: mine.map((a) => ({
            value: a.id,
            label: accountLabel(a),
            hint: a.loggedIn ? undefined : "not logged in",
          })),
        };
      },
    }),
  ]);
}

export function chatSettings(providers: ProviderDescriptor[]): SectionSettings {
  return {
    section: "chat",
    groups: [
      group("Defaults", [
        select<HarnessKind>({
          id: "chat.defaultProvider",
          label: "Default provider",
          description: "New projects and chats inherit this.",
          keywords: "harness runtime claude codex",
          width: 280,
          useControl: () => {
            const d = useDraft();
            const { harnesses } = useSettingsData();
            if (!d) return null;
            const options: SelectOption<HarnessKind>[] = [
              // A real choice, not an error: with no default, a new chat has to
              // name its provider, and creation says so (#426).
              { value: "", label: "None", hint: "chats must pick one" },
              ...providers.map((p) => ({ value: p.id, label: p.label, hint: providerRuntimeHint(harnesses, p.id) })),
            ];
            // A default naming a provider nothing registers any more (its
            // plugin is off) is still the stored answer — show it, flagged,
            // rather than a blank chip.
            const saved = d.draft.harness?.defaultHarness;
            if (saved && !options.some((o) => o.value === saved)) {
              options.push({ value: saved, label: saved, icon: <TriangleAlert />, hint: "not available" });
            }
            return {
              value: saved ?? "",
              set: (v) => d.update((l) => ({ harness: { ...l.harness, defaultHarness: v || undefined } })),
              options,
            };
          },
        }),
        select<string>({
          id: "chat.defaultMode",
          label: "Default mode",
          description: "The permission mode new chats start in.",
          keywords: "permission mode auto plan",
          useControl: () => {
            const field = useDraftField(
              (s) => s.defaultModeId ?? "",
              (v) => ({ defaultModeId: v || undefined }),
            );
            // A default for every project can't be one project's own mode.
            const modes = modesForProject(useProjects((s) => s.modes), null, field?.value);
            if (!field) return null;
            // The floor of the mode chain is `auto` (see DEFAULT_MODE_ID) — what
            // every new-chat button used to pin by hand — so "unset" here means
            // Auto, not the SDK's own "ask about everything".
            return {
              ...field,
              options: [
                { value: "", label: `Built-in (${modeLabel(modes, DEFAULT_MODE_ID)})`, hint: "unpinned" },
                ...modes.map((m) => ({ value: m.id, label: m.name, hint: permissionLevelLabel(m.permissionMode) })),
              ],
            };
          },
        }),
        // The global chat has no project config to carry a `defaults.mode` (its
        // /config routes are refused on purpose), so its "project default"
        // lives here. Unset is the built-in spawn-and-observe mode, which
        // `/api/modes` never lists — hence its own first option.
        select<string>({
          id: "chat.globalMode",
          label: "Global chat mode",
          description: "What the global chat starts in.",
          keywords: "global chat mode spawn observe",
          useControl: () => {
            const field = useDraftField(
              (s) => s.globalChatModeId ?? "",
              (v) => ({ globalChatModeId: v || undefined }),
            );
            const modes = modesForProject(useProjects((s) => s.modes), null, field?.value);
            if (!field) return null;
            const options: SelectOption<string>[] = [
              { value: "", label: GLOBAL_MODE.name, hint: "spawn & observe only" },
              ...modes.map((m) => ({ value: m.id, label: m.name, hint: permissionLevelLabel(m.permissionMode) })),
            ];
            // A saved id whose mode was since deleted: the broker falls back to
            // Global for it (fail closed), so say so instead of a blank chip.
            const saved = field.value;
            if (saved && !options.some((o) => o.value === saved)) {
              const known = isKnownModeId(modes, saved);
              options.push({
                value: saved,
                label: known ? modeLabel(modes, saved) : saved,
                ...(known ? {} : { icon: <TriangleAlert />, hint: "missing — runs as Global" }),
              });
            }
            return { ...field, options };
          },
        }),
      ]),
      // One group per provider — the model and the effort are one decision, and
      // they're a different decision for each.
      ...providers.map(providerGroup),
      group("Transcript", [
        // The bottom of the chat → project → app → off chain.
        boolean({
          id: "chat.showInjectedContext",
          label: "Show sent context",
          description: "Show the memories and snapshots Dispatch attaches to your turns. Display only.",
          keywords: "injected context memory snapshot transcript",
          onLabel: "Shown",
          offLabel: "Hidden",
          useControl: () =>
            useDraftField(
              (s) => !!s.showInjectedContext,
              (v) => ({ showInjectedContext: v }),
            ),
        }),
        custom({
          id: "chat.transcriptVisibility",
          label: "Transcript visibility",
          description: "Which tool calls and reasoning show in transcripts. Projects and chats can override.",
          keywords: "shell filter tool calls reasoning thinking hide show transcript categories",
          Component: TranscriptVisibility,
        }),
      ]),
      group("Terminals", [
        custom({
          id: "chat.terminalLocations",
          label: "Agent may run terminals on",
          description: "Where the agent may run each terminal. Projects can override.",
          keywords: "terminal backend remote location shell",
          visible: (env) => offerTerminalLocations(env.terminalBackends, env.draft?.terminalLocations),
          Component: TerminalLocations,
        }),
      ]),
      group("Spawned chats", [
        // The ONLY way past the spawn_chat consent prompt — the tool itself takes
        // no bypass argument, so an agent can't turn this on for you.
        boolean({
          id: "chat.spawnAutoApprove",
          label: "Auto-approve spawned chats",
          description: "Let chats an agent starts run without asking you first.",
          keywords: "spawn child chat consent approve subagent",
          onLabel: "Automatic",
          offLabel: "Ask me",
          useControl: () =>
            useDraftField(
              (s) => !!s.spawnChat?.autoApprove,
              (v) => ({ spawnChat: { autoApprove: v } }),
            ),
        }),
      ]),
    ],
  };
}

function TerminalLocations() {
  const field = useDraftField(
    (s) => s.terminalLocations,
    (terminalLocations) => ({ terminalLocations }),
  );
  if (!field) return null;
  return <TerminalLocationsPicker value={field.value} inherited={[]} onChange={field.set} />;
}

function TranscriptVisibility() {
  const field = useDraftField(
    (s) => s.shellFilter ?? [...SHELL_TRANSCRIPT_CATEGORIES],
    (shellFilter: ShellTranscriptFilter | undefined) => ({
      shellFilter: shellFilter ?? [...SHELL_TRANSCRIPT_CATEGORIES],
    }),
  );
  // Every project that pins its own transcript filter — i.e. every project for
  // which this panel is NOT the answer.
  //
  // The filter is a `useMemo`, NOT part of the selector: a selector that builds
  // an array returns a new identity on every store read, which zustand reads as
  // "changed" and re-renders into — "Maximum update depth exceeded".
  const projects = useRealProjects();
  const overriding = useMemo(() => projects.filter((p) => p.shellFilter !== undefined), [projects]);
  if (!field) return null;
  const openProjectFilter = (projectId: string) => {
    // The project-settings view reads the ACTIVE project, so getting there is a
    // project switch, not just a route change.
    useProjects.getState().setActiveProject(projectId);
    useView.getState().setProjectSection("chat");
    useView.getState().setView("project-settings");
  };
  return (
    <>
      <ShellFilterPanel
        value={field.value}
        inherited={[...SHELL_TRANSCRIPT_CATEGORIES]}
        onChange={field.set}
      />
      {/* This panel is the BOTTOM of the chain, and a project pin is invisible
          from here — so a category switched back on could save correctly and
          change nothing in the chats the user was looking at, with no surface
          anywhere admitting why. Naming the projects that outrank this is the
          whole fix; the link is just the shortcut. */}
      {overriding.length > 0 && (
        <div className="mt-2 rounded-md border border-warn-line bg-warn-ghost px-2.5 py-2">
          <p className="text-2xs leading-snug text-secondary">
            {overriding.length === 1
              ? "One project pins its own filter and ignores these defaults:"
              : `${overriding.length} projects pin their own filter and ignore these defaults:`}
          </p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {overriding.map((p) => (
              <Button key={p.id} variant="ghost" size="sm" onClick={() => openProjectFilter(p.id)}>
                {p.name}
                <span className="ml-1 text-faint">
                  {p.shellFilter!.length}/{SHELL_TRANSCRIPT_CATEGORIES.length}
                </span>
              </Button>
            ))}
          </div>
        </div>
      )}
    </>
  );
}
