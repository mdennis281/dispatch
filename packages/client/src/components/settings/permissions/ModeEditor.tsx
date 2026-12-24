/**
 * One mode: what it may use, and what it asks about. The only place in the app
 * a person edits these; the Agents dialog, a project's settings, the mode menu
 * and the permission card all lead here.
 *
 * An explicit Save, unlike the never-ask list behind it: the level and the
 * three lists make one decision together, and half of it applied ("shell
 * unblocked", level not lowered yet) is a state nobody chose.
 */
import { useEffect, useState, type ReactNode } from "react";
import { Copy, Lock, SlidersHorizontal, Trash2 } from "lucide-react";
import {
  BUILTIN_MODE_PERMISSION, listProviders, PERMISSION_LEVEL_ORDER, PERMISSION_LEVELS, permissionLevelLabel,
  type ModeCatalogEntry, type ModeConfig, type PermissionMode,
} from "@dispatch/shared";
import { cn } from "../../../lib/cn.js";
import { modesApi } from "../../../lib/modesApi.js";
import { useNotices } from "../../../stores/notices.js";
import { useReadOnly } from "../../../stores/auth.js";
import { useConfig } from "../../../stores/config.js";
import { useRealProjects } from "../../../stores/projects.js";
import { Field, InlineError, Modal, TextArea, TextInput } from "../../sidebar/Modal.js";
import { Button } from "../../ui/Button.js";
import { READ_ONLY_HINT } from "../../ui/ReadOnly.js";
import { RowButton } from "../../ui/RowButton.js";
import { Select } from "../../ui/Select.js";
import { Switch } from "../../ui/Switch.js";
import { modeEdit, modePatch, modeTitle, NEVER_ASK_MOOT, readOnlyReason, shellGap, shellNames } from "./modesModel.js";
import { applyToolChange, ToolList } from "./ToolList.js";

export type EditorTarget = { entry: ModeCatalogEntry } | { copyOf: ModeCatalogEntry | null };

const BLANK: ModeConfig = { id: "", name: "", permissionMode: "default", scope: "global" };

export function ModeEditor({
  target,
  onClose,
  onCopy,
  onSaved,
}: {
  target: EditorTarget;
  onClose: () => void;
  onCopy: (from: ModeCatalogEntry) => void;
  onSaved: () => Promise<void>;
}) {
  const entry = "entry" in target ? target.entry : null;
  const source = entry ?? ("copyOf" in target ? target.copyOf : null);
  const [before] = useState<ModeConfig>(() =>
    entry ? entry.mode : source ? { ...source.mode, id: "", name: `${modeTitle(source)} copy`, scope: "global", projectId: undefined, pluginId: undefined } : BLANK,
  );
  const [mode, setMode] = useState(before);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"delete" | "discard" | null>(null);
  const projects = useModeHomes(!entry);

  // Asked here and not left to the page's disabled fieldset: a dialog is mounted
  // on the body, outside it.
  const viewer = useReadOnly();
  const locked = viewer ? READ_ONLY_HINT : entry ? readOnlyReason(entry) : null;
  const patch = modePatch(before, mode);
  const dirty = Object.keys(patch).length > 0;
  const set = (p: Partial<ModeConfig>) => setMode((m) => ({ ...m, ...p }));
  const title = entry ? modeTitle(entry) : "New mode";
  // A project's mode is known by its name: a new one would strand chats on the old.
  const nameFixed = entry?.home === "project";

  const close = () => (dirty && entry && !locked ? setConfirm("discard") : onClose());
  const run = async (work: () => Promise<unknown>, said: string) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      await onSaved();
      useNotices.getState().push({ level: "info", text: said });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
      // It may have failed because the mode moved. Opening it again has to show that.
      void onSaved().catch(() => {});
    }
  };
  const save = () =>
    run(
      () => {
        if (entry) return modesApi.update(entry.mode.id, modeEdit(before, patch), entry.home === "project" ? entry.mode.projectId : undefined);
        const { id: _id, scope: _scope, pluginId: _plugin, ...fresh } = mode;
        return modesApi.create({ ...fresh, name: fresh.name.trim() });
      },
      entry ? `Saved ${mode.name}` : `Created ${mode.name.trim()}`,
    );
  const remove = () =>
    entry && run(() => modesApi.remove(entry.mode.id, entry.home === "project" ? entry.mode.projectId : undefined), `Deleted ${title}`);

  const lists = (key: "allowedTools" | "disallowedTools" | "autoAllowTools") => ({
    tools: mode[key] ?? [],
    onChange: locked ? undefined : (c: Parameters<typeof applyToolChange>[1]) => set({ [key]: applyToolChange(mode[key] ?? [], c) }),
  });
  const gap = shellGap(mode);
  const moot = NEVER_ASK_MOOT[mode.permissionMode];

  return (
    <Modal
      open
      onClose={close}
      width={600}
      icon={locked ? <Lock /> : <SlidersHorizontal />}
      title={title}
      description={entry ? "What chats in this mode may do" : "A way of working you can pick for any chat"}
      footer={
        confirm === "discard" ? (
          <>
            <span className="min-w-0 flex-1 text-xs text-warn">You have unsaved changes.</span>
            <Button type="button" variant="ghost" onClick={() => setConfirm(null)}>Keep editing</Button>
            <Button type="button" variant="danger" onClick={onClose}>Discard them</Button>
          </>
        ) : confirm === "delete" && entry ? (
          <>
            <span className="min-w-0 flex-1 text-xs text-warn">{afterDelete(entry)}</span>
            <Button type="button" variant="ghost" onClick={() => setConfirm(null)}>Keep it</Button>
            <Button type="button" variant="danger" disabled={busy} onClick={() => void remove()}>Delete</Button>
          </>
        ) : (
          <>
            {entry && !locked && (
              <Button type="button" variant="danger" leftIcon={<Trash2 />} disabled={busy} onClick={() => setConfirm("delete")}>Delete</Button>
            )}
            {entry && !viewer && (
              <Button type="button" variant={locked ? "primary" : "ghost"} leftIcon={<Copy />} disabled={busy} onClick={() => onCopy(entry)}>
                Make a copy
              </Button>
            )}
            {!locked && (
              <Button type="button" variant="primary" className="ml-auto" disabled={busy || !mode.name.trim() || (!!entry && !dirty)} onClick={() => void save()}>
                {busy ? "Saving…" : entry ? "Save" : "Create"}
              </Button>
            )}
          </>
        )
      }
    >
      <div className="space-y-5">
        {locked && <Note>{locked}</Note>}
        {entry?.shadowed && <Note warn>No chat uses this copy. Another mode with the same id comes first, so editing this one changes nothing.</Note>}
        {/* Sticky: Save is always in reach, so it can fail while the top of the form is scrolled away. */}
        {error && (
          <div className="sticky top-0 z-10 rounded-md bg-overlay">
            <InlineError message={error} />
          </div>
        )}

        {!locked && !nameFixed && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Name" required>
              <TextInput value={mode.name} onChange={(e) => set({ name: e.target.value })} placeholder="Careful review" />
            </Field>
            {!entry && (
              <Field label="Keep it in">
                <Select
                  value={mode.projectId ?? ""}
                  onChange={(v) => set({ projectId: v || undefined })}
                  options={[{ value: "", label: "This machine" }, ...projects.map((p) => ({ value: p.id, label: `${p.name}'s config` }))]}
                  width={260}
                  touch
                  className="w-full"
                />
              </Field>
            )}
          </div>
        )}

        <Part title="When does it ask you?">
          <LevelPicker value={mode.permissionMode} onChange={locked ? undefined : (permissionMode) => set({ permissionMode })} />
        </Part>

        <Part title="Blocked tools" sub="These never run in this mode, whatever else is set.">
          <ToolList {...lists("disallowedTools")} exact empty="Nothing is blocked." addLabel="Block a tool" removeTip={(l) => `Stop blocking “${l}”`} />
          {gap.length > 0 && (
            <Note warn>
              A command can still change files, so this alone doesn't stop edits. Block {shellNames(gap)} too.
              {!locked && (
                <span className="mt-1.5 block">
                  <Button type="button" onClick={() => set({ disallowedTools: applyToolChange(mode.disallowedTools ?? [], { add: gap }) })}>
                    Block {gap.length > 1 ? "them" : "it"}
                  </Button>
                </span>
              )}
            </Note>
          )}
        </Part>

        <Part title="Only these tools" sub="Turn this on to allow a short list and nothing else.">
          <fieldset disabled={!!locked} className="m-0 border-0 p-0">
            <Switch
              checked={mode.allowedTools !== undefined}
              onChange={(on) => set({ allowedTools: on ? (before.allowedTools ?? []) : undefined })}
              ariaLabel="Only allow certain tools"
              label={mode.allowedTools ? "Only the tools listed here" : "Every tool that isn't blocked"}
            />
          </fieldset>
          {mode.allowedTools && (
            <>
              <ToolList {...lists("allowedTools")} exact empty="Nothing is listed, so this mode can't use any tool." addLabel="Allow a tool" removeTip={(l) => `Stop allowing “${l}”`} />
              <p className="text-xs leading-snug text-muted">On Claude, tools listed here also run without asking.</p>
            </>
          )}
        </Part>

        <Part title="Never ask, in this mode" sub="Added to the list for every chat, not instead of it.">
          {moot && <p className="text-xs leading-snug text-muted">{moot}</p>}
          <ToolList {...lists("autoAllowTools")} empty="Nothing extra. Only the list for every chat applies." addLabel="Add a tool" removeTip={(l) => `Ask about “${l}” again`} />
        </Part>

        {(!locked || mode.instructions) && (
          <Part title="Extra instructions" sub="Told to the agent only while a chat is in this mode. Optional.">
            <TextArea rows={4} readOnly={!!locked} aria-label="Extra instructions" value={mode.instructions ?? ""} onChange={(e) => set({ instructions: e.target.value })} />
          </Part>
        )}

        {!locked && (
          <p className="text-xs leading-relaxed text-muted">
            {entry?.file && (
              <>
                Saved in <span className="break-all cm-mono !text-2xs">{entry.file}</span>.{entry.inRepo && " Commit that file to share the change."}{" "}
                {nameFixed && "Its name can't change: chats are matched to it by that name. "}
              </>
            )}
            {entry && "A chat that is already running picks up a change the next time it starts, or when you switch its mode."}
          </p>
        )}
      </div>
    </Modal>
  );
}

/** The projects a new mode can be kept in: one with no config never loads its modes folder. */
function useModeHomes(wanted: boolean) {
  const projects = useRealProjects();
  const configs = useConfig((s) => s.byProject);
  useEffect(() => {
    const { byProject, load } = useConfig.getState();
    if (wanted) for (const p of projects) if (!byProject[p.id]) void load(p.id);
  }, [wanted, projects]);
  return projects.filter((p) => configs[p.id]?.config);
}

/** Deleting a mode does not stop the chats on it; say what they turn into. */
function afterDelete({ mode, home }: ModeCatalogEntry): string {
  const under = home === "machine" ? BUILTIN_MODE_PERMISSION[mode.id] : undefined;
  return under
    ? `Chats on it go to the built-in mode of the same name, which is “${permissionLevelLabel(under)}” with nothing blocked.`
    : "Chats on it go to “Ask first” with nothing blocked.";
}

function Part({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) {
  return (
    <section className="space-y-1.5">
      <h3 className="text-sm font-medium text-primary">{title}</h3>
      {sub && <p className="!mt-0 text-xs leading-snug text-muted">{sub}</p>}
      {children}
    </section>
  );
}

function Note({ warn, children }: { warn?: boolean; children: ReactNode }) {
  return (
    <p className={cn("rounded-md border px-2.5 py-2 text-xs leading-relaxed", warn ? "border-warn/30 bg-warn-ghost text-warn" : "border-line-soft bg-inset text-secondary")}>
      {children}
    </p>
  );
}

/** All six with their sentence in view: the choice is a comparison, and a closed menu hides what is compared. */
function LevelPicker({ value, onChange }: { value: PermissionMode; onChange?: (v: PermissionMode) => void }) {
  const providers = listProviders().filter((p) => PERMISSION_LEVELS[value].elsewhere[p.id]);
  const shown = onChange ? PERMISSION_LEVEL_ORDER : [value];
  return (
    <div role="radiogroup" aria-label="Permission level" className="divide-y divide-line-soft overflow-hidden rounded-md border border-line-soft">
      {shown.map((level) => {
        const on = level === value;
        return (
          <RowButton
            key={level}
            role="radio"
            aria-checked={on}
            disabled={!onChange}
            onClick={() => onChange?.(level)}
            className={cn("flex w-full items-start gap-2.5 px-2.5 py-2", on ? "bg-accent-ghost" : "hover:bg-hover")}
          >
            <span aria-hidden className={cn("mt-1 size-2.5 shrink-0 rounded-full border", on ? "border-accent bg-accent" : "border-line-strong")} />
            <span className="min-w-0">
              <span className="block text-xs font-medium text-primary">{PERMISSION_LEVELS[level].label}</span>
              <span className="block text-xs leading-snug text-muted">{PERMISSION_LEVELS[level].does}</span>
              {on && providers.map((p) => (
                <span key={p.id} className="mt-0.5 block text-xs leading-snug text-muted">
                  On {p.label}: {PERMISSION_LEVELS[level].elsewhere[p.id]}
                </span>
              ))}
            </span>
          </RowButton>
        );
      })}
    </div>
  );
}
