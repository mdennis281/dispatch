/** What the plugin host asks a plugin, and tells it, around taking it down. */

/** Why a plugin is going down. */
export type PluginShutdownReason =
  /**
   * It starts again in seconds: Settings → System → Restart, where the whole process
   * does, or an update of this plugin or of one it depends on, where only it does.
   */
  | "restart"
  /** The server is stopping (Stop, Ctrl-C, the desktop shell closing) with no restart promised. */
  | "stop"
  /** The owner switched the plugin off. Keep what you made; it will be wanted again when it is switched back on. */
  | "disable"
  /** The plugin is being uninstalled. Destroy everything it made — nothing will ever reconcile it again. */
  | "uninstall";

/** The optional hook of a plugin's module that says what it is busy with. */
export interface PluginUseReport {
  /**
   * What would be cut short or lost if the plugin were restarted right now, and that
   * the host cannot see: a shell it runs itself, an upload, a job. Asked before an
   * update is applied. An empty list says "nothing, go ahead": an update of a plugin
   * without this hook is never applied unless the owner asks for it.
   *
   * No need to name what the host sees: chats on a provider or a terminal backend it
   * registered, and calls of its tools. Answer from memory; there are 2 seconds.
   */
  inUse?(): PluginUse[] | Promise<PluginUse[]>;
}

/** One thing a plugin is busy with. */
export interface PluginUse {
  /** In a few words, for the owner: "2 open shells". */
  what: string;
  /** The chat it is for. That chat is halted for the update if it is working, and continued after it. */
  chatId?: string;
}
