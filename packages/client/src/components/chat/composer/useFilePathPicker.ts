import { chatRoot, type Chat } from "@dispatch/shared";
import { useFsRoots } from "../../../stores/fsRoots.js";
import { useProjects } from "../../../stores/projects.js";
import { pickPath } from "../../files/filePicker.js";
import { fsToNative } from "../../files/fsMeta.js";

/** Browsing for files whose PATHS go into the message as text. */
export function useFilePathPicker(chat: Chat, insertPaths: (paths: string[]) => void) {
  // Where the file picker opens: this chat's own working directory, so the
  // paths it inserts are paths the agent for THIS chat can open.
  //
  // The project record can be missing for a moment (first hydration, a
  // reconnect), and falling straight through to the picker's default would land
  // you in the server's HOME directory — the one place this is guaranteed not
  // to mean. `chat.worktrees[0]` is the half of `chatRoot` that lives on the
  // chat itself, so a chat with a worktree still opens correctly regardless;
  // only a chat with no worktree AND no loaded project is left to the default.
  const project = useProjects((s) => s.projects.find((p) => p.id === chat.projectId));
  const pickerRoot = project ? chatRoot(chat, project) : chat.worktrees[0];

  /**
   * Browse for files and insert their paths.
   *
   * Opens the explorer's picker AT THIS CHAT'S working directory — its worktree
   * when it has one, else the project checkout (`chatRoot`, shared with the
   * server so the two cannot disagree about where a chat runs). That is the
   * whole point of the surface: the paths it inserts have to be paths the agent
   * for THIS chat can actually open.
   *
   * Multi-select, because `insertPaths` already lays several out one per line
   * and "here are the three files" is the common ask. The picker it replaced
   * could only ever answer with one.
   *
   * Inserted in the SERVER's native separators. Everything crossing the wire is
   * forward-slashed, but what lands in the message becomes shell commands and
   * tool calls on that machine, so it should read like a path from that
   * machine's own file manager — which is what the old picker inserted too.
   */
  const pickAndInsertPaths = async (initialQuery = "") => {
    const picked = await pickPath({
      select: "file",
      multiple: true,
      initialPath: pickerRoot,
      initialQuery,
      title: "Insert file paths",
    });
    if (!picked?.length) return;
    // Read the platform AFTER the await, not from the enclosing render.
    // The fetch that establishes it is kicked off by the picker itself, so at
    // the moment this handler was created the store still held its pre-load
    // default — which inserted `C:/Users/…` instead of `C:\Users\…`.
    const platform = useFsRoots.getState().platform ?? "posix";
    insertPaths(picked.map((p) => fsToNative(p, platform)));
  };

  return pickAndInsertPaths;
}
