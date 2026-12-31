/**
 * The app-settings section registry.
 *
 * The old Settings modal was one 480px column with seven unrelated concerns
 * stacked end to end and no way to jump to any of them — "where do I change the
 * update channel" was answered by scrolling. Every entry here carries a `blurb`
 * because at `sm` the rail IS the index page, and a list of seven one-word
 * labels is a menu you have to open all of to read.
 *
 * The union itself lives in stores/view — it's navigation state before it's a
 * list of panes, and the palette addresses it directly.
 */
import type { ComponentType } from "react";
import { useMemo } from "react";
import {
  Bell,
  BookMarked,
  KeyRound,
  KeySquare,
  Keyboard,
  MessageSquare,
  Palette,
  PanelLeft,
  Plug,
  Power,
  Puzzle,
  Archive,
  ShieldCheck,
  ShieldOff,
  ArrowUpCircle,
  HardDrive,
  GitPullRequest,
  Activity,
  Wand2,
  ScrollText,
} from "lucide-react";
import type { AppSettingsSection } from "../../stores/view.js";
import { useSlots, type Registered } from "../../plugins/slots.js";
import type { SettingsSectionDef } from "@dispatch/shared";

export interface AppSectionDef {
  id: AppSettingsSection;
  /** A lucide icon, or any component taking `className` — a plugin's icon is the latter. */
  icon: ComponentType<{ className?: string }>;
  label: string;
  blurb: string;
  /** Shown under the heading in the detail pane. Omitted where the section's
   *  own component already opens with an explanation (auth, updates, system). */
  explainer?: string;
  /** What the command palette matches beyond label + blurb. The settings
   *  page's own search doesn't read this — it matches each setting's own
   *  label, description and keywords (see definitions/). */
  keywords?: string;
}

export const APP_SECTIONS: AppSectionDef[] = [
  {
    id: "appearance",
    icon: Palette,
    label: "Appearance",
    blurb: "Light, dark, or follow the OS",
    explainer:
      "Saved in this browser only, and applies immediately.",
    keywords: "theme light dark mode colour color os system font",
  },
  {
    id: "sidebar",
    icon: PanelLeft,
    label: "Sidebar",
    blurb: "Groups, what is in them, and what is hidden",
    explainer:
      "How the sidebar is arranged, on every device. A project can have a layout of its own instead.",
    keywords: "layout groups controls apps chats order reorder hide show default open more sheet",
  },
  {
    id: "keybinds",
    icon: Keyboard,
    label: "Keyboard",
    blurb: "Which key sends, and every other shortcut",
    explainer:
      "Saved in this browser only, and applies immediately — shortcuts belong to a keyboard, " +
      "so a Mac, a PC and a phone each keep their own. Click a shortcut, then press the keys " +
      "you want.",
    keywords: "keyboard shortcuts hotkeys keys send enter submit bindings",
  },
  {
    id: "chat",
    icon: MessageSquare,
    label: "Chat",
    blurb: "What a new chat starts as",
    explainer:
      "What a new chat starts as. Projects and individual chats can override these.",
    keywords: "default model effort harness provider mode persona new chat claude codex",
  },
  {
    id: "review",
    icon: GitPullRequest,
    label: "Review & shipping",
    blurb: "Reviewer, review rounds, worktree cleanup",
    explainer:
      "Who reviews agents' PRs, for how many rounds, and what is cleaned up after a merge.",
    keywords: "reviewer pr pull request rounds worktree cleanup merge shipping",
  },
  {
    id: "permissions",
    icon: ShieldOff,
    label: "Permissions",
    blurb: "What agents may do, and when they ask",
    explainer:
      "What agents may do on their own, what they ask you about, and what they can't do at all.",
    keywords: "allow tools always allow auto-allow prompt approve bash modes mode level blocked only bypass plan ask why",
  },
  {
    id: "accounts",
    icon: KeyRound,
    label: "Accounts",
    blurb: "Several accounts per provider",
    explainer:
      "Logins for each provider. A chat runs under one, picked from its composer.",
    keywords: "login logins provider subscription api key claude codex account",
  },
  {
    // The id stays `context` (palette, deep links); only the label moved. It was
    // "Context" beside "Agent context", for a page that is mostly concurrency
    // and idle retirement.
    id: "context",
    icon: Activity,
    label: "Sessions",
    blurb: "Concurrency, idle chats, compaction",
    explainer:
      "How many chats run at once, when idle ones stop, and how context is compacted.",
    keywords: "concurrency sessions idle retire compaction compact auto-compact token limits context window",
  },
  {
    id: "retention",
    icon: Archive,
    label: "Retention",
    blurb: "How much history loads, and how long it is kept",
    explainer:
      "How many chats load, and when expired data and idle chats are deleted.",
    keywords: "history delete expire prune chats load archive",
  },
  {
    id: "storage",
    icon: HardDrive,
    label: "Browser storage",
    blurb: "What this browser keeps, and the artifact cache",
    explainer:
      "What this browser stores for Dispatch, including the artifact cache.",
    keywords: "cache artifact browser indexeddb localstorage quota",
  },
  {
    id: "agent-context",
    icon: BookMarked,
    label: "Agent context",
    blurb: "House rules and memory, on every turn",
    explainer:
      "House rules and memory sent with every turn. Each costs tokens; projects can override.",
    keywords: "house rules memory budget tokens prompt",
  },
  {
    id: "authored",
    icon: Wand2,
    label: "Skills & personas",
    blurb: "Global skills, personas and instructions",
    explainer:
      "Guidance for every project on this machine. A project's own copy of the same name wins.",
    keywords: "skill skills persona personas instruction instructions global prompt role procedure slash command",
  },
  {
    id: "notifications",
    icon: Bell,
    label: "Notifications",
    blurb: "Desktop toasts and push webhooks",
    explainer:
      "How Dispatch reaches you when an agent needs you or finishes.",
    keywords: "toast desktop push webhook ntfy alert sound",
  },
  {
    id: "plugins",
    icon: Puzzle,
    label: "Plugins",
    blurb: "Installed extensions, and catalogs to add more",
    explainer:
      "Built-in and installed extensions. Turning one on needs a restart.",
    keywords: "extensions mods catalog install marketplace",
  },
  {
    id: "auth",
    icon: ShieldCheck,
    label: "Authentication",
    blurb: "Who can reach this instance",
    explainer:
      "Who can reach this instance over the network.",
    keywords: "password network remote login token access lan",
  },
  {
    id: "integrations",
    icon: Plug,
    label: "Integrations",
    blurb: "Tokens and webhooks for outside tools",
    explainer:
      "Tokens for tools that call Dispatch, and webhooks it sends. Both apply immediately.",
    keywords: "api tokens webhooks outside tools cli",
  },
  {
    id: "ssh-keys",
    icon: KeySquare,
    label: "SSH keys",
    blurb: "Keys agents can use, and who may",
    explainer:
      "App-wide SSH keys. An agent asks for one on a card and you grant it to that chat or its whole project; " +
      "it then signs through the chat's ssh-agent without ever seeing the key. A project grant also reaches the " +
      "project's sub-apps, and a plugin that declares the ssh capability can be handed a key here. Everything runs " +
      "as your OS user, so grants keep cooperating code to its keys rather than walling off code that tries to get " +
      "around them.",
    keywords:
      "ssh key keys ed25519 rsa deploy git authorized_keys agent ssh-agent grant revoke public private sub-app subapp plugin",
  },
  {
    // UpdateBanner renders nothing on a build run from source, where an update
    // control would be a lie — the explainer is all that page shows there.
    id: "updates",
    icon: ArrowUpCircle,
    label: "Updates",
    blurb: "Channel, version, and installing",
    explainer:
      "Which release channel this install follows, and installing updates.",
    keywords: "channel stable unstable prerelease version upgrade release install",
  },
  {
    id: "system",
    icon: Power,
    label: "System",
    blurb: "Restart or stop the server",
    explainer:
      "Restart or stop the server. Both interrupt every running chat.",
    keywords: "restart stop shutdown server quit",
  },
  {
    id: "logs",
    icon: ScrollText,
    label: "Server log",
    blurb: "What the server recorded, live",
    explainer:
      "The server's own log: failures, background sweeps, sessions starting and ending. Owner only. " +
      "Ids and metadata, never message text or secrets.",
    keywords: "log logs server.log diagnostics debug errors warnings tail level troubleshoot",
  },
];

/** A plugin's section as the rail and the palette see it. Keyed by its namespaced slot key. */
function pluginSectionDef(entry: Registered<SettingsSectionDef>): AppSectionDef {
  return { id: entry.key, icon: entry.def.icon, label: entry.def.label, blurb: entry.def.blurb };
}

/**
 * Every section: the built-ins above, then whatever plugins registered
 * (`host.slots.settingsSection`), in registration order. A hook, because a
 * plugin activates after first paint and the rail has to pick it up.
 */
export function useAppSections(): AppSectionDef[] {
  const plugins = useSlots((s) => s.settingsSections);
  return useMemo(
    () => (plugins.length ? [...APP_SECTIONS, ...plugins.map(pluginSectionDef)] : APP_SECTIONS),
    [plugins],
  );
}
