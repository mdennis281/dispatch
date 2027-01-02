/**
 * The sidebar layout editor, for the app's layout and for a project's.
 *
 * Every edit is a button, so it works by keyboard and by touch. Moving a control to
 * another group opens a row of the groups under it rather than a menu: `Popover` draws
 * at the end of the document and leaves the focus behind.
 *
 * Controlled, like every pane on these pages: `value` is the page's draft or what is
 * saved, and the page's own Save writes it.
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ArrowRightLeft, Eye, EyeOff, HelpCircle, Plus, RotateCcw, Trash2 } from "lucide-react";
import {
  APPS_GROUP,
  CHATS_GROUP,
  CONTROLS_GROUP,
  HOME_GROUP,
  canHideSidebarGroup,
  hasHomePage,
  holdsControls,
  landsOnHome,
  isBuiltinSidebarGroup,
  type SidebarGroup,
  type SidebarLayout,
} from "@dispatch/shared";
import { useAllControls, type ControlDef } from "../../../lib/controls.js";
import { cn } from "../../../lib/cn.js";
import { TextInput } from "../../sidebar/Modal.js";
import { Button } from "../../ui/Button.js";
import { IconButton } from "../../ui/IconButton.js";
import { ReadOnlyDisabled } from "../../ui/ReadOnly.js";
import * as edit from "./layoutEdits.js";

const LABEL_MAX = 40;
/** A finger needs more than the 24px these are for a mouse. */
const TOUCH = "pointer-coarse:size-9";

const NOTE: Record<string, string> = {
  [HOME_GROUP]: "The overview of a project, as a page.",
  [CHATS_GROUP]: "Your chats. Always shown.",
  [APPS_GROUP]: "The project's apps.",
  [CONTROLS_GROUP]: "Also gets anything that is in no group, such as a page a plugin adds.",
};

export function SidebarLayoutEditor({
  value,
  saved,
  onChange,
  onReset,
  disabled,
}: {
  /** The layout being edited. Undefined is the built-in one. */
  value: SidebarLayout | undefined;
  /** What Save would leave alone: edits that come back to it are no edits. */
  saved: SidebarLayout | undefined;
  onChange: (next: SidebarLayout | undefined) => void;
  /** Back to the built-in layout, which each page writes in its own way. */
  onReset: () => void;
  disabled?: boolean;
}) {
  const controls = useAllControls();
  const byId = new Map(controls.map((c) => [c.id, c]));
  const layout = edit.placeAll(value, controls);
  const isBuiltin = JSON.stringify(layout) === JSON.stringify(edit.placeAll(undefined, controls));
  const nameOf = (id: string) => byId.get(id)?.label ?? id;

  const root = useRef<HTMLDivElement>(null);
  /** The control whose row of groups is open. */
  const [moving, setMoving] = useState<string | null>(null);
  const [said, setSaid] = useState("");

  // A row that moves takes its button out of the document and back, which drops the
  // focus, and at the end of a list that button is disabled too. So each edit says where
  // the focus belongs, in order of preference, and it is put there once drawn.
  const focusNext = useRef<string[] | null>(null);
  useLayoutEffect(() => {
    const wanted = focusNext.current;
    if (!wanted) return;
    focusNext.current = null;
    for (const key of wanted) {
      const el = root.current?.querySelector<HTMLElement>(`[data-edit="${CSS.escape(key)}"]`);
      if (!el || (el as HTMLButtonElement).disabled) continue;
      el.focus();
      if (el instanceof HTMLInputElement) el.select();
      return;
    }
  });

  const apply = (next: SidebarLayout, say: string, ...focus: string[]) => {
    focusNext.current = focus;
    setMoving(null);
    setSaid(say);
    onChange(edit.settle(next, saved, controls));
  };

  const moveControl = (id: string, group: SidebarGroup, by: number) => {
    const at = group.controls.indexOf(id) + by + 1;
    const [same, other] = by < 0 ? ["up", "down"] : ["down", "up"];
    apply(edit.moveControl(layout, id, by), `${nameOf(id)} is ${at} of ${group.controls.length} in ${group.label}`, `${id}:${same}`, `${id}:${other}`);
  };
  const moveGroup = (group: SidebarGroup, by: number) => {
    const at = layout.groups.indexOf(group) + by + 1;
    const [same, other] = by < 0 ? ["up", "down"] : ["down", "up"];
    apply(edit.moveGroup(layout, group.id, by), `${group.label} is group ${at} of ${layout.groups.length}`, `group ${group.id}:${same}`, `group ${group.id}:${other}`);
  };
  const place = (id: string, group: SidebarGroup) =>
    apply(edit.placeControl(layout, id, group.id), `${nameOf(id)} moved to ${group.label}`, `${id}:move`);
  const add = () => {
    const id = `g-${Math.random().toString(36).slice(2, 8)}`;
    apply(edit.addGroup(layout, id, "New group"), "Group added", `group ${id}:name`);
  };

  const holders = layout.groups.filter((g) => holdsControls(g.id));
  /** It can be renamed, so what is said aloud uses the name on screen. */
  const controlsName = layout.groups.find((g) => g.id === CONTROLS_GROUP)!.label;
  const startable = layout.groups.filter((g) => !g.hidden);
  // Not cleared when the last control leaves: that is halfway through rearranging, too.
  const isEmpty = (g: SidebarGroup) => holdsControls(g.id) && g.controls.length === 0;
  const emptyStart = startable.find((g) => g.id === layout.defaultOpen && isEmpty(g));

  return (
    <ReadOnlyDisabled>
      <fieldset disabled={disabled} className="contents">
        <div ref={root} className="space-y-3">
          <p role="status" className="sr-only">{said}</p>

          <label className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
            <span className="min-w-0">
              <span className="block text-sm font-medium text-primary">On switching project, show</span>
              <span className="block text-xs text-muted">
                {hasHomePage(layout) ? "Beside the sidebar. A chat you open yourself always wins." : "Home is hidden below, so there is no page to show."}
              </span>
            </span>
            <select
              value={landsOnHome(layout) ? "home" : "chat"}
              disabled={!hasHomePage(layout)}
              onChange={(e) => apply(edit.setLanding(layout, e.target.value === "home"), "")}
              className="h-8 max-w-full rounded-md border border-line bg-inset px-2 text-sm text-primary outline-none hover:border-line-strong focus:border-accent-line disabled:opacity-50 pointer-coarse:h-10"
            >
              <option value="home">Its Home page</option>
              <option value="chat">No page, so you pick a chat</option>
            </select>
          </label>

          <label className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
            <span className="min-w-0">
              <span className="block text-sm font-medium text-primary">Group open at the start</span>
              <span className="block text-xs text-muted">On load, and on switching project.</span>
              {emptyStart && <span className="block text-xs text-warn">{emptyStart.label} is empty, so Chats opens instead.</span>}
            </span>
            <select
              value={layout.defaultOpen ?? ""}
              onChange={(e) => apply(edit.setDefaultOpen(layout, e.target.value || undefined), "")}
              className="h-8 max-w-full rounded-md border border-line bg-inset px-2 text-sm text-primary outline-none hover:border-line-strong focus:border-accent-line pointer-coarse:h-10"
            >
              <option value="">The last one opened, on each device</option>
              {startable.map((g) => (
                <option key={g.id} value={g.id} disabled={isEmpty(g) && g !== emptyStart}>
                  {g.label}{isEmpty(g) ? " (empty)" : ""}
                </option>
              ))}
            </select>
          </label>

          <ol className="space-y-2" aria-label="Groups, in order">
            {layout.groups.map((group, i) => (
              <li key={group.id} className="overflow-hidden rounded-md border border-line bg-panel-2/40">
                <div className="flex items-center gap-1 border-b border-line-soft py-1.5 pl-3 pr-1.5 last:border-b-0">
                  <div className={cn("min-w-0 flex-1", group.hidden && "opacity-50")}>
                    {holdsControls(group.id) ? (
                      <GroupName group={group} onRename={(label) => onChange(edit.settle(edit.renameGroup(layout, group.id, label), saved, controls))} />
                    ) : (
                      <span className="block truncate py-1 text-sm font-medium text-primary">{group.label}</span>
                    )}
                    {NOTE[group.id] && (
                      <span className="block text-2xs leading-snug text-faint">{!group.hidden ? NOTE[group.id] : group.id === HOME_GROUP ? "Off: no page, and nothing opens it." : "Hidden."}</span>
                    )}
                  </div>
                  <IconButton data-edit={`group ${group.id}:up`} className={TOUCH} tip={`Move ${group.label} up`} disabled={i === 0} onClick={() => moveGroup(group, -1)}>
                    <ArrowUp />
                  </IconButton>
                  <IconButton data-edit={`group ${group.id}:down`} className={TOUCH} tip={`Move ${group.label} down`} disabled={i === layout.groups.length - 1} onClick={() => moveGroup(group, 1)}>
                    <ArrowDown />
                  </IconButton>
                  {canHideSidebarGroup(group.id) && (
                    <IconButton
                      data-edit={`group ${group.id}:hide`}
                      className={TOUCH}
                      tip={`${group.hidden ? "Show" : "Hide"} ${group.label}`}
                      onClick={() => apply(edit.setGroupHidden(layout, group.id, !group.hidden), `${group.label} ${group.hidden ? "shown" : "hidden"}`, `group ${group.id}:hide`)}
                    >
                      {group.hidden ? <Eye /> : <EyeOff />}
                    </IconButton>
                  )}
                  {!isBuiltinSidebarGroup(group.id) && (
                    <IconButton
                      className={TOUCH}
                      tip={`Delete ${group.label}`}
                      onClick={() => apply(edit.removeGroup(layout, group.id), `${group.label} deleted${group.controls.length ? `, its controls are in ${controlsName}` : ""}`, "add")}
                    >
                      <Trash2 />
                    </IconButton>
                  )}
                </div>
                {holdsControls(group.id) && (
                  <ul aria-label={group.label} className="py-1">
                    {group.controls.length === 0 && (
                      <li className="px-3 py-1.5 text-xs text-faint">Empty, so the sidebar leaves it out. Move a control here.</li>
                    )}
                    {group.controls.map((id, n) => (
                      <li key={id}>
                        <ControlLine control={byId.get(id)} id={id}>
                          <IconButton data-edit={`${id}:up`} className={TOUCH} tip={`Move ${nameOf(id)} up`} disabled={n === 0} onClick={() => moveControl(id, group, -1)}>
                            <ArrowUp />
                          </IconButton>
                          <IconButton data-edit={`${id}:down`} className={TOUCH} tip={`Move ${nameOf(id)} down`} disabled={n === group.controls.length - 1} onClick={() => moveControl(id, group, 1)}>
                            <ArrowDown />
                          </IconButton>
                          <IconButton
                            data-edit={`${id}:move`}
                            className={TOUCH}
                            tip={holders.length > 1 ? `Move ${nameOf(id)} to another group` : "Add a group to move this to"}
                            aria-expanded={moving === id}
                            active={moving === id}
                            disabled={holders.length < 2}
                            onClick={() => {
                              focusNext.current = moving === id ? null : ["target"];
                              setMoving(moving === id ? null : id);
                            }}
                          >
                            <ArrowRightLeft />
                          </IconButton>
                          <IconButton data-edit={`${id}:hide`} className={TOUCH} tip={`Hide ${nameOf(id)}`} onClick={() => apply(edit.hideControl(layout, id), `${nameOf(id)} hidden`, `${id}:show`)}>
                            <EyeOff />
                          </IconButton>
                        </ControlLine>
                        {moving === id && (
                          <div
                            role="group"
                            aria-label={`Move ${nameOf(id)} to`}
                            className="flex flex-wrap items-center gap-1.5 bg-inset px-3 py-2"
                            onKeyDown={(e) => {
                              if (e.key !== "Escape") return;
                              // Or the settings page takes it as leaving.
                              e.preventDefault();
                              e.stopPropagation();
                              focusNext.current = [`${id}:move`];
                              setMoving(null);
                            }}
                          >
                            <span className="text-xs text-muted">Move to</span>
                            {holders.filter((g) => g !== group).map((g, k) => (
                              <Button key={g.id} data-edit={k === 0 ? "target" : undefined} className="max-w-full pointer-coarse:h-9" onClick={() => place(id, g)}>
                                <span className="truncate">{g.label}</span>
                              </Button>
                            ))}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ol>

          <div className="flex flex-wrap justify-between gap-2">
            <Button data-edit="add" leftIcon={<Plus />} className="pointer-coarse:h-9" onClick={add}>
              Add group
            </Button>
            <Button
              variant="ghost"
              leftIcon={<RotateCcw />}
              className="pointer-coarse:h-9"
              disabled={isBuiltin}
              onClick={() => {
                focusNext.current = ["add"];
                setMoving(null);
                setSaid("Built-in layout");
                onReset();
              }}
            >
              Reset to the built-in layout
            </Button>
          </div>

          {layout.hidden.length > 0 && (
            <section className="overflow-hidden rounded-md border border-dashed border-line">
              <div className="border-b border-line-soft px-3 py-1.5">
                <h4 className="text-sm font-medium text-primary">Hidden</h4>
                <p className="text-2xs leading-snug text-faint">Not in the sidebar. The command palette still opens them.</p>
              </div>
              <ul aria-label="Hidden" className="py-1">
                {layout.hidden.map((id) => (
                  <li key={id}>
                    <ControlLine control={byId.get(id)} id={id}>
                      <Button
                        data-edit={`${id}:show`}
                        variant="ghost"
                        leftIcon={<Eye />}
                        className="pointer-coarse:h-9"
                        aria-label={`Show ${nameOf(id)}`}
                        onClick={() => apply(edit.placeControl(layout, id, CONTROLS_GROUP), `${nameOf(id)} shown, in ${controlsName}`, `${id}:up`, `${id}:down`, `${id}:move`, `${id}:hide`)}
                      >
                        Show
                      </Button>
                    </ControlLine>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </fieldset>
    </ReadOnlyDisabled>
  );
}

/** One control, with its buttons. A control that is not there right now keeps its place, and says so. */
function ControlLine({ control, id, children }: { control: ControlDef | undefined; id: string; children: ReactNode }) {
  const Icon = control?.icon ?? HelpCircle;
  return (
    <div className="flex items-center gap-1 py-0.5 pl-3 pr-1.5">
      <Icon className="mr-1 size-3.5 shrink-0 text-muted" />
      <span className={cn("min-w-0 flex-1 truncate text-sm", control ? "text-secondary" : "text-faint")} title={control ? undefined : id}>
        {control?.label ?? `${id} (not available)`}
      </span>
      {children}
    </div>
  );
}

/**
 * A group's name. It is saved as typed, but never blank: an empty box is somebody
 * about to type, and leaving it empty puts the last name back.
 */
function GroupName({ group, onRename }: { group: SidebarGroup; onRename: (label: string) => void }) {
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <TextInput
      data-edit={`group ${group.id}:name`}
      aria-label={`Name of the group ${group.label}`}
      value={typed ?? group.label}
      maxLength={LABEL_MAX}
      className="-ml-1.5 max-w-72 !px-1.5 !py-1 !text-sm font-medium"
      onChange={(e) => {
        setTyped(e.target.value);
        const label = e.target.value.trim();
        if (label) onRename(label);
      }}
      onBlur={() => setTyped(null)}
    />
  );
}
