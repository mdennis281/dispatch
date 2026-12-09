/**
 * The shell's own shortcuts: the global actions no single component owns.
 *
 * The palette and the chat's find bar register theirs where they live, because
 * they only mean something while that component is mounted. These four mean
 * something from anywhere, so the shell — mounted exactly once — owns them, and
 * installs the window listener that dispatches all of them (`stores/keybinds`).
 */
import { realProjects } from "@dispatch/shared";
import { useGlobalKeybinds, useKeybindHandler } from "../../stores/keybinds.js";
import { useProjects } from "../../stores/projects.js";
import { createChatAndFocus } from "../../stores/pendingChat.js";
import { openAppSettings, openProjectSettings } from "../../stores/view.js";

/**
 * The project a project-scoped shortcut acts on, or `null` — the homepage and
 * the global chat have no project, and the key must then do nothing rather than
 * act on whichever project happened to be focused last.
 */
function activeRealProjectId(): string | null {
  const { projects, activeProjectId } = useProjects.getState();
  return realProjects(projects).some((p) => p.id === activeProjectId) ? activeProjectId : null;
}

export function useAppKeybinds(): void {
  useGlobalKeybinds();

  useKeybindHandler("chat.new", () => {
    const projectId = activeRealProjectId();
    if (!projectId) return false;
    // Project only, no effort/mode/model — same as the palette and the sidebar:
    // a value pinned here would shadow the project's and the app's defaults.
    createChatAndFocus({ projectId });
  });
  useKeybindHandler("settings.app", () => openAppSettings());
  useKeybindHandler("settings.project", () => {
    if (!activeRealProjectId()) return false;
    openProjectSettings();
  });
  useKeybindHandler("settings.keybinds", () => openAppSettings("keybinds"));
}
