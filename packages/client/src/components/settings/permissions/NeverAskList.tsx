/**
 * The tools that run without a permission card, in every chat.
 *
 * Saves on every change rather than through the Settings draft, and that is the
 * point of the pane: the permission card's "Always allow" appends to this same
 * list from any chat at any moment, so a draft loaded before that click and
 * saved after it would silently put the prompt back. Each change is applied to
 * the list as the server has it now (`changeAppTools`).
 */
import { useEffect, useState } from "react";
import { RotateCcw } from "lucide-react";
import { appAutoAllowTools, autoAllowEntryMatches, SHELL_TOOLS } from "@dispatch/shared";
import { usePermissionsData } from "../../../stores/permissions.js";
import { InlineError } from "../../sidebar/Modal.js";
import { Button } from "../../ui/Button.js";
import { settingAnchor } from "../schema/SettingRow.js";
import { NotLoaded } from "./NotLoaded.js";
import { applyToolChange, ToolList } from "./ToolList.js";

export function NeverAskList() {
  const { appTools, changeAppTools: change, error: loadError, focus, taken } = usePermissionsData();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const here = focus?.kind === "never-ask" && appTools !== null;
  useEffect(() => {
    if (!here) return;
    document.getElementById(settingAnchor("permissions.autoAllowTools"))?.scrollIntoView({ behavior: "smooth" });
    taken();
  }, [here, taken]);
  if (appTools === null) return <NotLoaded error={loadError} />;

  const run = async (next: Parameters<typeof change>[0]) => {
    setBusy(true);
    setError(null);
    try {
      await change(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const tools = appAutoAllowTools(appTools);
  // As the broker matches them: "Every tool under Terminals" lets a command run
  // just as `Bash` does, and the picker offers it.
  const shells = SHELL_TOOLS.filter((t) => tools.some((e) => autoAllowEntryMatches(e, t)));

  return (
    <div className="space-y-2">
      {/* The one kind of entry that turns "fewer prompts" into "an agent can run anything". */}
      {shells.length > 0 && (
        <p className="text-xs leading-relaxed text-warn">
          {shells.length === 1 ? "A tool here can" : "Some tools here can"} run any command, so agents won&apos;t ask before running one in
          any chat. Only a mode with {shells.length === 1 ? "it" : "them"} turned off stops that.
        </p>
      )}
      <InlineError message={error} />
      <ToolList
        tools={tools}
        busy={busy}
        empty="Nothing here, so every tool that would ask does ask."
        addLabel="Add a tool"
        removeTip={(label) => `Ask about “${label}” again`}
        onChange={(c) => void run((current) => applyToolChange(current, c))}
      />
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-2xs text-faint">
          {appTools === undefined ? "This is Dispatch's standard list: tools that only look." : `${tools.length} tools. You have changed this list.`}
        </span>
        {appTools !== undefined && !resetting && (
          <Button type="button" variant="ghost" leftIcon={<RotateCcw />} className="ml-auto" disabled={busy} onClick={() => setResetting(true)}>
            Go back to the standard list
          </Button>
        )}
        {resetting && (
          <span className="ml-auto flex flex-wrap items-center gap-1.5 text-xs text-warn">
            This removes everything you added.
            <Button type="button" variant="ghost" onClick={() => setResetting(false)}>
              Keep my list
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={busy}
              onClick={() => {
                setResetting(false);
                void run(null);
              }}
            >
              Replace it
            </Button>
          </span>
        )}
      </div>
    </div>
  );
}
