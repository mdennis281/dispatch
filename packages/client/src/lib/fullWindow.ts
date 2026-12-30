import type { AppView } from "../stores/view.js";

/**
 * The views that take the whole window under the top bar, with no sidebar.
 *
 * None of them is about the active project: home is how you choose between
 * projects, setup is how one comes to exist, and app settings apply to all of
 * them. A sidebar of one project's chats beside any of these says otherwise.
 *
 * The ONE definition. The shell reads it to decide whether to draw the sidebar,
 * and the slide reads it to decide what counts as travel. Written twice, a view
 * added to one list only lost its sidebar in a hard cut.
 */
const FULL_WINDOW: ReadonlySet<AppView> = new Set<AppView>(["home", "new-project", "app-settings"]);

export function isFullWindow(view: AppView): boolean {
  return FULL_WINDOW.has(view);
}
