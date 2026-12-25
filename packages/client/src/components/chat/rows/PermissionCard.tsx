import { useState } from "react";
import { ShieldQuestion, Check, X, ShieldCheck, Pencil } from "lucide-react";
import {
  canRememberAutoAllow,
  readHumanReview,
  readBrowserTakeover,
  readPluginApproval,
  readSecretRequest,
  readSshKeyRequest,
  type PermissionRow,
} from "@dispatch/shared";
import { RowShell } from "./RowShell.js";
import { QuestionCard } from "./QuestionCard.js";
import { ReviewCard } from "./ReviewCard.js";
import { BrowserTakeoverCard } from "./BrowserTakeoverCard.js";
import { SecretCard } from "./SecretCard.js";
import { SshKeyCard } from "./SshKeyCard.js";
import { PlanCard } from "./PlanCard.js";
import { PluginApprovalCard } from "./PluginApprovalCard.js";
import { Button } from "../../ui/Button.js";
import { Chip } from "../../ui/Chip.js";
import { cn } from "../../../lib/cn.js";
import { safeJson } from "../../../lib/format.js";
import { actions } from "../../../lib/actions.js";
import { attentionCardId } from "../../attention/focus.js";
import { useChatPosture } from "../../../lib/chatPosture.js";
import { useChats } from "../../../stores/chats.js";
import { openPermissions } from "../../../stores/permissions.js";
import { rowHarnessLabel } from "../../../lib/harness.js";
import { ReadOnlyDisabled } from "../../ui/ReadOnly.js";

export interface PermissionCardProps {
  row: PermissionRow;
  /**
   * Legacy hook from the transcript. The card now self-dispatches via
   * `actions.answerPermission` (so it can carry an edited input / deny reason /
   * "always allow"); this stays optional for backward compatibility.
   */
  onDecide?: (decision: "allow" | "deny", remember?: boolean) => void;
}

function parseDraft(draft: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(draft);
    return v && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** A permission decision card — the key "needs input" surface, inline in chat. */
export function PermissionCard({ row }: PermissionCardProps) {
  const provider = rowHarnessLabel(row.harness, useChats((s) => s.byId[row.chatId]?.harness));
  const modeId = useChatPosture(row.chatId).modeId.effective;
  const projectId = useChats((s) => s.byId[row.chatId]?.projectId);
  // Hooks first (unconditionally) — the AskUserQuestion branch below returns early.
  const [refine, setRefine] = useState(false);
  const [draft, setDraft] = useState("");
  const [reason, setReason] = useState("");
  // Optimistic latch: disable the actions the instant one is dispatched so a fast
  // double-click can't fire a second answer (which the server rejects with a red
  // error toast). "Gate by disabling", never allow-then-error.
  const [answered, setAnswered] = useState(false);

  // AskUserQuestion and ExitPlanMode ride the same permission channel, but a raw
  // JSON dump of their payload is unreadable — each gets a purpose-built card.
  // A human review is a question with a `review` payload beside it.
  if (row.toolName === "AskUserQuestion") {
    const secret = readSecretRequest(row.input);
    // Secret, review and question cards are answer forms end to end — no
    // control in them only reads — so a viewer's is locked whole. The
    // takeover card is not: "Open browser" lets a viewer watch, so it locks
    // only its Done/Can't actions (browser/TakeoverActions).
    if (secret) return <ReadOnlyDisabled><SecretCard row={row} secret={secret} /></ReadOnlyDisabled>;
    const sshKey = readSshKeyRequest(row.input);
    if (sshKey) return <ReadOnlyDisabled><SshKeyCard row={row} sshKey={sshKey} /></ReadOnlyDisabled>;
    const review = readHumanReview(row.input);
    if (review) return <ReadOnlyDisabled><ReviewCard row={row} review={review} /></ReadOnlyDisabled>;
    const takeover = readBrowserTakeover(row.input);
    return takeover
      ? <BrowserTakeoverCard row={row} takeover={takeover} />
      : <ReadOnlyDisabled><QuestionCard row={row} /></ReadOnlyDisabled>;
  }
  if (row.toolName === "ExitPlanMode") return <PlanCard row={row} />;
  // A plugin asking for approval: no Edit, no Always allow, named for the plugin.
  const approval = readPluginApproval(row.toolName, row.input);
  if (approval) return <PluginApprovalCard row={row} card={approval} />;

  const pending = row.decision === "pending";
  const busy = pending && answered;

  const edited = refine && draft !== safeJson(row.input);
  const parsed = refine ? parseDraft(draft) : row.input;
  const invalid = refine && parsed === null;

  const target =
    row.description ??
    (typeof row.input.file_path === "string" ? row.input.file_path : undefined) ??
    (typeof row.input.command === "string" ? row.input.command : undefined);

  const allow = (remember: boolean) => {
    if (!pending || invalid || answered) return;
    setAnswered(true);
    actions.answerPermission(row.chatId, row.requestId, "allow", {
      remember,
      updatedInput: edited && parsed ? parsed : undefined,
    });
  };
  const deny = () => {
    if (!pending || answered) return;
    setAnswered(true);
    actions.answerPermission(row.chatId, row.requestId, "deny", {
      message: reason.trim() || undefined,
    });
  };
  const openRefine = () => {
    if (!refine) setDraft(safeJson(row.input));
    setRefine((v) => !v);
  };

  return (
    <RowShell
      gutter={
        <span
          className={cn(
            "flex size-6 items-center justify-center rounded-md ring-1 [&_svg]:size-3.5",
            pending ? "bg-warn-ghost text-warn ring-warn/30" : "bg-panel-2 text-muted ring-line",
          )}
        >
          {pending ? <ShieldQuestion /> : <ShieldCheck />}
        </span>
      }
    >
      <div
        id={attentionCardId(row.requestId)}
        className={cn(
          "overflow-hidden rounded-md border",
          pending ? "border-warn/20 bg-warn-ghost/20 cm-raise" : "border-line bg-panel-2/50",
        )}
      >
        <div className="flex items-center gap-2 px-3 py-2">
          <span className="text-base text-primary">
            {provider} wants to{" "}
            <span className="font-semibold text-warn">{row.displayName ?? row.toolName}</span>
          </span>
          {pending ? (
            <Chip tone={busy ? "muted" : "warn"} className="ml-auto">
              {busy ? "sending…" : "needs approval"}
            </Chip>
          ) : (
            <Chip tone={row.decision === "allow" ? "success" : "danger"} className="ml-auto">
              {row.decision === "allow" ? "allowed" : "denied"}
            </Chip>
          )}
        </div>

        {/* `overscroll-y-auto` undoes `.cm-scroll`'s `contain`: on a scroll
         * container that blocks chaining even when there is nothing to scroll,
         * so a wheel over a two-line preview froze the transcript. Long input
         * still scrolls here first, then hands off at its end. */}
        {target && !refine && (
          <div className="cm-scroll overscroll-y-auto max-h-48 overflow-auto border-t border-line-soft px-3 py-2">
            <pre className="whitespace-pre-wrap break-words cm-mono text-secondary">{target}</pre>
            {typeof row.input.content === "string" && (
              <pre className="mt-1.5 line-clamp-3 whitespace-pre-wrap break-words cm-mono !text-2xs text-faint">
                {row.input.content}
              </pre>
            )}
          </div>
        )}
        {!target && !refine && (
          <div className="cm-scroll overscroll-y-auto max-h-48 overflow-auto border-t border-line-soft px-3 py-2">
            <pre className="whitespace-pre-wrap break-words cm-mono text-secondary">
              {safeJson(row.input)}
            </pre>
          </div>
        )}

        {pending && refine && (
          <div className="flex flex-col gap-2 border-t border-line-soft px-3 py-2.5">
            <label className="flex items-center justify-between text-2xs font-medium uppercase tracking-wide text-faint">
              Edit tool input (JSON)
              {invalid && <span className="normal-case tracking-normal text-danger">invalid JSON</span>}
            </label>
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              spellCheck={false}
              rows={Math.min(12, draft.split("\n").length + 1)}
              className={cn(
                "cm-scroll w-full resize-y rounded-md border bg-inset px-2 py-1.5 cm-mono text-secondary focus:outline-none",
                invalid ? "border-danger/50" : "border-line focus:border-line-strong",
              )}
            />
            <input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Deny reason (optional) — sent to the agent"
              className="h-7 w-full rounded-md border border-line bg-panel-2 px-2 text-sm text-primary placeholder:text-faint focus:border-line-strong focus:outline-none"
            />
          </div>
        )}

        {pending && (
          <ReadOnlyDisabled>
          <div className="flex items-center gap-1.5 border-t border-line-soft bg-inset/60 px-3 py-2">
            <Button
              variant="primary"
              size="sm"
              leftIcon={<Check />}
              disabled={invalid || busy}
              onClick={() => allow(false)}
            >
              Allow
            </Button>
            {/* Not for a shell: the card approves ONE command, the list entry would
                approve every command in every chat. Settings can still list one. */}
            {canRememberAutoAllow(row.toolName) && (
              <Button
                variant="default"
                size="sm"
                disabled={invalid || busy}
                onClick={() => allow(true)}
                title={`Never ask about ${row.toolName} again, in any chat. Undo in Settings → Permissions.`}
              >
                Always allow
              </Button>
            )}
            <Button
              variant={refine ? "subtle" : "ghost"}
              size="sm"
              leftIcon={<Pencil />}
              onClick={openRefine}
              disabled={busy}
              aria-pressed={refine}
              className={cn(refine && "text-primary")}
            >
              {refine ? "Editing" : "Edit"}
            </Button>
            <Button
              variant="danger"
              size="sm"
              leftIcon={<X />}
              className="ml-auto"
              disabled={busy}
              onClick={deny}
            >
              Deny
            </Button>
          </div>
          </ReadOnlyDisabled>
        )}
        {pending && (
          <div className="border-t border-line-soft px-2 py-1">
            <Button variant="link" onClick={() => openPermissions({ kind: "check", modeId, projectId, tool: row.toolName })}>
              Why am I being asked?
            </Button>
          </div>
        )}

        {!pending && row.message && (
          <div className="border-t border-line-soft px-3 py-2">
            <p className="text-xs text-muted">{row.message}</p>
          </div>
        )}
      </div>
    </RowShell>
  );
}
