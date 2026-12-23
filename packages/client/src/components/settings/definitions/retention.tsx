/**
 * How much history Dispatch loads, and how long it keeps.
 *
 * Grouped by that distinction and not by anything else, because it is the only
 * thing a reader needs to understand before typing a number here: the first
 * field changes what is on screen and nothing on disk, and the last one
 * deletes conversations. Grouping them by "they are all numbers about chats"
 * is how someone sets a load cap and loses a transcript.
 */
import {
  CHAT_DELETE_DAYS_MINIMUM,
  DEFAULT_ARTIFACT_DAYS,
  DEFAULT_CHAT_DELETE_DAYS,
  DEFAULT_MAX_CHATS_PER_PROJECT,
  DEFAULT_REVIEWER_CHAT_DAYS,
  DEFAULT_TOOL_IMAGE_DAYS,
  MAX_CHATS_PER_PROJECT_CEILING,
  RETENTION_DAYS_CEILING,
  type RetentionSettings,
} from "@dispatch/shared";
import type { ReactNode } from "react";
import { useDraftField } from "../schema/context.js";
import { group, number, type NumberSetting } from "../schema/types.js";
import type { SectionSettings } from "../schema/types.js";

type RetentionKey = keyof RetentionSettings;

/** A number in the `retention` block — every field here is one. */
export function retentionNumber(
  key: RetentionKey,
  meta: Omit<NumberSetting, "kind" | "useControl" | "id">,
  opts: {
    hint: string;
    placeholder?: string;
    ceiling?: number;
    ceilingError?: string;
    note?: (value: number | undefined) => ReactNode;
  },
): NumberSetting {
  return number({
    ...meta,
    id: `retention.${key}`,
    useControl: () => {
      const field = useDraftField(
        (s) => s.retention?.[key] as number | undefined,
        (v, l) => ({ retention: { ...l.retention, [key]: v } }),
      );
      if (!field) return null;
      const over = opts.ceiling != null && field.value != null && field.value > opts.ceiling;
      return {
        ...field,
        hint: opts.hint,
        placeholder: opts.placeholder,
        note: opts.note?.(field.value),
        error: over ? (opts.ceilingError ?? `At most ${opts.ceiling!.toLocaleString()}.`) : null,
      };
    },
  });
}

export function retentionSettings(): SectionSettings {
  return {
    section: "retention",
    groups: [
      group("What loads", [
        // Nothing is deleted or hidden for good: the sidebar counts the rest and
        // loads them on request, and a chat opened by link or search is fetched
        // whether or not the cap reached it. A project can override this.
        retentionNumber(
          "maxChatsPerProject",
          {
            label: "Chats loaded per project",
            description: "The newest chats per project that load at once. Nothing is deleted.",
            keywords: "load cap sidebar history",
          },
          { hint: `blank = ${DEFAULT_MAX_CHATS_PER_PROJECT}, 0 = all`, ceiling: MAX_CHATS_PER_PROJECT_CEILING },
        ),
      ]),
      group(
        "What is kept",
        [
          retentionNumber(
            "reviewerChatDays",
            {
              label: "Keep reviewer chats for",
              description: "Days after the PR settles.",
              keywords: "review reviewer expire prune delete",
            },
            { hint: `days; blank = ${DEFAULT_REVIEWER_CHAT_DAYS}`, ceiling: RETENTION_DAYS_CEILING },
          ),
          retentionNumber(
            "toolImageDays",
            {
              label: "Keep tool screenshots for",
              description: "Screenshots and images tools returned.",
              keywords: "images screenshots expire prune delete",
            },
            { hint: `days; blank = ${DEFAULT_TOOL_IMAGE_DAYS}`, ceiling: RETENTION_DAYS_CEILING },
          ),
          retentionNumber(
            "artifactDays",
            {
              label: "Keep artifacts for",
              description: "Days after an artifact's last edit.",
              keywords: "artifact expire prune delete",
            },
            { hint: `days; blank = ${DEFAULT_ARTIFACT_DAYS}`, ceiling: RETENTION_DAYS_CEILING },
          ),
        ],
        "These delete reviewer chats, tool screenshots and artifacts once they expire. Your conversations and attachments are never touched.",
      ),
      group("What is deleted", [
        retentionNumber(
          "chatDeleteDays",
          {
            label: "Delete idle chats after",
            description: "Permanently deletes a chat, with its transcript, once it has been idle this long.",
            keywords: "delete chats transcripts prune expire history",
          },
          {
            hint: `days; blank or 0 = never, minimum ${CHAT_DELETE_DAYS_MINIMUM}`,
            ceiling: RETENTION_DAYS_CEILING,
            // Warned at the point of setting it, not in a blurb: this is the one
            // field here that destroys a transcript.
            note: (v) => {
              const days = v ?? DEFAULT_CHAT_DELETE_DAYS;
              return days > 0 ? (
                <>
                  <span className="text-warn">
                    Chats idle for {days} days will be deleted, with their transcripts.
                  </span>{" "}
                  Skips chats that are running, have an open PR or still have a worktree.
                </>
              ) : (
                // Worth saying when OFF too: once Claude Code's own session
                // cleanup has run, Dispatch's copy is the only one left.
                <>Off. Turning this on permanently deletes old transcripts.</>
              );
            },
          },
        ),
      ]),
    ],
  };
}
