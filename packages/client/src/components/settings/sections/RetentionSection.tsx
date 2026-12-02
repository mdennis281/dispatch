import {
  CHAT_DELETE_DAYS_MINIMUM,
  DEFAULT_CHAT_DELETE_DAYS,
  DEFAULT_MAX_CHATS_PER_PROJECT,
  DEFAULT_REVIEWER_CHAT_DAYS,
  DEFAULT_TOOL_IMAGE_DAYS,
  DEFAULT_ARTIFACT_DAYS,
  MAX_CHATS_PER_PROJECT_CEILING,
  RETENTION_DAYS_CEILING,
} from "@dispatch/shared";
import { numberField } from "../../../lib/format.js";
import { Field, TextInput } from "../../sidebar/Modal.js";
import type { AppPaneProps } from "./types.js";


/**
 * How much history Dispatch loads, and how long it keeps.
 *
 * The section is split by that distinction and not by anything else, because it
 * is the only thing a reader needs to understand before typing a number here:
 * the first field changes what is on screen and nothing on disk, and the last
 * one deletes conversations. Grouping them by "they are all numbers about chats"
 * is how someone sets a load cap and loses a transcript.
 */
export function RetentionSection({ draft, patch }: AppPaneProps) {
  const r = draft.retention ?? {};
  const set = (p: Partial<typeof r>) => patch({ retention: { ...r, ...p } });
  const deleteDays = r.chatDeleteDays ?? DEFAULT_CHAT_DELETE_DAYS;

  return (
    <div className="space-y-3">
      {/* ------------------------------------------------------ what loads */}
      <div className="space-y-2 border-b border-line-soft pb-3">
        <Field
          label="Chats loaded per project"
          hint={`blank = ${DEFAULT_MAX_CHATS_PER_PROJECT}, 0 = all`}
          className="max-w-[12rem]"
        >
          <TextInput
            inputMode="numeric"
            value={r.maxChatsPerProject == null ? "" : String(r.maxChatsPerProject)}
            max={MAX_CHATS_PER_PROJECT_CEILING}
            onChange={(e) => set({ maxChatsPerProject: numberField(e.target.value) })}
          />
        </Field>
        {/* Nothing is deleted or hidden for good: the sidebar counts the rest and
            loads them on request, and a chat opened by link or search is fetched
            whether or not the cap reached it. A project can override this. */}
        <p className="text-xs leading-relaxed text-muted">
          The newest chats per project that load at once. Nothing is deleted.
        </p>
      </div>

      {/* --------------------------------------------------- what is kept */}
      <div className="space-y-2 border-b border-line-soft pb-3">
        <Field
          label="Keep reviewer chats for"
          hint={`days after the PR settles — blank = ${DEFAULT_REVIEWER_CHAT_DAYS}`}
          className="max-w-[12rem]"
        >
          <TextInput
            inputMode="numeric"
            value={r.reviewerChatDays == null ? "" : String(r.reviewerChatDays)}
            max={RETENTION_DAYS_CEILING}
            onChange={(e) => set({ reviewerChatDays: numberField(e.target.value) })}
          />
        </Field>
        <Field
          label="Keep tool screenshots for"
          hint={`days — blank = ${DEFAULT_TOOL_IMAGE_DAYS}`}
          className="max-w-[12rem]"
        >
          <TextInput
            inputMode="numeric"
            value={r.toolImageDays == null ? "" : String(r.toolImageDays)}
            max={RETENTION_DAYS_CEILING}
            onChange={(e) => set({ toolImageDays: numberField(e.target.value) })}
          />
        </Field>
        <Field
          label="Keep artifacts for"
          hint={`days after their last edit — blank = ${DEFAULT_ARTIFACT_DAYS}`}
          className="max-w-[12rem]"
        >
          <TextInput
            inputMode="numeric"
            value={r.artifactDays == null ? "" : String(r.artifactDays)}
            max={RETENTION_DAYS_CEILING}
            onChange={(e) => set({ artifactDays: numberField(e.target.value) })}
          />
        </Field>
        <p className="text-xs leading-relaxed text-muted">
          These delete reviewer chats, tool screenshots and artifacts once they expire. Your
          conversations and attachments are never touched.
        </p>
      </div>

      {/* ------------------------------------------- what is deleted outright */}
      <div className="space-y-2">
        <Field
          label="Delete idle chats after"
          hint={`days — blank or 0 = never, minimum ${CHAT_DELETE_DAYS_MINIMUM}`}
          className="max-w-[12rem]"
        >
          <TextInput
            inputMode="numeric"
            value={r.chatDeleteDays == null ? "" : String(r.chatDeleteDays)}
            max={RETENTION_DAYS_CEILING}
            onChange={(e) => set({ chatDeleteDays: numberField(e.target.value) })}
          />
        </Field>
        {/* Warned at the point of setting it, not in the section blurb. This is
            the one field here that destroys a transcript, and the blurb is read
            once while the field is edited deliberately. */}
        <p className="text-xs leading-relaxed text-muted">
          {deleteDays > 0 ? (
            <>
              <span className="text-warn">
                Chats idle for {deleteDays} days will be deleted, with their transcripts.
              </span>{" "}
              Skips chats that are running, have an open PR or still have a worktree.
            </>
          ) : (
            // Worth saying when OFF too: once Claude Code's own session cleanup
            // has run, Dispatch's copy is the only one left.
            <>Off. Turning this on permanently deletes old transcripts.</>
          )}
        </p>
      </div>
    </div>
  );
}
