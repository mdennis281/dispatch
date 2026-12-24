/**
 * The project layer of what a chat runs as — `defaults.{harness,mode,effort,
 * model,showInjectedContext}` and `spawnChat.autoApprove` in `project.yaml`.
 *
 * Every field here is one `LayeredField`: the control shows the EFFECTIVE
 * value (this project's pin, else the app's answer), the line under it says
 * which, and "Inherit …" is the way back. The inherited values come from the
 * same `resolveChatPosture` / `resolveLayered` the server runs, fed the app
 * layer the settings store keeps — so what this pane says a new chat will get
 * is what `createChat` gives it.
 *
 * Manifest-backed only. These keys are read from the loaded config and never
 * mirrored into the stored project row (that is how the stable and dev
 * instances came to disagree about a project's harness), so a project without
 * a config dir has nowhere to keep them and the pane says so instead of
 * offering controls whose save would fail.
 */
import { Container, Cpu, MessagesSquare, Monitor, TerminalSquare, Unplug } from "lucide-react";
import {
  listProviders,
  modesForProject,
  permissionLevelLabel,
  projectHarnessOf,
  providerFor,
  resolveChatPosture,
  resolveLayered,
  type Effort,
  type HarnessKind,
  type LayerSource,
  type PostureSource,
} from "@dispatch/shared";
import { postureSourceShort } from "../../lib/chatPosture.js";
import { EFFORT_OPTIONS } from "../../lib/efforts.js";
import { harnessLabel } from "../../lib/harness.js";
import {
  layeredModelOptionsFor,
  providerRuntimeHint,
  useProviderCatalogs,
} from "../../lib/useProviderCatalogs.js";
import { useProjects } from "../../stores/projects.js";
import { useSettings } from "../../stores/settings.js";
import {
  backendGroup,
  backendHint,
  isBackendOffline,
  missingBackendHint,
  sortBackendsForPicker,
  UNAVAILABLE_BACKENDS_GROUP,
  useTerminals,
} from "../../stores/terminals.js";
import type { ChatDefaultsDraft } from "../../stores/settingsDraft.js";
import { modeLabel } from "../chat/ModeControl.js";
import { Select, type SelectOption } from "../ui/Select.js";
import { Switch } from "../ui/Switch.js";
import { LayeredField } from "./LayeredField.js";
import { TerminalLocationsPicker, offerTerminalLocations } from "./TerminalLocationsPicker.js";

export function ChatDefaultsSection({
  projectId,
  value,
  onChange,
  hasDir,
  disabled,
}: {
  projectId: string;
  value: ChatDefaultsDraft;
  onChange: (next: ChatDefaultsDraft) => void;
  /** False when the project has no config dir — nothing here can be saved. */
  hasDir: boolean;
  disabled?: boolean;
}) {
  const app = useSettings((s) => s.app);
  const terminalBackends = useTerminals((s) => s.backends);
  const modes = modesForProject(useProjects((s) => s.modes), projectId, value.mode);
  const { harnesses, catalogs } = useProviderCatalogs();
  const off = disabled || !hasDir;

  const patch = (p: Partial<ChatDefaultsDraft>) => {
    const next = { ...value, ...p };
    for (const key of Object.keys(next) as (keyof ChatDefaultsDraft)[]) {
      if (next[key] === undefined) delete next[key];
    }
    onChange(next);
  };

  // Resolve the DRAFT as the project layer, with no chat, so every field's
  // `source` is either "project" (pinned here) or the app/default beneath.
  const posture = resolveChatPosture({
    project: { harness: value.harness, mode: value.mode, effort: value.effort, model: value.model },
    settings: app,
  });
  // What each field would inherit if ITS pin were cleared. Effort and model read
  // the app's per-provider block, so the layer beneath them keeps the project's
  // provider pin — resolving with no project layer at all named the app-default
  // provider's levels: "Inheriting High" under a Select showing XHigh, on a
  // project pinned to codex. The provider field is the one exception: what it
  // inherits is the app layer alone.
  const beneath = resolveChatPosture({ project: { harness: value.harness }, settings: app });
  const beneathHarness = resolveChatPosture({ settings: app });
  const provider = projectHarnessOf({ harness: value.harness }, app);
  const injected = resolveLayered(
    { project: value.showInjectedContext, app: app.showInjectedContext },
    false,
  );
  const autoApprove = resolveLayered(
    { project: value.autoApprove, app: app.spawnChat?.autoApprove },
    false,
  );
  // `Layered.inherited` answers "if the CHAT's pin were cleared"; this pane IS
  // the project layer, so what its reset reveals is the app layer alone. (The
  // first cut used `inherited` here and offered "Inherit Automatic" on a
  // project that had just pinned Automatic.)
  const injectedBeneath = resolveLayered({ app: app.showInjectedContext }, false);
  const autoApproveBeneath = resolveLayered({ app: app.spawnChat?.autoApprove }, false);

  const harnessOptions: SelectOption<HarnessKind>[] = listProviders().map((p) => ({
    value: p.id,
    label: p.label,
    hint: providerRuntimeHint(harnesses, p.id),
  }));
  const efforts =
    harnesses.find((h) => h.kind === provider)?.capabilities.efforts ??
    listProviders().find((p) => p.id === provider)?.efforts ??
    [];
  const effortOptions = EFFORT_OPTIONS.filter((o) => efforts.includes(o.value));
  const effortLabelOf = (e: Effort) => EFFORT_OPTIONS.find((o) => o.value === e)?.label ?? e;
  const modeOptions: SelectOption<string>[] = modes.map((m) => ({
    value: m.id,
    label: m.name,
    hint: permissionLevelLabel(m.permissionMode),
  }));
  // A mode the list doesn't carry (a built-in posture like `auto`, or an id
  // from a hand-edited manifest) is still the answer — render it rather than a
  // blank chip that implies nothing is set.
  const modeId = posture.modeId.effective;
  if (!modeOptions.some((o) => o.value === modeId)) {
    modeOptions.unshift({ value: modeId, label: modeLabel(modes, modeId) });
  }
  // No provider resolved (none pinned here, none in Settings) has no catalogue.
  const catalog = (provider && catalogs[provider]) || [];
  // Its "Provider default" row is what the chip says when no model is pinned
  // anywhere. Picking it is the same as the inherit row, so it is only offered
  // when that is what inheriting gives: under the app's model it cleared this
  // pin and silently landed on that model instead.
  const modelOptions: SelectOption<string>[] = layeredModelOptionsFor(
    catalog,
    posture.model.effective,
    beneath.model.effective,
  );
  const modelLabelOf = (m: string | undefined) =>
    m ? (catalog.find((c) => c.value === m)?.label ?? m) : "Provider default";

  return (
    <div className="space-y-4">
      {!hasDir && (
        <div className="rounded-md border border-warn-line bg-warn-ghost px-3 py-2 text-2xs leading-snug text-secondary">
          These live in <span className="cm-mono">project.yaml</span>. Create a config dir for this
          project first; until then every chat here inherits your app settings.
        </div>
      )}

      <div className="rounded-md border border-line bg-panel-2/40 px-3 py-2.5">
        <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-secondary [&_svg]:size-3.5">
          <Cpu /> Runtime
        </div>
        <div className="space-y-3">
          <LayeredField
            label="Provider"
            description="Which agent runtime new chats in this repo start on. Existing chats keep theirs."
            pinned={value.harness !== undefined}
            source={layerOf(posture.harness.source)}
            // The registry's full label, as the picker's own rows wear it — the
            // short one read "Inheriting Claude" beside a chip saying "Claude Code".
            inheritedLabel={providerFor(beneathHarness.harness.effective).label}
            inheritedSource={layerOf(beneathHarness.harness.source)}
            onReset={() => patch({ harness: undefined, model: undefined })}
            disabled={off}
          >
            <Select
              width={220}
              align="end"
              value={posture.harness.effective ?? ""}
              // A model pin belongs to the previous provider's catalogue, so it
              // goes with the provider — the same rule the reviewer pane and the
              // chat's own provider switch apply.
              onChange={(harness) => patch({ harness, model: undefined })}
              options={harnessOptions}
              inherit={{
                label: `Inherit · ${providerFor(beneathHarness.harness.effective).label}`,
                hint: postureSourceShort(beneathHarness.harness.source),
                active: value.harness === undefined,
                onSelect: () => patch({ harness: undefined, model: undefined }),
              }}
            />
          </LayeredField>

          <LayeredField
            label="Model"
            description={`From ${harnessLabel(provider)}'s catalogue — the provider this project resolves to.`}
            pinned={value.model !== undefined}
            source={value.model !== undefined ? "project" : layerOf(beneath.model.source)}
            inheritedLabel={modelLabelOf(beneath.model.effective)}
            inheritedSource={layerOf(beneath.model.source)}
            onReset={() => patch({ model: undefined })}
            disabled={off}
          >
            <Select
              width={220}
              align="end"
              value={posture.model.effective ?? ""}
              onChange={(model) => patch({ model: model || undefined })}
              options={modelOptions}
              inherit={{
                label: `Inherit · ${modelLabelOf(beneath.model.effective)}`,
                hint: postureSourceShort(beneath.model.source, "provider"),
                active: value.model === undefined,
                onSelect: () => patch({ model: undefined }),
              }}
            />
          </LayeredField>

          <LayeredField
            label="Effort"
            description="Reasoning effort a new chat starts at. Any chat can still pick its own."
            pinned={value.effort !== undefined}
            source={layerOf(posture.effort.source)}
            inheritedLabel={effortLabelOf(beneath.effort.effective)}
            inheritedSource={layerOf(beneath.effort.source)}
            onReset={() => patch({ effort: undefined })}
            disabled={off}
          >
            <Select
              width={200}
              align="end"
              value={posture.effort.effective}
              onChange={(effort) => patch({ effort })}
              options={effortOptions.length ? effortOptions : EFFORT_OPTIONS}
              inherit={{
                label: `Inherit · ${effortLabelOf(beneath.effort.effective)}`,
                hint: postureSourceShort(beneath.effort.source),
                active: value.effort === undefined,
                onSelect: () => patch({ effort: undefined }),
              }}
            />
          </LayeredField>
        </div>
      </div>

      <div className="rounded-md border border-line bg-panel-2/40 px-3 py-2.5">
        <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-secondary [&_svg]:size-3.5">
          <MessagesSquare /> How chats start
        </div>
        <div className="space-y-3">
          <LayeredField
            label="Mode"
            description="The mode a new chat opens in. It decides what the agent may do and when it asks."
            pinned={value.mode !== undefined}
            source={layerOf(posture.modeId.source)}
            inheritedLabel={modeLabel(modes, beneath.modeId.effective)}
            inheritedSource={layerOf(beneath.modeId.source)}
            onReset={() => patch({ mode: undefined })}
            disabled={off}
          >
            <Select
              width={220}
              align="end"
              value={modeId}
              onChange={(mode) => patch({ mode })}
              options={modeOptions}
              inherit={{
                label: `Inherit · ${modeLabel(modes, beneath.modeId.effective)}`,
                hint: postureSourceShort(beneath.modeId.source),
                active: value.mode === undefined,
                onSelect: () => patch({ mode: undefined }),
              }}
            />
          </LayeredField>

          <LayeredField
            label="Show sent context"
            description="Show the memories and snapshots Dispatch attaches to turns. Display only."
            pinned={value.showInjectedContext !== undefined}
            source={injected.source}
            inheritedLabel={injectedBeneath.effective ? "Shown" : "Hidden"}
            inheritedSource={injectedBeneath.source}
            onReset={() => patch({ showInjectedContext: undefined })}
            disabled={off}
          >
            <Switch
              checked={injected.effective}
              onChange={(v) => patch({ showInjectedContext: v })}
              label={injected.effective ? "Shown" : "Hidden"}
              disabled={off}
            />
          </LayeredField>

          {/* Only when a plugin has registered a terminal backend: with none,
              "local" is the only answer and a picker with one option is noise. */}
          {(terminalBackends.length > 0 ||
            (value.terminalBackend !== undefined && value.terminalBackend !== "local")) && (
            <LayeredField
              label="Terminals run on"
              description="Where this repo's chats run their managed terminals. A chat can pick its own in its Terminals panel."
              pinned={value.terminalBackend !== undefined}
              source={value.terminalBackend !== undefined ? "project" : "default"}
              inheritedLabel="This machine"
              inheritedSource="default"
              onReset={() => patch({ terminalBackend: undefined })}
              disabled={off}
            >
              <Select
                width={220}
                align="end"
                leftIcon={<TerminalSquare />}
                value={value.terminalBackend ?? "local"}
                onChange={(terminalBackend) => patch({ terminalBackend })}
                options={[
                  { value: "local", label: "This machine", icon: <Monitor /> },
                  ...sortBackendsForPicker(terminalBackends).map((b) => ({
                    value: b.id,
                    label: b.label,
                    icon: isBackendOffline(b) ? <Unplug /> : <Container />,
                    hint: backendHint(b),
                    group: backendGroup(b),
                  })),
                  ...(value.terminalBackend &&
                  value.terminalBackend !== "local" &&
                  !terminalBackends.some((b) => b.id === value.terminalBackend)
                    ? [
                        {
                          value: value.terminalBackend,
                          label: value.terminalBackend,
                          hint: missingBackendHint(value.terminalBackend),
                          group: UNAVAILABLE_BACKENDS_GROUP,
                        },
                      ]
                    : []),
                ]}
                inherit={{
                  label: "Inherit · This machine",
                  hint: "the default",
                  active: value.terminalBackend === undefined,
                  onSelect: () => patch({ terminalBackend: undefined }),
                }}
              />
            </LayeredField>
          )}

          {offerTerminalLocations(terminalBackends, value.terminalLocations, app.terminalLocations) && (
            <div>
              <div className="text-xs font-medium text-secondary">Agent may run terminals on</div>
              <p className="mb-2 mt-0.5 text-2xs leading-snug text-faint">
                Where the agent may put each terminal it opens, chosen per terminal. Replaces the app&apos;s
                list for this repo; Off pins no choice here even if the app allows one.
              </p>
              <TerminalLocationsPicker
                value={value.terminalLocations}
                inherited={app.terminalLocations ?? []}
                parentLabel="app settings"
                onChange={(terminalLocations) => patch({ terminalLocations })}
                disabled={off}
              />
            </div>
          )}

          <LayeredField
            label="Auto-approve spawned chats"
            description="Let chats an agent starts run without asking you first."
            pinned={value.autoApprove !== undefined}
            source={autoApprove.source}
            inheritedLabel={autoApproveBeneath.effective ? "Automatic" : "Ask me"}
            inheritedSource={autoApproveBeneath.source}
            onReset={() => patch({ autoApprove: undefined })}
            disabled={off}
          >
            <Switch
              checked={autoApprove.effective}
              onChange={(v) => patch({ autoApprove: v })}
              label={autoApprove.effective ? "Automatic" : "Ask me"}
              disabled={off}
            />
          </LayeredField>
        </div>
      </div>
    </div>
  );
}

/**
 * A posture source as a three-layer one. This pane resolves with no chat and
 * no parent, so neither can occur; the narrowing is for the type, not a case.
 */
function layerOf(source: PostureSource): LayerSource {
  return source === "chat" || source === "parent" ? "project" : source;
}
