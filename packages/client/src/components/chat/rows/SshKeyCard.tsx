import { useState } from "react";
import { Ban, FolderGit2, KeySquare, MessageSquare } from "lucide-react";
import { SSH_KEY_ANSWERS, parseSshKeyAnswer, type PermissionRow, type SshKeyRequestPayload } from "@dispatch/shared";
import { RowShell } from "./RowShell.js";
import { Button } from "../../ui/Button.js";
import { Chip, type Tone } from "../../ui/Chip.js";
import { cn } from "../../../lib/cn.js";
import { actions } from "../../../lib/actions.js";
import { useChats } from "../../../stores/chats.js";
import { attentionCardId } from "../../attention/focus.js";
import { rowHarnessLabel } from "../../../lib/harness.js";
import { useAuth } from "../../../stores/auth.js";

export interface SshKeyCardProps {
  row: PermissionRow;
  sshKey: SshKeyRequestPayload;
}

/**
 * An `ssh_key_request` card: let this chat use one of the app's SSH keys —
 * for this chat, for the whole project, or not at all. An `ssh_key_create`
 * card is the same three answers for a key that doesn't exist yet.
 *
 * Three buttons and no notes box. The plain question card this replaces
 * offered free text too, which the server reads as a denial (a grant is never
 * inferred from prose) — a field that looks like it could say "yes" but
 * can't is worse than no field.
 */
export function SshKeyCard({ row, sshKey }: SshKeyCardProps) {
  const live = row.decision === "pending";
  const provider = rowHarnessLabel(row.harness, useChats((s) => s.byId[row.chatId]?.harness));
  const [sent, setSent] = useState(false);
  // The server refuses a non-owner's grant (SessionBroker.answerRefusal);
  // say so here instead of offering buttons that can only error.
  const authOn = useAuth((s) => s.status?.enabled === true);
  const isOwner = useAuth((s) => s.user?.owner === true);
  const canGrant = !authOn || isOwner;

  const decision = row.decision === "allow" ? parseSshKeyAnswer(row.message ?? "").decision : "deny";
  const answer = (label: string) => {
    if (!live || sent) return;
    setSent(true);
    actions.answerQuestion(row.chatId, row.requestId, { optionId: label, answer: label });
  };

  const project = sshKey.projectName ?? "this project";
  // ssh_key_create: the key is generated only if this is approved, so there's
  // no fingerprint to show yet, and "granted" also means "made".
  const create = sshKey.create === true;
  const done = create ? "created" : "granted";
  const chip: { text: string; tone: Tone } = live
    ? { text: sent ? "sending…" : create ? "wants a new key" : "wants a key", tone: sent ? "muted" : "accent" }
    : decision === "project"
      ? { text: `${done} · project`, tone: "success" }
      : decision === "chat"
        ? { text: `${done} · chat`, tone: "success" }
        : { text: "denied", tone: "muted" };

  return (
    <RowShell
      gutter={
        <span
          className={cn(
            "flex size-6 items-center justify-center rounded-md ring-1 [&_svg]:size-3.5",
            live ? "bg-accent-ghost text-accent-hi ring-accent-line" : "bg-panel-2 text-muted ring-line",
          )}
        >
          <KeySquare />
        </span>
      }
    >
      <div
        id={attentionCardId(row.requestId)}
        className={cn(
          "overflow-hidden rounded-md border",
          live ? "border-accent-line bg-accent-ghost/20 cm-raise" : "border-line bg-panel-2/50",
        )}
      >
        <div className="flex items-start gap-2 px-3 py-2">
          <div className="min-w-0 flex-1">
            <p className="text-xs text-muted">
              {provider} {create ? (live ? "wants to create" : "asked to create") : live ? "wants to use" : "asked to use"}{" "}
              {create ? "a new SSH key" : "an SSH key"}
            </p>
            <p className="break-words text-base font-semibold text-primary">{sshKey.keyName}</p>
            <p className="cm-mono break-all text-2xs text-faint">
              {create
                ? `${sshKey.type} · ${live ? "generated in Dispatch if you allow it" : "new key"}`
                : `${sshKey.type} · ${sshKey.fingerprint}`}
            </p>
          </div>
          <Chip tone={chip.tone} className="mt-0.5 shrink-0">
            {chip.text}
          </Chip>
        </div>

        <div className="border-t border-line-soft px-3 py-2.5">
          <p className="whitespace-pre-wrap break-words text-base leading-relaxed text-secondary">{sshKey.reason}</p>
        </div>

        {live ? (
          <div className="flex flex-col gap-2 border-t border-line-soft bg-inset/60 px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                size="md"
                leftIcon={<MessageSquare />}
                disabled={sent || !canGrant}
                onClick={() => answer(SSH_KEY_ANSWERS.chat)}
              >
                This chat
              </Button>
              <Button
                variant="default"
                size="md"
                leftIcon={<FolderGit2 />}
                disabled={sent || !canGrant}
                onClick={() => answer(SSH_KEY_ANSWERS.project)}
              >
                All of {project}
              </Button>
              <Button variant="default" size="md" leftIcon={<Ban />} disabled={sent} onClick={() => answer(SSH_KEY_ANSWERS.deny)}>
                Deny
              </Button>
            </div>
            {!canGrant && <p className="text-xs text-muted">Only the owner can grant an SSH key. You can deny it.</p>}
            <p className="text-2xs leading-snug text-faint">
              The agent signs with the key through its shells' SSH_AUTH_SOCK and never sees it. A project grant lasts
              until you revoke it in Settings → SSH keys; a chat grant ends with the chat. Chats all run as your user,
              so this scopes a cooperating agent — it isn't a wall against one working around it.
            </p>
          </div>
        ) : (
          <div className="border-t border-line-soft px-3 py-2">
            <p className="text-xs text-muted">
              {decision === "project"
                ? `${create ? "Created and granted" : "Granted"} to every chat in ${project}.`
                : decision === "chat"
                  ? `${create ? "Created and granted" : "Granted"} to this chat.`
                  : (row.message && row.decision !== "allow" ? row.message : create ? "Denied. No key was created." : "Denied.")}
            </p>
          </div>
        )}
      </div>
    </RowShell>
  );
}
