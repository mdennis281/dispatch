import { useState } from "react";
import { Save } from "lucide-react";
import { sameSettingsValue, type PluginInfo } from "@dispatch/shared";
import { Field, InlineError, TextArea, TextInput } from "../../sidebar/Modal.js";
import { Button } from "../../ui/Button.js";
import { Select } from "../../ui/Select.js";
import { Spinner } from "../../ui/Spinner.js";
import { Switch } from "../../ui/Switch.js";
import { api } from "../../../lib/api.js";
import { coerceNumber, displayValue, fieldsFromSchema, type SettingsField } from "./pluginSettingsForm.js";

/**
 * The generic settings form. Local edits, one Save: a plugin's `onChange`
 * fires per save, and a plugin that reconnects to a service on every
 * keystroke of its URL field is nobody's idea of a good time.
 *
 * It holds only the keys the owner TOUCHED and saves them as a PATCH. Every
 * other key is read live from `plugin.settings`, so one the plugin writes
 * while this is open (a paired machine, from its own settings section) shows
 * up and is never sent back. The form used to PUT its whole draft, which
 * erased exactly that write.
 *
 * `readOnly` disables one `<fieldset>` instead of handing `disabled` to each control,
 * so a kind of field added later cannot be the one that was forgotten.
 */
export function PluginSettingsForm({
  plugin,
  onChange,
  readOnly = false,
}: {
  plugin: PluginInfo;
  onChange: (next: PluginInfo) => void;
  /** Show what is set and let nothing be changed: for anyone but the owner. */
  readOnly?: boolean;
}) {
  const { fields, unsupported } = fieldsFromSchema(plugin.settingsSchema);
  const [edits, setEdits] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valueOf = (key: string) => (key in edits ? edits[key] : plugin.settings[key]);
  const dirty = Object.keys(edits).some((k) => !sameSettingsValue(edits[k], plugin.settings[k]));

  // `undefined` is kept as an edit: it means "clear this key", sent as `null`.
  const set = (key: string, value: unknown) => setEdits((e) => ({ ...e, [key]: value }));

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      // A half-typed number is still a string in the draft; it does not get saved as one.
      const clean = Object.fromEntries(
        Object.entries(edits).filter(([k, v]) => {
          const f = fields.find((x) => x.key === k);
          return !(f && (f.kind === "number" || f.kind === "integer") && typeof v === "string");
        }),
      );
      onChange(await api.plugins.patchSettings(plugin.id, clean));
      setEdits({});
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // Where to edit the rest by hand is of use only to somebody who may.
  const byHand = readOnly ? [] : unsupported;
  if (!fields.length && !byHand.length && !plugin.settingsErrors?.length) return null;

  return (
    <fieldset
      disabled={readOnly}
      className="min-w-0 space-y-2 rounded-md bg-inset/40 px-2.5 py-2 disabled:opacity-70"
      data-testid="plugin-settings-form"
    >
      {fields.map((f) => (
        <FieldControl key={f.key} field={f} value={valueOf(f.key)} onChange={(v) => set(f.key, v)} />
      ))}
      {byHand.length > 0 && (
        <p className="text-2xs text-faint">
          Not editable here ({byHand.join(", ")}) — set them under <code>plugins.{plugin.id}.settings</code> in
          config.json.
        </p>
      )}
      {plugin.settingsErrors?.length ? (
        <p className="text-2xs text-warn">
          Stored values the plugin's schema refuses{readOnly ? "" : " — saving other keys still works"}:{" "}
          {plugin.settingsErrors.join("; ")}
        </p>
      ) : null}
      <InlineError message={error} />
      {dirty && (
        <div className="flex justify-end gap-1.5">
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => setEdits({})}>
            Discard
          </Button>
          <Button variant="primary" size="sm" leftIcon={busy ? <Spinner size={12} /> : <Save />} disabled={busy} onClick={() => void save()}>
            Save settings
          </Button>
        </div>
      )}
    </fieldset>
  );
}

function FieldControl({
  field,
  value,
  onChange,
}: {
  field: SettingsField;
  value: unknown;
  onChange: (v: unknown) => void;
}) {
  const shown = displayValue(field, value);
  const hint = field.description;
  switch (field.kind) {
    case "boolean":
      return (
        <div className="flex items-start justify-between gap-3 py-0.5">
          <div className="min-w-0">
            <div className="text-xs font-medium text-secondary">{field.label}</div>
            {hint && <div className="text-2xs text-muted">{hint}</div>}
          </div>
          <Switch checked={shown === true} onChange={(v) => onChange(v)} label="" ariaLabel={field.label} />
        </div>
      );
    case "enum":
      return (
        <Field label={field.label} hint={hint}>
          <Select
            options={(field.options ?? []).map((o) => ({ value: o, label: o }))}
            value={typeof shown === "string" ? shown : (field.options?.[0] ?? "")}
            onChange={(v) => onChange(v)}
          />
        </Field>
      );
    case "number":
    case "integer":
      return (
        // The default rides in the placeholder rather than the hint: a 12rem
        // field cannot afford "description — blank = N" on one line.
        <Field label={field.label} hint={hint} className="max-w-[16rem]">
          <TextInput
            inputMode={field.kind === "integer" ? "numeric" : "decimal"}
            value={value === undefined || value === null ? "" : String(value)}
            placeholder={field.default !== undefined ? String(field.default) : undefined}
            min={field.minimum}
            max={field.maximum}
            onChange={(e) => onChange(coerceNumber(field.kind as "number" | "integer", e.target.value))}
          />
        </Field>
      );
    default:
      return (
        <Field label={field.label} hint={hint}>
          {field.multiline ? (
            <TextArea
              value={typeof value === "string" ? value : ""}
              placeholder={typeof field.default === "string" ? field.default : undefined}
              onChange={(e) => onChange(e.target.value || undefined)}
            />
          ) : (
            <TextInput
              value={typeof value === "string" ? value : ""}
              placeholder={typeof field.default === "string" ? field.default : undefined}
              onChange={(e) => onChange(e.target.value || undefined)}
            />
          )}
        </Field>
      );
  }
}
