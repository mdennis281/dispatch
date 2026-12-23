/**
 * SSH KEYS — app-level identities an agent can be granted, and the contract
 * between the `ssh_key_*` tools, the approval card and Settings → SSH keys.
 *
 * Keys live once, for the whole app (`<config>/ssh-keys.json`, shared by the
 * stable and dev instances like the secret store). A key is USED, never read:
 * each chat's shells get an SSH_AUTH_SOCK served by Dispatch that lists and
 * signs with the keys granted to that chat, and nothing more. So a grant is
 * the whole permission model:
 *
 *   - `project` — every chat in the project, until revoked in Settings.
 *   - `chat`    — this chat only; removed when the chat is deleted.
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

/** `GET /api/ssh-keys`. */
export interface SshKeysListing {
  keys: SshKeySummary[];
  grants: SshKeyGrant[];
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

/** `POST /api/ssh-keys/:id/grants` — a project grant made by hand in Settings. */
export const SshKeyGrantCreateSchema = z.object({ projectId: z.string().min(1) });

/** The option label each decision travels as. Both sides spell it from here. */
export const SSH_KEY_ANSWERS = {
  chat: "Allow for this chat",
  project: "Allow for this project",
  deny: "Deny",
} as const;
export type SshKeyDecision = keyof typeof SSH_KEY_ANSWERS;

/** The `sshKey` payload riding an approval card's input. */
export const SshKeyRequestPayloadSchema = z.object({
  keyId: z.string(),
  keyName: z.string(),
  fingerprint: z.string(),
  type: z.enum(SSH_KEY_TYPES),
  reason: z.string().min(1).max(SSH_KEY_REASON_MAX),
  projectId: z.string(),
  projectName: z.string().optional(),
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
