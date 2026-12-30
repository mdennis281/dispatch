import type { McpEnablementScope, ModelOption } from "@dispatch/shared";
import { useHarnesses } from "../../stores/harnesses.js";
import { SegmentedControl } from "../ui/SegmentedControl.js";
import { Select } from "../ui/Select.js";

/**
 * One picker for every switch in the server list: which LAYER a click writes.
 * Per-row scope pickers would mean reading the scope off each row to know what
 * you were about to change.
 */
export function McpScopePicker({
  scope,
  onScope,
  harness,
  onHarness,
  model,
  onModel,
  models,
}: {
  scope: McpEnablementScope;
  onScope: (scope: McpEnablementScope) => void;
  harness: string;
  onHarness: (harness: string) => void;
  model: string;
  onModel: (model: string) => void;
  /** The chosen provider's. */
  models: ModelOption[];
}) {
  const harnesses = useHarnesses((s) => s.harnesses);
  return (
    <div className="space-y-1 px-1 pb-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-2xs font-semibold uppercase tracking-[0.09em] text-faint">
          Toggles apply to
        </span>
      </div>
      <SegmentedControl
        segments={[
          { value: "project", label: "Repo" },
          { value: "app", label: "App" },
          { value: "harness", label: "Provider" },
          { value: "model", label: "Model" },
        ]}
        value={scope}
        onChange={onScope}
        className="w-full [&>button]:flex-1"
      />
      {(scope === "harness" || scope === "model") && (
        <div className="space-y-1 pt-1">
          <Select
            value={harness}
            onChange={onHarness}
            label="Provider"
            className="w-full"
            options={harnesses.map((h) => ({ value: h.kind, label: h.kind }))}
          />
          {scope === "model" && (
            <Select
              value={model}
              onChange={onModel}
              label="Model"
              className="w-full"
              options={
                models.length
                  ? models.map((m) => ({ value: m.value, label: m.label }))
                  : [{ value: "", label: "no models found" }]
              }
            />
          )}
        </div>
      )}
      <p className="text-2xs leading-snug text-faint">
        {scope === "project"
          ? "Committed to .dispatch/project.yaml — everyone on this repo."
          : scope === "app"
            ? "Saved to this install only, across every project. Never committed."
            : scope === "harness"
              ? `Every ${harness} chat, whatever the model. Never committed — a provider's surface is a fact about the runtime, not the repo.`
              : `Only ${harness} running ${models.find((m) => m.value === model)?.label ?? model ?? "this model"}. Beats the repo and provider pins — it is the narrowest claim.`}
      </p>
    </div>
  );
}
