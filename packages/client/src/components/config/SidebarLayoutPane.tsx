/**
 * Project settings → Sidebar: this project's `sidebar:` block, which replaces the
 * app's layout whole.
 *
 * Controlled like the panes beside it: `value` is the page's draft or else what is on
 * the project, and undefined is "uses the app's".
 */
import { BUILTIN_SIDEBAR_LAYOUT, type SidebarLayout } from "@dispatch/shared";
import { useReadOnly } from "../../stores/auth.js";
import { useSettings } from "../../stores/settings.js";
import { openAppSettings } from "../../stores/view.js";
import { SidebarLayoutEditor } from "../settings/sidebar/SidebarLayoutEditor.js";
import { Button } from "../ui/Button.js";
import { ReadOnlyHint } from "../ui/ReadOnly.js";

export function SidebarLayoutPane({
  hasConfigDir,
  value,
  saved,
  onChange,
  disabled,
}: {
  hasConfigDir: boolean;
  value: SidebarLayout | undefined;
  saved: SidebarLayout | undefined;
  onChange: (next: SidebarLayout | undefined) => void;
  disabled?: boolean;
}) {
  const app = useSettings((s) => s.app.sidebar);
  const readOnly = useReadOnly();
  const off = disabled || readOnly;
  return (
    <div className="space-y-3">
      {readOnly && <ReadOnlyHint className="rounded-md border border-line-soft bg-inset px-3 py-2" />}
      {!hasConfigDir && (
        <p className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs leading-snug text-secondary">
          This project has no config dir, so a layout of its own has nowhere to be written. Create one
          and it&apos;ll land in its <code className="cm-mono !text-2xs">project.yaml</code>.
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-md border border-line bg-panel-2/40 px-3 py-2.5">
        <div className="min-w-0 flex-1 basis-60">
          <p className="text-sm font-medium text-primary">
            {value ? "This project has its own layout" : "This project uses the app's layout"}
          </p>
          <p className="mt-0.5 text-xs leading-snug text-muted">
            {value
              ? "Nothing from the app's layout applies here. It is saved in the project's config, so anyone who shares that config gets it too."
              : "A layout of its own starts as a copy of the app's, and is saved in the project's config: anyone who shares that config gets it too."}
          </p>
        </div>
        {value ? (
          <Button className="pointer-coarse:h-9" disabled={off} onClick={() => onChange(undefined)}>
            Use the app layout
          </Button>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button variant="ghost" className="pointer-coarse:h-9" onClick={() => openAppSettings("sidebar")}>
              App layout
            </Button>
            <Button className="pointer-coarse:h-9" disabled={off || !hasConfigDir} onClick={() => onChange(app ?? BUILTIN_SIDEBAR_LAYOUT)}>
              Customize for this project
            </Button>
          </div>
        )}
      </div>
      {value && (
        <SidebarLayoutEditor
          value={value}
          saved={saved}
          // The built-in layout is written out here, unlike in the app settings: with
          // nothing in the project, the app's would apply.
          onChange={(next) => onChange(next ?? BUILTIN_SIDEBAR_LAYOUT)}
          onReset={() => onChange(BUILTIN_SIDEBAR_LAYOUT)}
          disabled={disabled || !hasConfigDir}
        />
      )}
    </div>
  );
}
