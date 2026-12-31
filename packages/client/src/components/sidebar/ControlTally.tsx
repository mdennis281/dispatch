/**
 * A control's live count, wherever the control is listed. `children` draws it, and
 * is not asked to when there is none.
 *
 * A component and not a value, because the count of a plugin's page is a hook the
 * plugin wrote: called in the row, one that throws would take the sidebar with it.
 */
import { Suspense, type ReactNode } from "react";
import type { PluginProjectRef } from "@dispatch/shared";
import type { ControlDef } from "../../lib/controls.js";
import { shownCount, useProjectRef } from "../../plugins/pages.js";
import { PluginSlot } from "../../plugins/PluginSlot.js";

type Draw = (count: number) => ReactNode;

export function ControlTally({ control, children }: { control: ControlDef; children: Draw }) {
  if (control.page?.def.useCount) return <PluginTally page={control.page}>{children}</PluginTally>;
  return control.useCount ? <Tally useCount={control.useCount}>{children}</Tally> : null;
}

function Tally({ useCount, children }: { useCount: () => number | undefined; children: Draw }) {
  const count = useCount();
  return count === undefined ? null : children(count);
}

function PluginTally({ page, children }: { page: NonNullable<ControlDef["page"]>; children: Draw }) {
  const project = useProjectRef();
  if (!project) return null;
  const { def, pluginId, key } = page;
  return (
    <Suspense fallback={null}>
      <PluginSlot
        key={`${key}:${project.id}`}
        pluginId={pluginId}
        slot={`page ${def.id} count`}
        fallback="none"
        render={(project: PluginProjectRef) => {
          const count = shownCount(def.useCount?.(project));
          return count === undefined ? null : children(count);
        }}
        args={[project]}
      />
    </Suspense>
  );
}
