/**
 * Find a tool by what it does. Opens in place instead of in a popover: it is
 * used inside a dialog and on a phone, where a floating list under an open
 * keyboard has nowhere to go.
 */
import { useEffect, useId, useMemo, useState } from "react";
import { Plus } from "lucide-react";
import { exactToolNameFault } from "@dispatch/shared";
import { useMcp, useProjectMcp } from "../../../stores/mcp.js";
import { usePermissions } from "../../../stores/permissions.js";
import { useProjects, useRealProjects } from "../../../stores/projects.js";
import { TextInput } from "../../sidebar/Modal.js";
import { Button } from "../../ui/Button.js";
import { RowButton } from "../../ui/RowButton.js";
import { groupTools, matchTools, toolOptions, type ToolOption } from "./toolOptions.js";

export function ToolPicker({
  exact,
  single,
  exclude = [],
  onPick,
  onClose,
}: {
  /** Only exact names do anything on the list being added to. */
  exact?: boolean;
  /** Choosing one tool to ask about, not adding to a list. */
  single?: boolean;
  exclude?: readonly string[];
  onPick: (entries: string[]) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const hintId = useId();
  const projects = useRealProjects();
  const activeId = useProjects((s) => s.activeProjectId);
  const project = projects.find((p) => p.id === activeId) ?? projects[0];
  const { catalog, loading } = useProjectMcp(project?.id ?? null);
  useEffect(() => {
    if (project && !useMcp.getState().byProject[project.id]) void useMcp.getState().load(project.id);
  }, [project]);

  const modes = usePermissions((s) => s.modes);
  const appTools = usePermissions((s) => s.appTools);
  const options = useMemo(() => {
    const known = [...(appTools ?? []), ...(modes ?? []).flatMap(({ mode: m }) => [m.allowedTools, m.disallowedTools, m.autoAllowTools].flatMap((l) => l ?? []))];
    return toolOptions(catalog, known, !exact && !single);
  }, [catalog, modes, appTools, exact, single]);

  const left = options.filter((o) => !exclude.includes(o.entry));
  const groups = groupTools(matchTools(left, query));
  const typed = query.trim();
  // A name nothing here lists: another project's server, or a `prefix*`.
  const custom = typed !== "" && !/\s/.test(typed) && !options.some((o) => o.entry === typed) && !exclude.includes(typed);
  const badName = custom && (exact || single) ? exactToolNameFault(typed) : null;
  const fault = badName && single ? "Name one tool, without a star." : badName;

  const row = (o: ToolOption) => (
    <li key={o.entry}>
      <RowButton onClick={() => onPick([o.entry])} className="flex w-full flex-col px-2.5 py-1.5 hover:bg-hover">
        <span className="text-xs text-primary">{o.label}</span>
        {o.label !== o.entry && <span className="w-full truncate cm-mono !text-2xs text-faint">{o.entry}</span>}
      </RowButton>
    </li>
  );

  return (
    <div className="space-y-1.5 rounded-md border border-line bg-panel-2/40 p-2">
      <div className="flex gap-1.5">
        <TextInput
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search tools, e.g. merge, web, chats"
          aria-label="Search tools"
          aria-describedby={hintId}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
        />
        <Button type="button" variant="ghost" size="md" onClick={onClose}>
          Done
        </Button>
      </div>
      <div className="cm-scroll max-h-64 overflow-y-auto rounded-md border border-line-soft bg-inset">
        {groups.map(({ group, items }) => (
          <section key={group}>
            <div className="flex items-center gap-2 px-2.5 pb-0.5 pt-2">
              <span className="min-w-0 flex-1 truncate text-2xs font-medium text-faint">{group}</span>
              {exact && items.length > 1 && (
                <Button type="button" variant="link" onClick={() => onPick(items.map((o) => o.entry))}>
                  Add all {items.length}
                </Button>
              )}
            </div>
            <ul>{items.map(row)}</ul>
          </section>
        ))}
        {custom && !fault && (
          <RowButton onClick={() => onPick([typed])} className="flex w-full items-center gap-1.5 px-2.5 py-2 text-xs text-secondary hover:bg-hover [&_svg]:size-3.5">
            <Plus /> Use <span className="min-w-0 truncate cm-mono !text-xs text-primary">{typed}</span> as typed
          </RowButton>
        )}
        {fault && <p className="px-2.5 py-2 text-xs text-warn">{fault}</p>}
        {!groups.length && !custom && <p className="px-2.5 py-2 text-xs text-muted">No tool matches that.</p>}
      </div>
      <p id={hintId} className="text-2xs leading-snug text-faint">
        {loading ? `Loading ${project?.name}'s MCP servers…` : project ? `Includes ${project.name}'s MCP servers.` : ""}
        {!exact && !single && " You can also type a start with a star, like mcp__github__*."}
      </p>
    </div>
  );
}
