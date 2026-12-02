/**
 * Project settings → Agent context.
 *
 * The project half of what App settings → Agent context sets, plus the one
 * question only a repo can answer: whether its house rules sit ALONGSIDE the
 * machine-wide ones or stand IN FOR them.
 *
 * CONTROLLED for the `agentContext:` block: it renders the page's store-held
 * draft and reports edits upward, so the page's one Save writes it and leaving
 * the page keeps the edits. It used to hold its own draft behind its own
 * "Save to project.yaml" button, which lost everything you typed the moment
 * you glanced at a chat, and lit no dot on the rail while it waited. The
 * house-rules FILE keeps its own save: it is a file, not a manifest field, with
 * its own writes and its own cap errors.
 *
 * Every override is a `LayeredField`: the box shows the number this project
 * actually gets, the line under it says where that comes from, and "Inherit …"
 * is the way back.
 */
import { useEffect, useState } from "react";
import {
  DEFAULT_HOUSE_RULES_MODE,
  DEFAULT_MEMORY_FULL_LIMIT,
  resolveAgentContext,
  type HouseRules,
  type HouseRulesMode,
  type Layered,
  type ProjectAgentContext,
} from "@dispatch/shared";
import { api, ApiError } from "../../lib/api.js";
import { useSettings } from "../../stores/settings.js";
import { HouseRulesEditor } from "../settings/HouseRulesEditor.js";
import { Select } from "../ui/Select.js";
import { LayeredField } from "./LayeredField.js";
import { LayeredNumberInput } from "./LayeredNumberInput.js";

const MODES: { value: HouseRulesMode; label: string; hint: string }[] = [
  { value: "append", label: "Alongside", hint: "global rules first, then this repo's" },
  { value: "replace", label: "Instead of", hint: "the global file is not sent" },
];
const modeLabel = (m: HouseRulesMode) => MODES.find((o) => o.value === m)?.label ?? m;

export function AgentContextPane({
  projectId,
  hasConfigDir,
  value,
  onChange,
  disabled,
}: {
  projectId: string;
  hasConfigDir: boolean;
  /**
   * The draft if there is one, else the `agentContext:` block as it stands in
   * `project.yaml` (null when it authors none).
   *
   * Load-bearing, not a convenience. The save is a WHOLE-BLOCK replace, so every
   * edit here is `{ ...value, ...patch }`: open this pane on a project with
   * `houseRulesLimit: 3000`, flip the mode, press Save, and the 3000 must still
   * be in the file. A draft that started empty would write an empty block over
   * it with nothing said.
   */
  value: ProjectAgentContext | null;
  onChange: (next: ProjectAgentContext) => void;
  disabled?: boolean;
}) {
  const [rules, setRules] = useState<HouseRules | null>(null);
  const [error, setError] = useState<string | null>(null);
  const app = useSettings((s) => s.app.agentContext);
  const off = disabled || !hasConfigDir;

  useEffect(() => {
    let live = true;
    setRules(null);
    // House rules are FILES, fetched separately from the manifest block. This
    // read feeds the editor and `replacing` ONLY — deliberately not the draft,
    // because `r.mode` is the RESOLVED mode: it says "append" whether the
    // project authored that or authored nothing, so writing it back would pin
    // a default the first time anybody pressed Save.
    api.houseRules
      .get(projectId)
      .then((r) => live && setRules(r))
      .catch((err) => live && setError(err instanceof ApiError ? err.message : "Failed to load."));
    return () => {
      live = false;
    };
  }, [projectId]);

  const block = value ?? {};
  const patch = (p: Partial<ProjectAgentContext>) => onChange({ ...block, ...p });
  const patchMemory = (p: Partial<NonNullable<ProjectAgentContext["memory"]>>) =>
    onChange({ ...block, memory: { ...block.memory, ...p } });

  // Resolved with this project's draft as the project layer, and again with no
  // project layer at all — the second is what each reset leads to.
  const resolved = resolveAgentContext(app, block);
  const beneath = resolveAgentContext(app, null);

  // "Of those, in full" is clamped to the surface limit on resolve, and that
  // limit may be THIS project's pin, which `beneath` (no project layer) can't
  // see. Pinning surface 1 left the box saying "Inheriting 2" while chats got
  // 1. So its reset target is resolved with everything but its own pin, and a
  // number the clamp overrides says so.
  const fullBeneath = resolveAgentContext(app, {
    ...block,
    memory: { ...block.memory, fullLimit: undefined },
  }).memory.fullLimit;
  const surface = resolved.memory.surfaceLimit.effective;
  const fullAsked =
    block.memory?.fullLimit ?? app?.memory?.fullLimit ?? DEFAULT_MEMORY_FULL_LIMIT;
  const fullNote =
    fullAsked > surface
      ? ` Capped at ${surface} by Memories per turn: no more can arrive whole than surface.`
      : "";

  const mode = resolved.houseRulesMode.effective;
  const replacing = mode === "replace" && Boolean(rules?.project?.text);

  /** One numeric override, as a LayeredField row. */
  const numberRow = (
    label: string,
    description: string,
    pin: number | undefined,
    resolvedBeneath: Layered<number>,
    set: (n: number | undefined) => void,
  ) => (
    <LayeredField
      label={label}
      description={description}
      pinned={pin !== undefined}
      source={pin !== undefined ? "project" : resolvedBeneath.source}
      inheritedLabel={String(resolvedBeneath.effective)}
      inheritedSource={resolvedBeneath.source}
      onReset={() => set(undefined)}
      disabled={off}
    >
      <LayeredNumberInput
        pin={pin}
        inherited={resolvedBeneath.effective}
        onChange={set}
        ariaLabel={label}
        disabled={off}
      />
    </LayeredField>
  );

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-base font-semibold text-primary">Agent context</h3>
        <p className="mt-1 text-xs leading-snug text-faint">
          What every chat in this repo is handed before it reads the task. Each setting below
          inherits your app settings until this project pins it.
        </p>
      </div>

      {!hasConfigDir && (
        <p className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs leading-snug text-secondary">
          This project has no config dir, so the settings below have nowhere to be written. Create
          one and they&apos;ll land in its <code className="cm-mono !text-2xs">project.yaml</code>.
          The house-rules file itself saves either way.
        </p>
      )}

      {error && <p className="text-xs text-danger">{error}</p>}

      {rules?.project ? (
        <HouseRulesEditor
          projectId={projectId}
          file={rules.project}
          hint={
            replacing
              ? "Every chat in this project — and INSTEAD of the machine-wide rules, which are not sent here."
              : "Every chat in this project, after the machine-wide rules."
          }
          onSaved={(f) => setRules((r) => (r ? { ...r, project: f } : r))}
        />
      ) : (
        <p className="text-xs text-faint">Loading…</p>
      )}

      <div className="space-y-3 border-t border-line-soft pt-3">
        <LayeredField
          label="Against the global rules"
          description="Whether this repo's house rules are sent alongside the machine-wide file, or instead of it."
          pinned={block.houseRulesMode !== undefined}
          source={resolved.houseRulesMode.source}
          inheritedLabel={modeLabel(DEFAULT_HOUSE_RULES_MODE)}
          inheritedSource="default"
          // There is no app layer for this — only a repo has rules to put
          // instead of the global ones — so the reset IS picking the default.
          onReset={() => patch({ houseRulesMode: undefined })}
          disabled={off}
        >
          <Select<HouseRulesMode>
            width={240}
            align="end"
            value={mode}
            // Picking the default is the same as not pinning it, and writing
            // `append` into project.yaml would only say what absence says.
            onChange={(m) =>
              patch({ houseRulesMode: m === DEFAULT_HOUSE_RULES_MODE ? undefined : m })
            }
            options={MODES}
          />
        </LayeredField>
        {mode === "replace" && !rules?.project?.text && (
          // Otherwise "replace" with an empty file reads as "this project has no
          // house rules", which is not what suppressing the global file means.
          <p className="text-2xs leading-snug text-warn">
            Nothing to replace them with yet — while this project&apos;s file is empty the global
            rules are still sent.
          </p>
        )}

        {numberRow(
          "House-rules cap",
          "Characters this project's file may hold. Raising it here raises it for this file only — the global file is still held to the app's cap, because every other project reads it.",
          block.houseRulesLimit,
          beneath.houseRulesLimit,
          (houseRulesLimit) => patch({ houseRulesLimit }),
        )}
        {numberRow(
          "Memories per turn",
          "How many recorded memories may surface on one turn.",
          block.memory?.surfaceLimit,
          beneath.memory.surfaceLimit,
          (surfaceLimit) => patchMemory({ surfaceLimit }),
        )}
        {numberRow(
          "Of those, in full",
          `How many of them arrive with their whole body rather than a one-line description.${fullNote}`,
          block.memory?.fullLimit,
          fullBeneath,
          (fullLimit) => patchMemory({ fullLimit }),
        )}
        {numberRow(
          "Memory char budget",
          "Characters the whole memory block may spend on one turn. The real limit — bodies are clipped to fit it.",
          block.memory?.charBudget,
          beneath.memory.charBudget,
          (charBudget) => patchMemory({ charBudget }),
        )}
      </div>
    </div>
  );
}
