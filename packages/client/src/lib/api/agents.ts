/** What a chat runs as: personas, agents, modes, and the providers, models and accounts behind them. */
import type {
  Persona,
  Chat,
  AgentConfig,
  AgentConfigInput,
  ModeCatalogEntry,
  ModeConfig,
  ModeEdit,
  ModelOption,
  HarnessKind,
  Effort,
  ProviderDescriptor,
  Subscription,
  SubscriptionStatus,
  AccountLoginFlow,
} from "@dispatch/shared";
import {
  providerIds,
  registerProvider,
  unregisterProvider,
  AgentConfigSchema,
  ChatSchema,
  ModeConfigSchema,
  ModelOptionSchema,
  PersonaSchema,
} from "@dispatch/shared";
import { get, post, put, del, qs, route } from "./http.js";

export interface HarnessInfo {
  kind: HarnessKind;
  descriptor: ProviderDescriptor;
  runtime: { path?: string; version?: string; source: string; available: boolean };
  /**
   * The default account's last login probe, cached server-side. Absent until
   * one has run; only `checked && !loggedIn` reads as "not logged in" (#428).
   */
  login?: { checked: boolean; loggedIn: boolean; notRequired?: boolean };
  capabilities: {
    efforts: Effort[];
    compaction: boolean;
    fork: boolean;
    questions: boolean;
    liveModelSwitch: boolean;
    livePermissionSwitch: boolean;
    [key: string]: unknown;
  };
}

export const personas = {
  list: (projectId: string) => get<Persona[]>(
    route`/api/projects/${encodeURIComponent(projectId)}/personas`,
    PersonaSchema.array(),
  ),
  select: (chatId: string, personaId: string | null) => put<Chat>(
    route`/api/chats/${encodeURIComponent(chatId)}/persona`,
    { personaId },
    ChatSchema,
  ),
};

/* agents + modes */
export const agents = {
  list: () => get<AgentConfig[]>("/api/agents", AgentConfigSchema.array()),
  create: (body: Partial<AgentConfigInput>) => post<AgentConfig>("/api/agents", body, AgentConfigSchema),
  update: (id: string, body: Partial<AgentConfigInput>) =>
    put<AgentConfig>(route`/api/agents/${id}`, body, AgentConfigSchema),
  remove: (id: string) => del<void>(`/api/agents/${id}`),
};

export const modes = {
  list: () => get<ModeConfig[]>("/api/modes", ModeConfigSchema.array()),
  /** Every definition of every mode and where it lives, for Settings → Permissions. `list` merges them. */
  catalog: () => get<ModeCatalogEntry[]>("/api/mode-catalog"),
  create: (mode: Omit<ModeConfig, "id" | "scope">) =>
    post<ModeConfig>("/api/modes", { ...mode, scope: mode.projectId ? "project" : "global" }, ModeConfigSchema),
  /**
   * Takes a patch and not a mode: an absent field is unchanged and `null` clears
   * it, so a caller can't empty a list by not knowing about it.
   */
  update: (id: string, edit: ModeEdit, projectId?: string) =>
    put<ModeConfig>(route`/api/modes/${encodeURIComponent(id)}${qs({ project: projectId })}`, edit, ModeConfigSchema),
  remove: (id: string, projectId?: string) =>
    del<void>(`/api/modes/${encodeURIComponent(id)}${qs({ project: projectId })}`),
};

/* a provider's session models (live from its runtime, or its static seed) */
export const models = {
  /** Required: there is no default provider whose list an absent one means. */
  list: (harness: HarnessKind) =>
    get<ModelOption[]>(`/api/models?harness=${encodeURIComponent(harness)}`, ModelOptionSchema.array()),
  /** Each model's context window as the runtime reports it; absent = unknown. */
  contextWindows: (harness: HarnessKind) =>
    get<Record<string, number>>(
      `/api/models/context-windows?harness=${encodeURIComponent(harness)}`,
    ),
};

export const harnesses = {
  /**
   * Every runtime the server drives. Registers each descriptor as it lands,
   * so `providerFor` can name a provider this bundle was not compiled with —
   * every caller of this route refreshes the catalogue, none has to remember.
   */
  list: async () => {
    const list = await get<HarnessInfo[]>("/api/harnesses");
    for (const h of list) registerProvider(h.descriptor);
    // And FORGET what the server stopped listing. Registering alone meant a
    // provider whose plugin was switched off stayed in every picker for the
    // life of the tab, and the built-in Claude descriptor compiled into this
    // bundle was offered on a server that had no Claude at all (#426).
    const listed = new Set(list.map((h) => h.kind));
    for (const id of providerIds()) if (!listed.has(id)) unregisterProvider(id);
    return list;
  },
};

/* login accounts, several per provider — see shared subscriptions.ts */
export const subscriptions = {
  /** Every account in effect, implicit ones included, with login presence. */
  list: () => get<SubscriptionStatus[]>("/api/subscriptions"),
  /** Replace the stored list; answers with the new statuses. */
  save: (subscriptions: Subscription[]) =>
    put<SubscriptionStatus[]>("/api/subscriptions", { subscriptions }),
  /** Start the provider's own sign-in for this account (restarts a running one). */
  startLogin: (id: string) =>
    post<AccountLoginFlow>(`/api/subscriptions/${encodeURIComponent(id)}/login`),
  /** That sign-in's progress; `flow` is null when none ran recently. */
  login: (id: string) =>
    get<{ flow: AccountLoginFlow | null }>(`/api/subscriptions/${encodeURIComponent(id)}/login`),
  /** Relay a code pasted from the sign-in page to the CLI. */
  submitLoginCode: (id: string, code: string) =>
    post<AccountLoginFlow>(`/api/subscriptions/${encodeURIComponent(id)}/login/code`, { code }),
  cancelLogin: (id: string) => del<{ ok: true }>(`/api/subscriptions/${encodeURIComponent(id)}/login`),
};
