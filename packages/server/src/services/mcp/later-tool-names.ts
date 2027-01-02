/**
 * Names, gates and bindings of the tools about LATER: `chat_wake*` (a message at
 * a set time) and `schedule_*` (a prompt on a cron), and of the later tools
 * `resource_usage`, `stop_processes` and `chat_set_terminal_location`. Kept out of manager-mcp.ts,
 * which spreads each of these into its own total records.
 *
 * No imports, on purpose: see ssh-key-tool-names.ts for the import cycle that
 * made a whole server vanish.
 */
export const LATER_TOOL_WIRE_NAMES = {
  chatWake: "chat_wake",
  chatWakeList: "chat_wake_list",
  chatWakeCancel: "chat_wake_cancel",
  scheduleList: "schedule_list",
  scheduleWrite: "schedule_write",
  scheduleDelete: "schedule_delete",
  resourceUsage: "resource_usage",
  stopProcesses: "stop_processes",
  chatSetTerminalLocation: "chat_set_terminal_location",
} as const;

export const LATER_TOOL_GATES = {
  chat_wake: "wakes",
  chat_wake_list: "wakes",
  chat_wake_cancel: "wakes",
  schedule_list: "schedules",
  schedule_write: "schedules",
  schedule_delete: "schedules",
  resource_usage: "resources",
  stop_processes: "resources",
  chat_set_terminal_location: "messaging",
} as const;

export function laterToolsBound(ctx: {
  wakes?: unknown;
  schedules?: unknown;
  resources?: unknown;
  messaging?: { setTerminalLocation?: unknown };
}) {
  const wakes = Boolean(ctx.wakes);
  const schedules = Boolean(ctx.schedules);
  return {
    chat_wake: wakes,
    chat_wake_list: wakes,
    chat_wake_cancel: wakes,
    schedule_list: schedules,
    schedule_write: schedules,
    schedule_delete: schedules,
    resource_usage: Boolean(ctx.resources),
    stop_processes: Boolean(ctx.resources),
    chat_set_terminal_location: Boolean(ctx.messaging?.setTerminalLocation),
  };
}
