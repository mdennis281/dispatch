/**
 * The sections that manage LISTS of things — accounts, tokens, keys, plugins,
 * skills — or perform actions, rather than holding values.
 *
 * Each is one or more `custom` settings around an existing component, because
 * what they edit is a collection with its own endpoint and its own save (an
 * account list, a token you mint once and never see again), not a field of the
 * settings draft. What the registry buys them is the same as any other
 * setting: a label, a description and keywords that the search can land on,
 * so "passkey" or "ed25519" finds the block that handles it.
 */
import type { ProviderDescriptor } from "@dispatch/shared";
import { AuthSettings } from "../../auth/AuthSettings.js";
import { UpdateBanner } from "../../update/UpdateBanner.js";
import { RestartDispatch } from "../RestartDispatch.js";
import { StopDispatch } from "../StopDispatch.js";
import { AccountsSection } from "../sections/AccountsSection.js";
import { GlobalAuthoredSection } from "../sections/GlobalAuthoredSection.js";
import { TokensBlock } from "../sections/IntegrationsSection.js";
import { OAuthGrantsBlock } from "../sections/OAuthGrantsBlock.js";
import { CheckTool } from "../permissions/CheckTool.js";
import { HowItWorks } from "../permissions/HowItWorks.js";
import { ModesList } from "../permissions/ModesList.js";
import { NeverAskList } from "../permissions/NeverAskList.js";
import { PluginsSection } from "../sections/PluginsSection.js";
import { LogsSection } from "../sections/LogsSection.js";
import { SshKeysSection } from "../sections/SshKeysSection.js";
import { WebhooksBlock } from "../sections/WebhooksBlock.js";
import { custom, group, type SectionSettings } from "../schema/types.js";

export const permissionsSettings = (): SectionSettings => ({
  section: "permissions",
  groups: [
    group(undefined, [
      custom({
        id: "permissions.how",
        label: "What happens when an agent uses a tool",
        description: "Three questions, in this order.",
        keywords: "explain permission permissions blocked ask card order why did it ask",
        viewerEditable: true,
        Component: HowItWorks,
      }),
      custom({
        id: "permissions.check",
        label: "Check a tool",
        description: "Pick a mode and a tool to see what would happen, and which rule decides.",
        keywords: "why did it ask why didn't it ask test permission bash shell mcp blocked refused",
        viewerEditable: true,
        Component: CheckTool,
      }),
      custom({
        id: "permissions.modes",
        label: "Modes",
        description: "A mode controls two things: which tools an agent can use at all, and when it asks you first.",
        keywords:
          "mode permission level plan auto edit bypass yolo don't ask accept edits block blocked disallowed allowed tools only restrict restriction create new delete copy mcp server servers turn off project",
        // To look: the editor locks itself for a viewer, and says why.
        viewerEditable: true,
        Component: ModesList,
      }),
      custom({
        id: "permissions.autoAllowTools",
        label: "Never ask, in every chat",
        description: "Tools that run without a card in any mode that would have asked. What a mode has turned off stays off.",
        keywords: "allow always auto-allow approve prompt bash shell mcp tool permission",
        scope: "instant",
        Component: NeverAskList,
      }),
    ]),
  ],
});

export const accountsSettings = (providers: ProviderDescriptor[]): SectionSettings => ({
  section: "accounts",
  groups: [
    group(undefined, [
      custom({
        id: "accounts.list",
        label: "Provider accounts",
        description: "Logins for each provider, their config directories, and which falls back to which.",
        keywords: `login logins subscription api key account fallback config directory host ${providers.map((p) => p.label).join(" ")}`,
        scope: "instant",
        layout: "bare",
        Component: AccountsSection,
      }),
    ]),
  ],
});

export const authoredSettings = (): SectionSettings => ({
  section: "authored",
  groups: [
    group(undefined, [
      custom({
        id: "authored.items",
        label: "Global skills, personas and instructions",
        description: "Guidance for every project on this machine.",
        keywords: "skill skills persona personas instruction instructions prompt role procedure slash command",
        scope: "instant",
        layout: "bare",
        Component: GlobalAuthoredSection,
      }),
    ]),
  ],
});

export const pluginsSettings = (): SectionSettings => ({
  section: "plugins",
  groups: [
    group(undefined, [
      custom({
        id: "plugins.list",
        label: "Plugins",
        description: "Installed extensions, their settings, and catalogs to add more.",
        keywords: "extensions mods catalog install marketplace update uninstall enable disable",
        scope: "instant",
        layout: "bare",
        Component: PluginsSection,
      }),
    ]),
  ],
});

export const authSettings = (): SectionSettings => ({
  section: "auth",
  groups: [
    group(undefined, [
      custom({
        id: "auth.security",
        label: "Sign-in and access",
        description: "Your password, two-factor and passkeys, signed-in sessions, and who else may sign in.",
        keywords:
          "password passkey webauthn 2fa totp two-factor sessions sign out logout users invite role owner member viewer canonical url rp id network remote lan",
        scope: "instant",
        // A viewer's own sign-in is theirs to change — the server's
        // self-service allowlist (password, 2FA, passkeys, sessions).
        viewerEditable: true,
        layout: "bare",
        Component: AuthSettings,
      }),
    ]),
  ],
});

export const integrationsSettings = (): SectionSettings => ({
  section: "integrations",
  groups: [
    group(undefined, [
      custom({
        id: "integrations.tokens",
        label: "API tokens",
        description: "Tokens for outside tools that call Dispatch, with their scopes and projects.",
        keywords: "api token tokens cli integration scopes expiry revoke trust bearer",
        scope: "instant",
        layout: "bare",
        Component: TokensBlock,
      }),
      custom({
        id: "integrations.oauth",
        label: "Connected apps",
        description: "Apps you authorized through OAuth, and revoking them.",
        keywords: "oauth grants connected apps authorize revoke",
        scope: "instant",
        layout: "bare",
        Component: OAuthGrantsBlock,
      }),
      custom({
        id: "integrations.webhooks",
        label: "Outgoing webhooks",
        description: "Subscriptions Dispatch POSTs events to, signed with a shared secret.",
        keywords: "webhook webhooks subscription events secret signature http post",
        scope: "instant",
        layout: "bare",
        Component: WebhooksBlock,
      }),
    ]),
  ],
});

export const sshKeysSettings = (): SectionSettings => ({
  section: "ssh-keys",
  groups: [
    group(undefined, [
      custom({
        id: "ssh-keys.keys",
        label: "SSH keys",
        description: "Keys agents can ask for, and the chats and projects they're granted to.",
        keywords: "ssh key keys ed25519 rsa deploy git authorized_keys agent ssh-agent grant revoke public private generate import",
        scope: "instant",
        layout: "bare",
        Component: SshKeysSection,
      }),
    ]),
  ],
});

export const updatesSettings = (): SectionSettings => ({
  section: "updates",
  groups: [
    group(undefined, [
      custom({
        id: "updates.channel",
        label: "Release channel and updates",
        description: "Which channel this install follows, and installing updates.",
        keywords: "channel stable unstable prerelease version upgrade release install update",
        scope: "instant",
        layout: "bare",
        Component: UpdateBanner,
      }),
    ]),
  ],
});

export const systemSettings = (): SectionSettings => ({
  section: "system",
  groups: [
    group(undefined, [
      custom({
        id: "system.restart",
        label: "Restart Dispatch",
        description: "Restart the server. Interrupts every running chat.",
        keywords: "restart reboot reload server",
        scope: "instant",
        layout: "bare",
        Component: RestartDispatch,
      }),
      custom({
        id: "system.stop",
        label: "Stop Dispatch",
        description: "Stop the server. Interrupts every running chat.",
        keywords: "stop shutdown quit exit server",
        scope: "instant",
        layout: "bare",
        Component: StopDispatch,
      }),
    ]),
  ],
});

export const logsSettings = (): SectionSettings => ({
  section: "logs",
  groups: [
    group(undefined, [
      custom({
        id: "logs.viewer",
        label: "Server log",
        description: "Read and search the server log, follow it live, and raise its level for a while.",
        keywords: "log logs server.log level debug tail follow errors warnings diagnostics scope exec broker",
        scope: "instant",
        layout: "bare",
        Component: LogsSection,
      }),
    ]),
  ],
});
