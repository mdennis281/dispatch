/**
 * SSH KEYS — app-level identities an agent can be granted, and the contract
 * between the `ssh_key_*` tools, the approval card and Settings → SSH keys.
 *
 * Keys live once, for the whole app (`<config>/ssh-keys.json`, shared by the
 * stable and dev instances like the secret store). A key is USED, never read:
 * each consumer gets an ssh-agent served by Dispatch that lists and signs with
 * the keys granted to it, and nothing more. So a grant is the whole
 * permission model:
 *
 *   - `project` — every chat in the project AND every sub-app it launches
 *                 (`run_subapp`, the sidebar's Run), until revoked in Settings.
 *   - `chat`    — this chat only; removed when the chat is deleted. Never
 *                 reaches a sub-app, even one that chat launched: a sub-app
 *                 belongs to the project and outlives the turn that started it.
 *   - plugin    — one installed plugin that declares the `ssh` capability,
 *                 through `ctx.ssh`; made in Settings only, removed when the
 *                 plugin is uninstalled. Kept apart from the other two
 *                 ({@link SshKeyPluginGrant}) — see store.ts for why.
 *
 * Only the OWNER can approve a grant — on the card exactly as in Settings —
 * and no remote caller (integration token, plugin) can approve one at all;
 * see `SessionBroker.answerRefusal`.
 *
 * The approval card rides the QUESTION channel like the secret and takeover
 * cards (an `AskUserQuestion` permission with an `sshKey` payload beside its
 * `questions`), so it gets the Attention Queue, notifier, restore-on-reload
 * and teardown-denies-pending for free. An older client renders it as a plain
 * three-option question, which still answers correctly — the labels below are
 * the answers.
 */
import * as z from "zod";
import { QUESTION_NOTES_SEPARATOR } from "./human-review.js";
import { PLUGIN_ID_PATTERN } from "./plugin-manifest.js";

export const SSH_KEY_NAME_MAX = 64;
/** Cap on the agent's reason — read in the card and an Attention Queue row, often on a phone. */
export const SSH_KEY_REASON_MAX = 300;
/** A pasted private key; an RSA-8192 PEM is ~6.5 KB, so this is generous. */
export const SSH_PRIVATE_KEY_MAX = 32 * 1024;

export const SshKeyNameSchema = z
  .string()
  .trim()
  .min(1, "Give the key a name.")
  .max(SSH_KEY_NAME_MAX)
  .regex(/^[^\r\n\t]+$/, "One line, please.");

export const SSH_KEY_TYPES = [
  "ssh-ed25519",
  "ssh-rsa",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
] as const;

export const SshKeySummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.enum(SSH_KEY_TYPES),
  /** `SHA256:…`, as `ssh-keygen -l` prints it. */
  fingerprint: z.string(),
  /** The `authorized_keys` line. */
  publicKey: z.string(),
  comment: z.string().optional(),
  source: z.enum(["generated", "imported"]),
  createdAt: z.number(),
  /** Last signature the agent handed out with it, by any chat (approximate: recorded at most once a minute). */
  lastUsedAt: z.number().optional(),
});
export type SshKeySummary = z.infer<typeof SshKeySummarySchema>;

export const SSH_GRANT_SCOPES = ["chat", "project"] as const;
export type SshGrantScope = (typeof SSH_GRANT_SCOPES)[number];

export const SshKeyGrantSchema = z.object({
  id: z.string(),
  keyId: z.string(),
  scope: z.enum(SSH_GRANT_SCOPES),
  projectId: z.string(),
  /** Set exactly when `scope` is `chat`. */
  chatId: z.string().optional(),
  grantedAt: z.number(),
  /** An approval card the agent raised, or a human adding it in Settings. */
  via: z.enum(["approval", "settings"]),
  /** The agent's reason on the card, kept so Settings can say why it was asked for. */
  reason: z.string().optional(),
});
export type SshKeyGrant = z.infer<typeof SshKeyGrantSchema>;

/**
 * A key handed to one plugin (`ctx.ssh`). Its own type and its own file, not a
 * third `scope` on {@link SshKeyGrant}: the stable and dev instances share the
 * store, and an older host parses every grant with the two-scope schema — a
 * plugin grant in `ssh-keys.json` would make it reject the whole file (every
 * key gone) or, rewritten from its parse, silently drop the grant.
 */
export const SshKeyPluginGrantSchema = z.object({
  id: z.string(),
  keyId: z.string(),
  pluginId: z.string().regex(PLUGIN_ID_PATTERN),
  grantedAt: z.number(),
  /** Only ever made by hand: a plugin has no card to ask on. */
  via: z.literal("settings"),
});
export type SshKeyPluginGrant = z.infer<typeof SshKeyPluginGrantSchema>;

/**
 * Where the plugin grants are, in the config root. Named here for `dispatch plugin`, which
 * revokes a plugin's when it removes it, with no app to ask.
 */
export const SSH_KEY_PLUGIN_GRANTS_FILE = "ssh-key-plugin-grants.json";
export const SshKeyPluginGrantsFileSchema = z.object({ version: z.literal(1), grants: z.array(SshKeyPluginGrantSchema) });

/** An installed plugin as Settings → SSH keys lists it, beside `GET /api/ssh-keys`'s keys. */
export interface SshKeyPluginOption {
  id: string;
  name: string;
  /** It is granted the `ssh` capability — only then can a key be handed to it. */
  canUse: boolean;
  /** Running now; a grant to one that isn't applies the next time it starts. */
  active: boolean;
}

/** `GET /api/ssh-keys`. */
export interface SshKeysListing {
  keys: SshKeySummary[];
  grants: SshKeyGrant[];
  /** Grants to plugins. Optional only so a listing from an older server still reads. */
  pluginGrants?: SshKeyPluginGrant[];
}

/** `POST /api/ssh-keys`. */
export const SshKeyCreateSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("generate"), name: SshKeyNameSchema, comment: z.string().max(200).optional() }),
  z.object({
    mode: z.literal("import"),
    name: SshKeyNameSchema,
    privateKey: z.string().min(1).max(SSH_PRIVATE_KEY_MAX),
    passphrase: z.string().max(1024).optional(),
  }),
]);
export type SshKeyCreate = z.infer<typeof SshKeyCreateSchema>;

/** `PATCH /api/ssh-keys/:id`. */
export const SshKeyRenameSchema = z.object({ name: SshKeyNameSchema });

/** `POST /api/ssh-keys/:id/grants` — a project or plugin grant made by hand in Settings. */
export const SshKeyGrantCreateSchema = z.union([
  z.object({ projectId: z.string().min(1) }).strict(),
  z.object({ pluginId: z.string().min(1) }).strict(),
], { error: "Name a projectId or a pluginId." });
export type SshKeyGrantCreate = z.infer<typeof SshKeyGrantCreateSchema>;

/** The option label each decision travels as. Both sides spell it from here. */
export const SSH_KEY_ANSWERS = {
  chat: "Allow for this chat",
  project: "Allow for this project",
  deny: "Deny",
} as const;
export type SshKeyDecision = keyof typeof SSH_KEY_ANSWERS;

/** The `sshKey` payload riding an approval card's input. */
export const SshKeyRequestPayloadSchema = z.object({
  /** Empty on a {@link SshKeyRequestPayload.create} card: there is no key yet. */
  keyId: z.string(),
  keyName: z.string(),
  /** Empty on a create card, for the same reason. */
  fingerprint: z.string(),
  type: z.enum(SSH_KEY_TYPES),
  reason: z.string().min(1).max(SSH_KEY_REASON_MAX),
  projectId: z.string(),
  projectName: z.string().optional(),
  /**
   * `ssh_key_create`: approving GENERATES the key (as `type`) and grants it in
   * one step; denying leaves nothing behind. The key is made only after the
   * answer, not before, so a card dismissed by a restart can't strand an
   * ungranted key in the store. An older client ignores the flag and shows a
   * plain grant card for `keyName`, whose answers still mean the same thing.
   */
  create: z.boolean().optional(),
});
export type SshKeyRequestPayload = z.infer<typeof SshKeyRequestPayloadSchema>;

/**
 * The SSH key payload on a permission row's input, or null for any other card.
 * Parsed, not cast: rows are re-read from disk for the life of the chat.
 */
export function readSshKeyRequest(input: Record<string, unknown>): SshKeyRequestPayload | null {
  const parsed = SshKeyRequestPayloadSchema.safeParse(input.sshKey);
  return parsed.success ? parsed.data : null;
}

/**
 * The decision inside an answer string. Anything that is not exactly one of
 * the two ALLOW labels reads as a denial — a free-form answer typed into an
 * older client is a human saying something other than yes, and a credential
 * grant must never be inferred from prose.
 */
export function parseSshKeyAnswer(answer: string | undefined): { decision: SshKeyDecision; note?: string } {
  const text = (answer ?? "").trim();
  const cut = text.indexOf(QUESTION_NOTES_SEPARATOR);
  const label = (cut >= 0 ? text.slice(0, cut) : text).trim();
  const note = cut >= 0 ? text.slice(cut + QUESTION_NOTES_SEPARATOR.length).trim() : "";
  const decision: SshKeyDecision =
    label === SSH_KEY_ANSWERS.chat ? "chat" : label === SSH_KEY_ANSWERS.project ? "project" : "deny";
  const freeform = decision === "deny" && label !== SSH_KEY_ANSWERS.deny && text ? text : note;
  return freeform ? { decision, note: freeform } : { decision };
}
