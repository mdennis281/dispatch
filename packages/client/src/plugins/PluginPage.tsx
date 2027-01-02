/**
 * The main area while a plugin's page is open.
 *
 * The host draws the title bar, so that every page of the app has the same one,
 * and the plugin draws under it. Keyed on the project: a page stays open across a
 * switch, and nothing it held about the old project may be shown as the new one's.
 */
import { Suspense } from "react";
import { isGlobalProject } from "@dispatch/shared";
import type { PluginView } from "../stores/view.js";
import { pluginView } from "../stores/view.js";
import { ScrollArea } from "../components/ui/ScrollArea.js";
import { PluginSlot } from "./PluginSlot.js";
import { pageControl, useProjectRef } from "./pages.js";
import { useSlots } from "./slots.js";

export function PluginPage({ view }: { view: PluginView }) {
  const entry = useSlots((s) => s.pages.find((p) => pluginView(p.key) === view));
  const project = useProjectRef();
  // Only while its plugin is being replaced: otherwise `registerPage` leaves a page before
  // it takes it away.
  if (!entry) return <div className="flex min-w-0 flex-1 bg-app" />;
  const { def, pluginId, key } = entry;
  const { icon: Icon, label } = pageControl(entry);
  // The same words the built-in pages have for it (CiView).
  const missing = !project
    ? { title: "No project selected", body: `Pick a project to see its ${label}.` }
    : def.needsRepo && isGlobalProject(project.id)
      ? { title: "No repository here", body: `${label} belongs to a project with a repository. Switch to one to see it.` }
      : null;
  return (
    <div className="flex min-w-0 flex-1 flex-col bg-app">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line bg-surface px-3">
        <Icon className="size-4 shrink-0 text-muted" />
        <h1 className="min-w-0 truncate text-base font-semibold text-primary">{label}</h1>
      </div>
      {missing || !project ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center">
          <Icon className="mb-2 size-6 text-faint" />
          <p className="text-base font-medium text-secondary">{missing?.title}</p>
          <p className="mt-0.5 max-w-sm text-xs text-muted">{missing?.body}</p>
        </div>
      ) : (
        // A column, so that a page can fill it (`flex-1`) as well as be longer than it.
        // Nothing in it shrinks: one that clips its overflow, as a rounded card does,
        // would be squeezed to fit and its end cut off, rather than scrolled to.
        // Keyed here and not on the slot, or the next page would open scrolled to where
        // this one was left.
        <ScrollArea key={`${key}:${project.id}`} className="flex min-h-0 flex-1 flex-col [&>*]:shrink-0">
          {/* Without this, a page that loads a part of itself lazily would hold back
              the whole app's next render rather than its own. */}
          <Suspense fallback={null}>
            <PluginSlot
              pluginId={pluginId}
              slot={`page ${def.id}`}
              fallback="page"
              render={def.render}
              args={[project]}
            />
          </Suspense>
        </ScrollArea>
      )}
    </div>
  );
}
