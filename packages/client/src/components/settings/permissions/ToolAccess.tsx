/** What a mode can use, as switches: built-in tools, whole MCP servers or single tools of one, Dispatch's own. */
import { useEffect, useMemo, useState } from "react";
import { ChevronRight, Plus, X } from "lucide-react";
import { explainElsewhere, isToolAllowed, listProviders, onlyListEntryFault, wholeServerEntry, type ModeConfig } from "@dispatch/shared";
import { cn } from "../../../lib/cn.js";
import { useConfig } from "../../../stores/config.js";
import { useMcp } from "../../../stores/mcp.js";
import { usePermissions } from "../../../stores/permissions.js";
import { useProjects, useRealProjects } from "../../../stores/projects.js";
import { TextInput } from "../../sidebar/Modal.js";
import { Button } from "../../ui/Button.js";
import { IconButton } from "../../ui/IconButton.js";
import { RowButton } from "../../ui/RowButton.js";
import { Switch } from "../../ui/Switch.js";
import {
  accessGroups, dropRule, groupState, isServerLocked, ONLY_START, patternOver, rulesWithoutSwitch, setServer, setTool,
  type Access, type AccessGroup,
} from "./accessModel.js";

const listed = (a: Access) => [...(a.allowedTools ?? []), ...(a.disallowedTools ?? [])];

const HEADINGS = { builtin: null, mcp: "MCP servers", dispatch: "Dispatch's own tools", plugin: "Tools from plugins" } as const;

/** The projects whose servers matter: the mode's own, or all of them for an app-wide mode. */
function useServers(projectId: string | undefined) {
  const all = useRealProjects();
  const activeId = useProjects((s) => s.activeProjectId);
  const projects = useMemo(() => (projectId ? all.filter((p) => p.id === projectId) : all), [all, projectId]);
  const configs = useConfig((s) => s.byProject);
  const catalogs = useMcp((s) => s.byProject);
  const loading = useMcp((s) => s.loading);
  const current = projects.find((p) => p.id === activeId) ?? projects[0];
  useEffect(() => {
    // Names come from every project's config, which is a file read. A catalog
    // starts the project's servers to ask them for their tools, so only one is
    // fetched up front and the others when someone opens a server.
    for (const p of projects) if (!useConfig.getState().byProject[p.id]) void useConfig.getState().load(p.id);
    if (current && !useMcp.getState().byProject[current.id]) void useMcp.getState().load(current.id);
  }, [projects, current]);
  const namesOf = (id: string) => Object.keys(configs[id]?.config?.mcpServers ?? {});
  return {
    names: projects.flatMap((p) => [...namesOf(p.id), ...Object.keys(p.mcpServers ?? {})]),
    catalogs: projects.flatMap((p) => catalogs[p.id] ?? []),
    busy: projects.some((p) => loading[p.id]),
    /** Ask for this server's tools, from a project that has it. */
    open: (server: string) => {
      const p = projects.find((x) => namesOf(x.id).includes(server) || server in (x.mcpServers ?? {}));
      if (p && !catalogs[p.id]) void useMcp.getState().load(p.id);
    },
  };
}

export function ToolAccess({ mode, projectId, onChange }: {
  mode: ModeConfig;
  /** The one project this mode is for. Absent = all of them. */
  projectId?: string;
  onChange?: (next: Access) => void;
}) {
  const only = mode.allowedTools !== undefined;
  // Everything this mode has named while open: a tool only its list knew about
  // would otherwise lose its row the moment it is switched back on.
  const [seen, setSeen] = useState<string[]>([]);
  // What "only these" goes back to when someone looks at the other choice and returns.
  const [parked, setParked] = useState<string[]>(() => mode.allowedTools ?? [...ONLY_START]);
  // All closed: opened, the built-in tools pushed the MCP servers off the screen.
  const [open, setOpen] = useState<string | null>(null);
  const modes = usePermissions((s) => s.modes);
  const appTools = usePermissions((s) => s.appTools);
  const pluginTools = usePermissions((s) => s.pluginTools);
  const servers = useServers(projectId);
  // Other modes and the never-ask list name servers too. For one project's mode
  // those are mostly other projects' servers, which it could never reach.
  const elsewhere = projectId ? [] : [...(appTools ?? []), ...(modes ?? []).flatMap((e) => listed(e.mode))];
  const groups = accessGroups(servers.catalogs, servers.names, [...listed(mode), ...seen, ...elsewhere, ...pluginTools]);
  const hasMcp = groups.some((g) => g.kind === "mcp");
  const rules = rulesWithoutSwitch(mode);
  const off = groups.flatMap((g) => g.tools).filter((t) => !isToolAllowed(t.name, mode));
  const late = listProviders().filter((p) => off.some((t) => explainElsewhere(t.name, mode)[p.id]));

  const change = onChange && ((next: Access) => {
    setSeen((s) => [...new Set([...s, ...listed(mode)])]);
    onChange(next);
  });
  const choose = (toOnly: boolean) => {
    if (!change || toOnly === only) return;
    if (!toOnly) setParked(mode.allowedTools ?? []);
    change({ allowedTools: toOnly ? parked : undefined, disallowedTools: mode.disallowedTools });
  };

  return (
    <div className="space-y-2">
      <div role="radiogroup" aria-label="What it can use" className="grid overflow-hidden rounded-md border border-line-soft sm:grid-cols-2">
        {([
          [false, "Everything, except what you turn off", "New tools and servers are allowed."],
          [true, "Only what you turn on", "New tools and servers stay off."],
        ] as const).map(([value, title, sub]) => (
          <RowButton
            key={title}
            role="radio"
            aria-checked={only === value}
            disabled={!onChange}
            onClick={() => choose(value)}
            className={cn("flex w-full gap-2 px-2.5 py-2", only === value ? "bg-accent-ghost" : onChange && "hover:bg-hover")}
          >
            <span aria-hidden className={cn("mt-1 size-2.5 shrink-0 rounded-full border", only === value ? "border-accent bg-accent" : "border-line-strong")} />
            <span>
              <span className="block text-xs font-medium text-primary">{title}</span>
              <span className="block text-xs leading-snug text-muted">{sub}</span>
            </span>
          </RowButton>
        ))}
      </div>

      <div className="overflow-hidden rounded-md border border-line-soft">
        {groups.map((g, i) => {
          const heading = g.kind !== groups[i - 1]?.kind ? HEADINGS[g.kind] : null;
          return (
            <div key={`${g.kind}:${g.title}`} className="border-t border-line-soft first:border-t-0">
              {!hasMcp && heading === HEADINGS.dispatch && (
                <p className="border-b border-line-soft px-2.5 py-2 text-xs text-muted">No MCP servers here yet. One you add later is {only ? "off" : "allowed"} in this mode.</p>
              )}
              {heading && <h4 className="border-b border-line-soft bg-panel-2/50 px-2.5 py-1 text-2xs font-medium text-faint">{heading}</h4>}
              <Group
                group={g}
                access={mode}
                open={open === g.title}
                busy={servers.busy}
                onToggle={() => {
                  setOpen(open === g.title ? null : g.title);
                  if (g.server) servers.open(g.server);
                }}
                onChange={change}
              />
            </div>
          );
        })}
      </div>
      {late.map((p) => (
        <p key={p.id} className="text-xs leading-snug text-muted">
          On {p.label}, a built-in tool or a single MCP tool that is off can still start before it is stopped. A whole MCP server that is off is never connected.
        </p>
      ))}
      {rules.length > 0 && (
        <div className="overflow-hidden rounded-md border border-line-soft">
          <h4 className="border-b border-line-soft bg-panel-2/50 px-2.5 py-1 text-2xs font-medium text-faint">Rules without a switch</h4>
          <ul className="divide-y divide-line-soft">
            {rules.map((r) => (
              <li key={`${r.list}:${r.entry}`} className="flex items-center gap-2 px-2.5 py-1.5">
                <span className="min-w-0 flex-1">
                  <span className="block break-all cm-mono !text-xs text-primary">{r.entry}</span>
                  <span className="block text-2xs text-muted">{r.does}</span>
                </span>
                {change && (
                  <IconButton type="button" tip={`Remove “${r.entry}”`} onClick={() => change(dropRule(mode, r))}>
                    <X />
                  </IconButton>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {change && (
        <ByName
          only={only}
          onAdd={(entry) => {
            const server = wholeServerEntry(entry);
            change(server ? setServer(mode, server, only) : setTool(mode, entry, only));
          }}
        />
      )}
    </div>
  );
}

function Group({ group: g, access, open, busy, onToggle, onChange }: {
  group: AccessGroup;
  access: Access;
  open: boolean;
  busy: boolean;
  onToggle: () => void;
  onChange?: (next: Access) => void;
}) {
  const state = groupState(access, g);
  const locked = !!g.server && isServerLocked(access, g.server);
  const over = g.server ? patternOver(access, { server: g.server }) : undefined;
  return (
    <>
      <div className="flex items-center gap-2 pr-2.5">
        <RowButton aria-expanded={open} onClick={onToggle} className="flex min-w-0 flex-1 items-center gap-1.5 px-2 py-2 hover:bg-hover">
          <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform", open && "rotate-90")} />
          <span className="min-w-0 truncate text-xs font-medium text-primary">{g.title}</span>
          <span className="ml-auto shrink-0 text-2xs text-muted">{state.text}</span>
        </RowButton>
        {g.server && (
          <Switch label="" ariaLabel={`Can use ${g.title}`} checked={state.on} disabled={!onChange || !!over} onChange={(on) => onChange?.(setServer(access, g.server!, on))} />
        )}
      </div>
      {open && (
        <ul className="divide-y divide-line-soft border-t border-line-soft bg-inset/40">
          {locked && g.tools.length > 0 && <li className="px-2.5 py-1.5 pl-7 text-2xs text-muted">All off, along with any it adds later. Turn it on to pick single tools.</li>}
          {g.tools.length === 0 && (
            <li className="px-2.5 py-1.5 pl-7 text-2xs text-muted">{busy ? "Looking up its tools…" : "Its tools aren't known here. The switch covers all of them."}</li>
          )}
          {over && <li className="px-2.5 py-1.5 pl-7 text-2xs text-muted">Kept off by the rule {over}, below.</li>}
          {g.tools.map((t) => ({ ...t, by: patternOver(access, { tool: t.name }) })).map((t) => (
            <li key={t.name} className="flex items-center gap-2 py-1.5 pl-7 pr-2.5">
              <span className="min-w-0 flex-1 sm:flex sm:items-baseline sm:gap-2">
                <span className="block shrink-0 text-xs text-primary">{t.label}</span>
                {t.label !== t.name && <span className="block min-w-0 truncate cm-mono !text-2xs text-faint">{t.name}</span>}
                {t.by && !over && <span className="block shrink-0 text-2xs text-muted">off by {t.by}</span>}
              </span>
              <Switch
                label=""
                ariaLabel={`Can use: ${t.label}`}
                checked={isToolAllowed(t.name, access)}
                disabled={!onChange || locked || !!t.by}
                onChange={(on) => onChange?.(setTool(access, t.name, on))}
              />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** For what this machine can't list: a server from another machine, or one Claude brings itself. */
function ByName({ only, onAdd }: { only: boolean; onAdd: (entry: string) => void }) {
  const [text, setText] = useState<string | null>(null);
  if (text === null) {
    return (
      <Button type="button" variant="ghost" leftIcon={<Plus />} onClick={() => setText("")}>
        Something not listed
      </Button>
    );
  }
  const entry = text.trim();
  // `Bash(git push:*)` is one that can.
  const spaced = /\s/.test(entry) && !entry.includes("(");
  const fault = !entry ? null : spaced ? "A name has no spaces in it." : only ? onlyListEntryFault(entry) : null;
  const add = () => {
    if (!entry || fault) return;
    onAdd(entry);
    setText(null);
  };
  return (
    <div className="space-y-1">
      <div className="flex gap-1.5">
        <TextInput
          autoFocus
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
          placeholder="mcp__server, or mcp__server__tool"
          aria-label="Tool or server name"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
        />
        <Button type="button" size="md" disabled={!entry || !!fault} onClick={add}>{only ? "Turn on" : "Turn off"}</Button>
      </div>
      {fault && <p className="text-xs text-warn">{fault}</p>}
    </div>
  );
}
