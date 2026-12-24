/**
 * The human's side of the secret and SSH key tools: the cards that ask for one,
 * and what the agent is told afterwards. A value never passes through here.
 */
import {
  EMPTY_REFRESH_REPORT,
  SECRET_ANSWERS,
  type SecretRequestPayload,
  type SecretScope,
  type SshKeyRequestPayload,
} from "@dispatch/shared";
import type { Store } from "../../store/index.js";
import type {
  ManagerMcpSecrets,
  ManagerSecretDeleteResult,
  ManagerSecretRequestResult,
} from "../mcp/manager-mcp.js";
import type { SecretRefresher } from "../secret-refresh.js";
import type { SecretKey, SecretsService } from "../secrets.js";
import type { SshKeyQuestion } from "../ssh-keys/service.js";
import type { PermissionResult } from "./cards.js";
import type { LiveSession } from "./live-session.js";
import type { BrokerProjectConfig } from "./options.js";

export interface SecretCardsDeps {
  store: Pick<Store, "projectOrNull">;
  secrets: Pick<SecretsService, "get" | "delete" | "list"> | undefined;
  secretRefresher: (() => Pick<SecretRefresher, "lastReport" | "refresh"> | undefined) | undefined;
  projectConfig: Pick<BrokerProjectConfig, "secretReferences"> | undefined;
  /** The live sessions, looked up by id. */
  sessions: { get(chatId: string): LiveSession | undefined };
  /** Raise a card on a session and wait for its answer. */
  raiseCard: (
    session: LiveSession,
    toolName: string,
    input: Record<string, unknown>,
    opts: { displayName: string; signal?: AbortSignal },
  ) => Promise<PermissionResult>;
  /** Put a yes-or-no in front of the human. */
  requestApproval: (
    chatId: string,
    opts: { toolName: string; title: string; description?: string; input?: Record<string, unknown> },
  ) => Promise<{ approved: boolean; message?: string }>;
}

export class SecretCards {
  private readonly store: SecretCardsDeps["store"];
  private readonly secrets: SecretCardsDeps["secrets"];
  private readonly secretRefresher: SecretCardsDeps["secretRefresher"];
  private readonly projectConfig: SecretCardsDeps["projectConfig"];
  private readonly sessions: SecretCardsDeps["sessions"];
  private readonly raiseCard: SecretCardsDeps["raiseCard"];
  private readonly requestApproval: SecretCardsDeps["requestApproval"];

  constructor(deps: SecretCardsDeps) {
    this.store = deps.store;
    this.secrets = deps.secrets;
    this.secretRefresher = deps.secretRefresher;
    this.projectConfig = deps.projectConfig;
    this.sessions = deps.sessions;
    this.raiseCard = deps.raiseCard;
    this.requestApproval = deps.requestApproval;
  }

  /**
   * Raise an SSH key grant card and wait. The flow (lookup, already-granted,
   * recording the grant) lives in SshKeysService; this is only the card.
   */
  async askSshKey(
    chatId: string,
    payload: SshKeyRequestPayload,
    question: SshKeyQuestion,
    signal?: AbortSignal,
  ): Promise<{ answer: string } | { answer: null; message?: string }> {
    const session = this.sessions.get(chatId);
    if (!session) return { answer: null, message: "No live session is available to ask through." };
    const result = await this.raiseCard(
      session,
      "AskUserQuestion",
      { questions: [question], sshKey: payload },
      { displayName: "SSH key", signal },
    );
    if (result.behavior !== "allow") return { answer: null, ...(result.message ? { message: result.message } : {}) };
    // One question, so its one answer — not a lookup by (trimmed) question text.
    const raw = result.updatedInput?.answers as Record<string, unknown> | undefined;
    const answer = Object.values(raw ?? {}).find((v): v is string => typeof v === "string");
    return answer ? { answer } : { answer: null, message: "The card was answered without a choice." };
  }

  /**
   * Put a secret card in front of the human — the broker half of
   * `mcp__dispatch-secrets__secret_request`.
   *
   * A QUESTION card with a `secret` payload, like the review card, so it inherits
   * the Attention Queue, notifications and restore-on-reload. The value does NOT
   * ride the answer: the card PUTs it to `/api/secrets` and answers with a bare
   * "Saved". So "Saved" alone proves nothing — an older client's plain question
   * card can press it having sent no value — and the store's own timestamp is
   * what decides whether anything was saved.
   */
  async requestSecret(
    chatId: string,
    input: { name: string; scope: SecretScope; why: string },
    signal?: AbortSignal,
  ): Promise<ManagerSecretRequestResult> {
    const session = this.sessions.get(chatId);
    const secrets = this.secrets;
    if (!session) return { status: "unavailable", message: "No live session is available to ask through." };
    if (!secrets) return { status: "unavailable", message: "The secret store isn't available." };
    if (input.scope === "project" && !session.projectId) {
      return { status: "unavailable", message: "This chat has no project; use scope 'global'." };
    }
    const key: SecretKey =
      input.scope === "project"
        ? { name: input.name, scope: "project", projectId: session.projectId }
        : { name: input.name, scope: "global" };
    const existing = await secrets.get(key);
    const project = session.projectId ? await this.store.projectOrNull(session.projectId) : null;
    const payload: SecretRequestPayload = {
      name: key.name,
      scope: key.scope,
      ...(key.projectId ? { projectId: key.projectId } : {}),
      ...(project?.name ? { projectName: project.name } : {}),
      why: input.why,
      exists: Boolean(existing),
      requestedAt: Date.now(),
    };
    const result = await this.raiseCard(
      session,
      "AskUserQuestion",
      {
        questions: [
          {
            header: "Secret",
            question: `${existing ? "Replace" : "Provide"} ${key.name}: ${input.why}`,
            multiSelect: false,
            options: [
              { label: SECRET_ANSWERS.saved, description: "Stored in Settings → Secrets." },
              { label: SECRET_ANSWERS.skip, description: "Don't provide it." },
            ],
          },
        ],
        secret: payload,
      },
      { displayName: "Secret", signal },
    );
    const after = await secrets.get(key);
    const saved = Boolean(after && after.updatedAt >= payload.requestedAt);
    if (!saved) {
      return {
        status: "skipped",
        ...(result.behavior !== "allow" && result.message ? { message: result.message } : {}),
      };
    }
    const refresh =
      this.secretRefresher?.()?.lastReport(key) ??
      (await this.secretRefresher?.()?.refresh([key])) ??
      EMPTY_REFRESH_REPORT;
    return { status: "saved", name: key.name, scope: key.scope, replaced: Boolean(existing), refresh };
  }

  /** `secret_delete`: confirm on a card, delete, refresh what referenced it. */
  async deleteSecret(
    chatId: string,
    input: { name: string; scope: SecretScope },
  ): Promise<ManagerSecretDeleteResult> {
    const session = this.sessions.get(chatId);
    const secrets = this.secrets;
    if (!session || !secrets) return { status: "declined", message: "no live session or secret store" };
    const key: SecretKey =
      input.scope === "project"
        ? { name: input.name, scope: "project", projectId: session.projectId }
        : { name: input.name, scope: "global" };
    if (!(await secrets.get(key))) return { status: "not_found" };
    const { approved, message } = await this.requestApproval(chatId, {
      toolName: "secret_delete",
      title: `Delete the ${key.scope} secret ${key.name}?`,
      description: "Anything referencing it is refreshed and sees an empty value.",
      input: { name: key.name, scope: key.scope },
    });
    if (!approved) return { status: "declined", message };
    await secrets.delete(key);
    const refresh = (await this.secretRefresher?.()?.refresh([key])) ?? EMPTY_REFRESH_REPORT;
    return { status: "deleted", refresh };
  }

  /** `secret_list`: names, scopes and consumers for this chat's project. */
  async listSecrets(chatId: string): Promise<Awaited<ReturnType<ManagerMcpSecrets["list"]>>> {
    const session = this.sessions.get(chatId);
    const projectId = session?.projectId;
    const rows = (await this.secrets?.list(projectId)) ?? [];
    const refs = projectId ? (this.projectConfig?.secretReferences?.(projectId) ?? {}) : {};
    const secrets = rows.map((r) => ({ ...r, usedBy: refs[r.name] ?? [] }));
    const have = new Set(rows.map((r) => r.name));
    const missing = Object.entries(refs)
      .filter(([name]) => !have.has(name))
      .map(([name, usedBy]) => ({ name, usedBy }));
    return { secrets, missing };
  }
}
