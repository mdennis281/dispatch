/** SSH keys and the secret store. */
import type {
  SecretDelete,
  SecretPut,
  SecretRefreshReport,
  SecretSummary,
  SshKeyCreate,
  SshKeyGrant,
  SshKeyPluginGrant,
  SshKeyPluginOption,
  SshKeysListing,
  SshKeySummary,
} from "@dispatch/shared";
import { get, post, put, patch, del, qs } from "./http.js";

export const sshKeys = {
  list: () =>
    get<SshKeysListing & { chatTitles: Record<string, string>; plugins?: SshKeyPluginOption[] }>("/api/ssh-keys"),
  create: (body: SshKeyCreate) => post<{ key: SshKeySummary }>("/api/ssh-keys", body),
  rename: (id: string, name: string) => patch<{ key: SshKeySummary }>(`/api/ssh-keys/${encodeURIComponent(id)}`, { name }),
  remove: (id: string) => del<{ deleted: boolean }>(`/api/ssh-keys/${encodeURIComponent(id)}`),
  grantProject: (id: string, projectId: string) =>
    post<{ grant: SshKeyGrant }>(`/api/ssh-keys/${encodeURIComponent(id)}/grants`, { projectId }),
  grantPlugin: (id: string, pluginId: string) =>
    post<{ grant: SshKeyPluginGrant }>(`/api/ssh-keys/${encodeURIComponent(id)}/grants`, { pluginId }),
  revoke: (grantId: string) => del<{ revoked: boolean }>(`/api/ssh-keys/grants/${encodeURIComponent(grantId)}`),
};

/**
 * The secret store (see routes/secrets.ts). Write-only: nothing here returns a
 * value, and there is deliberately no way to ask for one.
 */
export const secrets = {
  list: (projectId?: string) =>
    get<{
      secrets: Array<SecretSummary & { usedBy: string[] }>;
      missing: Array<{ name: string; usedBy: string[] }>;
    }>(`/api/secrets${qs({ projectId })}`),
  put: (body: SecretPut) =>
    put<{ secret: SecretSummary; refresh: SecretRefreshReport }>("/api/secrets", body),
  remove: (body: SecretDelete) =>
    del<{ deleted: boolean; refresh: SecretRefreshReport | null }>("/api/secrets", body),
};
