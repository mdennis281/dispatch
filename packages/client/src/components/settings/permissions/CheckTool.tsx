/** Pick a mode and a tool, and see what would happen and which rule says so. */
import { useEffect, useMemo, useState } from "react";
import { Ban, Bot, CircleCheck, MessageSquareWarning } from "lucide-react";
import {
  DEFAULT_MODE_ID, describeToolEntry, explainToolCall, listProviders, modeInEffect, partialRuleTool, PERMISSION_LEVELS,
} from "@dispatch/shared";
import { cn } from "../../../lib/cn.js";
import { openPermissions, usePermissionsData } from "../../../stores/permissions.js";
import { Button } from "../../ui/Button.js";
import { Select } from "../../ui/Select.js";
import { describeAnswer, listedModes, modeKey, modeTitle } from "./modesModel.js";
import { NotLoaded } from "./NotLoaded.js";
import { ToolPicker } from "./ToolPicker.js";

const TONE = {
  danger: { box: "border-danger/30 bg-danger-ghost", text: "text-danger", icon: <Ban /> },
  success: { box: "border-line bg-success-ghost", text: "text-success", icon: <CircleCheck /> },
  warn: { box: "border-warn/30 bg-warn-ghost", text: "text-warn", icon: <MessageSquareWarning /> },
  muted: { box: "border-line bg-panel-2/60", text: "text-primary", icon: <Bot /> },
};

export function CheckTool() {
  const { modes, appTools, defaultModeId, error, focus, taken } = usePermissionsData();
  // The id and whose chat, not the entry: the list is read again on each visit.
  const [asked, setAsked] = useState<{ modeId: string; projectId?: string } | null>(null);
  const [tool, setTool] = useState("Bash");
  const [picking, setPicking] = useState(false);

  // "Why am I being asked?" on a card: this chat's mode, and the tool in question.
  useEffect(() => {
    if (focus?.kind === "page") taken();
    if (focus?.kind !== "check") return;
    setAsked({ modeId: focus.modeId, projectId: focus.projectId });
    if (focus.tool) setTool(focus.tool);
    setPicking(false);
    taken();
  }, [focus, taken]);

  const id = asked?.modeId ?? (defaultModeId || DEFAULT_MODE_ID);
  const entry = modes ? modeInEffect(modes, id, asked?.projectId) : undefined;
  const options = useMemo(() => {
    const live = listedModes(modes ?? []).filter((e) => !e.shadowed);
    // A chat can be on a spelling the list leaves out (`yolo`), or arrive from a card.
    const shown = entry && !live.includes(entry) ? [entry, ...live] : live;
    return shown.map((e) => ({
      value: modeKey(e),
      label: modeTitle(e),
      hint: e.home === "project" ? `only in ${e.projectName}` : PERMISSION_LEVELS[e.mode.permissionMode].label,
    }));
  }, [modes, entry]);

  if (!modes || appTools === null) return <NotLoaded error={error} />;

  const answer = entry && explainToolCall(tool, entry.mode, appTools);
  const via = answer?.outcome === "listed" && answer.by !== "only-list" && answer.entry !== tool ? describeToolEntry(answer.entry).label : undefined;
  const result = entry && answer && describeAnswer(answer, modeTitle(entry), via);
  // Claude checks these against the call itself, so the answer above is for the rest.
  const partial = answer?.outcome === "blocked" ? [] : (entry?.mode.disallowedTools ?? []).filter((e) => partialRuleTool(e) === tool);
  const naming = describeToolEntry(tool);
  const elsewhere = entry && answer && answer.outcome !== "blocked" && answer.outcome !== "own-card" && answer.outcome !== "decision"
    ? listProviders().flatMap((p) => {
        const does = PERMISSION_LEVELS[entry.mode.permissionMode].elsewhere[p.id];
        return does ? [{ label: p.label, does }] : [];
      })
    : [];

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs text-muted">
        A chat in
        <Select
          label="mode"
          value={entry ? modeKey(entry) : id}
          onChange={(key) => {
            const picked = modes.find((e) => modeKey(e) === key);
            if (picked) setAsked({ modeId: picked.mode.id, projectId: picked.mode.projectId });
          }}
          options={options}
          width={260}
          touch
        />
        uses
        <Button type="button" size="md" aria-expanded={picking} onClick={() => setPicking((v) => !v)} className="max-w-full !text-sm">
          <span className="truncate">{naming.label}</span>
        </Button>
      </div>
      {picking && (
        <ToolPicker
          single
          onPick={([first]) => {
            if (first) setTool(first);
            setPicking(false);
          }}
          onClose={() => setPicking(false)}
        />
      )}
      {result && entry ? (
        <div role="status" className={cn("space-y-1 rounded-md border px-3 py-2", TONE[result.tone].box)}>
          <div className={cn("flex items-center gap-1.5 text-sm font-medium [&_svg]:size-3.5 [&_svg]:shrink-0", TONE[result.tone].text)}>
            {TONE[result.tone].icon}
            {result.headline}
          </div>
          <p className="text-xs leading-relaxed text-secondary">{result.why}</p>
          {partial.length > 0 && (
            <p className="text-xs leading-relaxed text-warn">
              Except on Claude, where a rule in {modeTitle(entry)} turns off some uses of it: <span className="break-all cm-mono !text-2xs">{partial.join(", ")}</span>
            </p>
          )}
          {elsewhere.map((p) => (
            <p key={p.label} className="text-xs leading-relaxed text-muted">
              On {p.label}: {p.does}
            </p>
          ))}
          {result.fix && (
            <Button
              type="button"
              variant="link"
              className="-ml-1"
              onClick={() =>
                result.fix === "mode"
                  ? openPermissions({ kind: "mode", modeId: entry.mode.id, projectId: entry.mode.projectId })
                  : openPermissions({ kind: "never-ask" })
              }
            >
              {result.fix === "mode" ? `Open ${modeTitle(entry)}` : "Go to that list"}
            </Button>
          )}
        </div>
      ) : (
        <p className="text-xs text-muted">No mode has the id “{id}” any more. A chat still on it asks first, and nothing is blocked.</p>
      )}
      <p className="text-2xs leading-snug text-faint">
        This is what Dispatch and Claude do by themselves. Rules in your own Claude Code settings, and the project&apos;s
        workflow rules (such as no pushing to main), can still change the outcome.
      </p>
    </div>
  );
}
