/**
 * Settings → Skills & personas — the operator's own GLOBAL guidance.
 *
 * Global skills, personas and instructions have applied to every project since
 * the authored-config layer landed, but the only way to write one was to ask an
 * agent to call `config_write`. Project settings listed global personas
 * read-only, and global skills appeared nowhere — so "fix a typo in my global
 * skill" meant finding `<configDir>/global/skills/<name>/SKILL.md` on disk.
 *
 * Shipped and plugin items are listed too, read-only, because "why does this
 * skill exist and can I change it" is the question that brings someone here.
 * The answer is Customize: a global copy of the same name, which outranks both
 * (precedence is project > global > plugin > shipped). Deleting that copy puts
 * the original back — nothing upstream is ever edited.
 *
 * Saves immediately per item, not through the Settings draft: each item is its
 * own file with its own endpoint, exactly like house rules.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Copy, Eye, Plus, SquarePen, Trash2 } from "lucide-react";
import { AUTHORED_NAME_RE, toAuthoredName, type AuthoredItem, type AuthoredKind } from "@dispatch/shared";
import { api, ApiError } from "../../../lib/api.js";
import { Field, InlineError, TextArea, TextInput } from "../../sidebar/Modal.js";
import { Button } from "../../ui/Button.js";
import { Chip } from "../../ui/Chip.js";
import { SegmentedControl } from "../../ui/SegmentedControl.js";
import { Spinner } from "../../ui/Spinner.js";
import { useNotices } from "../../../stores/notices.js";

const KINDS: { value: AuthoredKind; label: string; noun: string; hint: string }[] = [
  {
    value: "skill",
    label: "Skills",
    noun: "skill",
    hint: "Loaded only when its description matches the task — write it as “Use when…”. Also runs as /<name>.",
  },
  {
    value: "persona",
    label: "Personas",
    noun: "persona",
    hint: "A role a chat can adopt from its composer. Start the body with “# Display name”.",
  },
  {
    value: "instruction",
    label: "Instructions",
    noun: "instruction",
    hint: "Appended to EVERY turn of every chat on this machine. Costs tokens forever — prefer a skill.",
  },
];

const SCOPE_RANK: Record<string, number> = { shipped: 0, plugin: 1, global: 2 };

type Editing =
  | { mode: "new" }
  | { mode: "edit"; name: string }
  /** A read-only look at a shipped/plugin item, with the option to customize it. */
  | { mode: "view"; item: AuthoredItem };

export function GlobalAuthoredSection() {
  const [kind, setKind] = useState<AuthoredKind>("skill");
  const [items, setItems] = useState<AuthoredItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const pushToast = useNotices((s) => s.push);

  const refresh = useCallback(async (k: AuthoredKind) => {
    try {
      const rows = await api.authored.list(k);
      setItems(rows);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    setItems(null);
    setEditing(null);
    setConfirming(null);
    void refresh(kind);
  }, [kind, refresh]);

  // Which copy of each name is the one in effect. Without this a customized
  // shipped skill shows twice and nothing says the shipped row is dead.
  const effective = useMemo(() => {
    const best = new Map<string, AuthoredItem>();
    for (const i of items ?? []) {
      const cur = best.get(i.name);
      if (!cur || (SCOPE_RANK[i.scope] ?? 0) > (SCOPE_RANK[cur.scope] ?? 0)) best.set(i.name, i);
    }
    return best;
  }, [items]);

  const sorted = useMemo(
    () =>
      [...(items ?? [])].sort(
        (a, b) =>
          (SCOPE_RANK[b.scope] ?? 0) - (SCOPE_RANK[a.scope] ?? 0) || a.name.localeCompare(b.name),
      ),
    [items],
  );

  const meta = KINDS.find((k) => k.value === kind)!;

  const remove = async (name: string) => {
    setConfirming(null);
    try {
      await api.authored.remove(kind, name);
      pushToast({ level: "info", text: `Deleted global ${meta.noun} “${name}”` });
      await refresh(kind);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl segments={KINDS} value={kind} onChange={setKind} size="md" />
        {!editing && (
          <Button
            variant="subtle"
            className="ml-auto"
            leftIcon={<Plus />}
            onClick={() => setEditing({ mode: "new" })}
          >
            New {meta.noun}
          </Button>
        )}
      </div>
      <p className="text-xs leading-snug text-faint">{meta.hint}</p>
      <InlineError message={error} />

      {editing ? (
        <AuthoredEditor
          key={editing.mode === "view" ? `view:${editing.item.scope}:${editing.item.name}` : editing.mode === "edit" ? `edit:${editing.name}` : "new"}
          kind={kind}
          noun={meta.noun}
          editing={editing}
          taken={new Set((items ?? []).filter((i) => i.scope === "global").map((i) => i.name))}
          onCustomize={(name) => setEditing({ mode: "edit", name })}
          onClose={() => setEditing(null)}
          onSaved={async (name, created) => {
            pushToast({ level: "info", text: `${created ? "Created" : "Saved"} global ${meta.noun} “${name}”` });
            setEditing(null);
            await refresh(kind);
          }}
        />
      ) : items === null ? (
        <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted">
          <Spinner size={14} /> Loading…
        </div>
      ) : sorted.length === 0 ? (
        <div className="rounded-md border border-dashed border-line px-3 py-5 text-center text-xs text-secondary">
          No {meta.noun}s yet.
        </div>
      ) : (
        <ul className="divide-y divide-line-soft overflow-hidden rounded-md border border-line bg-panel-2/40">
          {sorted.map((item) => {
            const key = `${item.scope}:${item.plugin ?? ""}:${item.name}`;
            const shadowed = effective.get(item.name) !== item;
            const armed = confirming === key;
            return (
              <li key={key} className="group flex items-center gap-2 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={
                        "truncate text-xs font-medium " + (shadowed ? "text-faint line-through" : "text-secondary")
                      }
                    >
                      {item.name}
                    </span>
                    <Chip tone={item.scope === "global" ? "accent" : "muted"}>
                      {item.scope === "plugin" && item.plugin ? `plugin · ${item.plugin}` : item.scope}
                    </Chip>
                    {shadowed && <span className="text-2xs text-faint">overridden by global</span>}
                  </div>
                  {item.description && (
                    <div className="truncate text-2xs text-faint">{item.description}</div>
                  )}
                </div>
                {armed ? (
                  <>
                    <span className="text-2xs text-warn">
                      {effective.get(item.name) === item && (items ?? []).some((i) => i !== item && i.name === item.name)
                        ? "Delete? The original comes back."
                        : "Delete?"}
                    </span>
                    <Button variant="ghost" onClick={() => setConfirming(null)}>
                      Cancel
                    </Button>
                    <Button variant="danger" onClick={() => void remove(item.name)}>
                      Delete
                    </Button>
                  </>
                ) : (
                  <div className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                    {item.writable ? (
                      <>
                        <Button
                          variant="ghost"
                          leftIcon={<SquarePen />}
                          onClick={() => setEditing({ mode: "edit", name: item.name })}
                        >
                          Edit
                        </Button>
                        <Button variant="ghost" leftIcon={<Trash2 />} onClick={() => setConfirming(key)}>
                          Delete
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant="ghost"
                        leftIcon={<Eye />}
                        onClick={() => setEditing({ mode: "view", item })}
                      >
                        View
                      </Button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function AuthoredEditor({
  kind,
  noun,
  editing,
  taken,
  onCustomize,
  onClose,
  onSaved,
}: {
  kind: AuthoredKind;
  noun: string;
  editing: Editing;
  /** Global names already in use — a "new" item must not silently overwrite one. */
  taken: Set<string>;
  onCustomize: (name: string) => void;
  onClose: () => void;
  onSaved: (name: string, created: boolean) => void | Promise<void>;
}) {
  const readOnly = editing.mode === "view";
  const [name, setName] = useState(editing.mode === "edit" ? editing.name : editing.mode === "view" ? editing.item.name : "");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState("");
  const [loading, setLoading] = useState(editing.mode !== "new");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [path, setPath] = useState<string | null>(null);

  useEffect(() => {
    if (editing.mode === "new") return;
    let live = true;
    const scope = editing.mode === "view" ? editing.item.scope : "global";
    const target = editing.mode === "view" ? editing.item.name : editing.name;
    api.authored
      .read(kind, scope, target)
      .then((r) => {
        if (!live) return;
        setBody(r.body);
        setDescription(r.description ?? "");
        setPath(r.path);
      })
      .catch((err) => {
        if (!live) return;
        setError(err instanceof ApiError ? err.message : String(err));
      })
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [editing, kind]);

  const isNew = editing.mode === "new";
  const nameError =
    isNew && name && !AUTHORED_NAME_RE.test(name)
      ? "Lowercase letters, digits and dashes, starting with a letter or digit."
      : isNew && taken.has(name)
        ? `A global ${noun} named “${name}” already exists — edit that one instead.`
        : null;
  const canSave = !readOnly && !busy && !loading && !!name && !nameError && !!body.trim();

  const save = async () => {
    if (!canSave) return;
    setBusy(true);
    setError(null);
    try {
      await api.authored.save(kind, name, {
        body,
        ...(kind === "skill" ? { description: description.trim() } : {}),
      });
      await onSaved(name, isNew);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Viewing the struck-through upstream row of something already customized:
  // Customize would reset the global copy to upstream and lose its edits, so
  // the only offer is to go edit that copy.
  const hasGlobal = editing.mode === "view" && taken.has(editing.item.name);

  const customize = async () => {
    if (editing.mode !== "view") return;
    if (hasGlobal) {
      onCustomize(editing.item.name);
      return;
    }
    // Server-side copy, not a save of `body`: a skill is a DIRECTORY whose
    // SKILL.md can cite `references/*.md`, and frontmatter beyond
    // `description` that this editor never shows — both survive a copy and
    // neither survives a rebuild from two text fields.
    setBusy(true);
    setError(null);
    try {
      await api.authored.customize(kind, editing.item.name, {
        scope: editing.item.scope,
        plugin: editing.item.plugin,
      });
      onCustomize(editing.item.name);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 rounded-md border border-line p-3">
      <div className="flex items-center gap-2">
        <span className="text-sm font-medium text-primary">
          {isNew ? `New global ${noun}` : readOnly ? `${name}` : `Edit ${name}`}
        </span>
        {editing.mode === "view" && <Chip tone="muted">{editing.item.scope} · read-only</Chip>}
      </div>
      {path && <p className="cm-mono truncate text-2xs text-faint" title={path}>{path}</p>}

      {loading ? (
        <div className="flex items-center gap-2 py-6 text-sm text-muted">
          <Spinner size={14} /> Loading…
        </div>
      ) : (
        <>
          {isNew && (
            <Field label="Name" hint={kind === "skill" ? `runs as /${name || "name"}` : undefined} required>
              <TextInput
                mono
                autoFocus
                value={name}
                placeholder={kind === "persona" ? "skeptical-reviewer" : "cut-release"}
                onChange={(e) => setName(e.target.value)}
                // Forgiving on the way out: "Cut Release" becomes cut-release
                // rather than an error the user has to fix by hand.
                onBlur={() => setName((n) => (n && !AUTHORED_NAME_RE.test(n) ? (toAuthoredName(n) ?? n) : n))}
              />
            </Field>
          )}
          {nameError && <p className="text-2xs text-danger">{nameError}</p>}
          {kind === "skill" && (
            <Field label="Description" hint="decides when the skill is loaded">
              <TextInput
                value={description}
                readOnly={readOnly}
                placeholder="Use when cutting a release…"
                onChange={(e) => setDescription(e.target.value)}
              />
            </Field>
          )}
          <Field label={kind === "skill" ? "Steps" : kind === "persona" ? "Role" : "Text"} required={!readOnly}>
            <TextArea
              rows={16}
              className="cm-mono !text-xs"
              value={body}
              readOnly={readOnly}
              placeholder={
                kind === "persona"
                  ? "# Skeptical reviewer\n\nYou doubt every claim until you have seen the evidence…"
                  : "Markdown."
              }
              onChange={(e) => setBody(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "s" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void save();
                }
              }}
            />
          </Field>
        </>
      )}

      <InlineError message={error} />
      <div className="flex items-center justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>
          {readOnly ? "Close" : "Cancel"}
        </Button>
        {readOnly ? (
          <Button
            variant="primary"
            leftIcon={hasGlobal ? <SquarePen /> : <Copy />}
            disabled={busy || loading}
            onClick={() => void customize()}
          >
            {hasGlobal ? "Edit your global copy" : "Customize as global"}
          </Button>
        ) : (
          <Button variant="primary" disabled={!canSave} onClick={() => void save()}>
            {busy ? "Saving…" : isNew ? `Create ${noun}` : "Save"}
          </Button>
        )}
      </div>
    </div>
  );
}
