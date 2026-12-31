/** The app's sidebar layout, which every project without one of its own uses. */
import { useMemo } from "react";
import { useAppSettingsDraft } from "../../../stores/settingsDraft.js";
import { useProjects } from "../../../stores/projects.js";
import { useView } from "../../../stores/view.js";
import { Button } from "../../ui/Button.js";
import { SidebarLayoutEditor } from "../sidebar/SidebarLayoutEditor.js";
import { custom, group, type SectionSettings } from "../schema/types.js";

function AppSidebarLayout() {
  const draft = useAppSettingsDraft((s) => s.draft);
  const saved = useAppSettingsDraft((s) => s.saved?.sidebar);
  const patch = useAppSettingsDraft((s) => s.patch);
  const projects = useProjects((s) => s.projects);
  const own = useMemo(() => projects.filter((p) => p.sidebar), [projects]);
  if (!draft) return <span className="text-xs text-faint">Loading…</span>;
  return (
    <div className="space-y-3">
      {/* Named here, or a change that saves and alters nothing in the project you
          are looking at has no explanation. */}
      {own.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-warn-line bg-warn-ghost px-2.5 py-2 text-xs text-secondary">
          {own.length === 1 ? "One project has its own layout and does not use this one:" : `${own.length} projects have their own layout and do not use this one:`}
          {own.map((p) => (
            <Button key={p.id} variant="ghost" onClick={() => openProjectLayout(p.id)}>
              {p.name}
            </Button>
          ))}
        </div>
      )}
      <SidebarLayoutEditor
        value={draft.sidebar}
        saved={saved}
        onChange={(sidebar) => patch({ sidebar })}
        onReset={() => patch({ sidebar: undefined })}
      />
    </div>
  );
}

function openProjectLayout(projectId: string): void {
  useProjects.getState().setActiveProject(projectId);
  useView.getState().setProjectSection("sidebar");
  useView.getState().setView("project-settings");
}

export const sidebarSettings = (): SectionSettings => ({
  section: "sidebar",
  groups: [
    group(undefined, [
      custom({
        id: "sidebar.layout",
        label: "Sidebar layout",
        description: "Which groups the sidebar has, what is in each, and which one is open at the start.",
        keywords: "group groups controls apps chats order reorder move hide show rename default open last opened customize more sheet phone navigation menu",
        layout: "bare",
        Component: AppSidebarLayout,
      }),
    ]),
  ],
});
