/**
 * The `schedule_*` tools on `dispatch-config` — scheduled chats: a prompt the
 * app runs on a cron. The editor behind them is services/schedule-editor.ts.
 *
 * Writing one asks the human first, under the same setting as `spawn_chat`. A
 * schedule starts chats for as long as the file exists, so it would otherwise be
 * the way around that consent.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import {
  checkCron,
  describeCron,
  EffortSchema,
  formatLocalTime,
  HarnessKindSchema,
  isKnownProvider,
  providerIds,
  SCHEDULE_ID_RE,
  type ScheduleInput,
  type SchedulesResponse,
  type ScheduleView,
} from "@dispatch/shared";
import type { ManagerMcpContext } from "./manager-mcp.js";
import type { SpawnChatConsent } from "./spawn-chat-tool.js";
import { tool } from "./tool-kit.js";
import { textResult } from "./tool-result.js";

/** What the consent card is about. */
export interface ScheduleConsentRequest {
  schedule: ScheduleInput;
  /** False when it changes one that exists. */
  isNew: boolean;
  /** Why the agent wants it, shown on the card. */
  reason?: string;
}

/** Bound to the session's own project. */
export interface ManagerMcpSchedules {
  list(): Promise<SchedulesResponse>;
  consent(request: ScheduleConsentRequest): Promise<SpawnChatConsent>;
  write(input: ScheduleInput): Promise<SchedulesResponse>;
  remove(id: string): Promise<SchedulesResponse>;
}

const when = (ms: number): string => formatLocalTime(ms, undefined, { seconds: false });
const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function renderSchedule({ schedule: s, state, nextRunAt }: ScheduleView): string {
  const runsAs = [
    s.reuseChat ? "same chat every run" : "a fresh chat per run",
    s.personaId && `persona ${s.personaId}`, s.harness, s.model, s.effort && `${s.effort} effort`, s.modeId && `mode ${s.modeId}`,
    !s.catchUp && "no catch-up",
  ].filter(Boolean);
  return [
    `- ${s.id}: "${s.name}", ${describeCron(s.cron)} (\`${s.cron}\`${s.timezone ? `, ${s.timezone}` : ""})${s.enabled ? "" : " — PAUSED"}`,
    `  runs as: ${runsAs.join(", ")}`,
    `  next: ${nextRunAt ? when(nextRunAt) : "none"} · last: ${state?.lastRunAt ? `${when(state.lastRunAt)} in chat ${state.lastChatId}` : "not yet"}`,
    ...(state?.lastError ? [`  last attempt failed: ${state.lastError}`] : []),
    ...(state?.lastSkip ? [`  last slot skipped: ${state.lastSkip}`] : []),
    `  prompt: ${s.prompt.replace(/\s+/g, " ").slice(0, 400)}`,
  ].join("\n");
}

const inactiveNote = (r: SchedulesResponse): string =>
  r.active ? "" : "\nNote: this Dispatch instance does not fire schedules itself; the installed app does.";

export function createScheduleTools(ctx: ManagerMcpContext) {
  const missing = () => textResult("This session has no project to keep schedules in.", true);

  const scheduleList = tool(
    "schedule_list",
    "List this project's SCHEDULED CHATS: prompts Dispatch runs on a cron, with when each runs next, its last run, and any file that failed to load. Call it before schedule_write.",
    {},
    async (): Promise<CallToolResult> => {
      if (!ctx.schedules) return missing();
      try {
        const r = await ctx.schedules.list();
        const errors = r.errors.map((e) => `- ${e.file ?? "schedules/"} did not load: ${e.message}`);
        return textResult(
          [...r.schedules.map(renderSchedule), ...errors].join("\n") .concat(r.schedules.length ? "" : `${errors.length ? "\n" : ""}No schedules yet.`) +
            `\nServer time zone: ${r.serverTimeZone}.${inactiveNote(r)}`,
        );
      } catch (err) {
        return textResult(`Could not list schedules: ${reason(err)}`, true);
      }
    },
  );

  const pin = (what: string) => z.string().nullable().optional().describe(`${what} null clears it.`);

  const scheduleWrite = tool(
    "schedule_write",
    "Create a SCHEDULED CHAT in this project, or change one: a prompt Dispatch runs on a cron with nobody " +
      "watching. By default each run is a fresh chat; set reuseChat to make every run the next turn of ONE chat, " +
      "so it has the earlier runs in its context. THE HUMAN MUST CONSENT, unless their setting for spawned chats " +
      "says otherwise: this call blocks on their answer. On an existing id, fields you omit keep their value. The " +
      "schedule is a file in `.dispatch/schedules/`. For something that happens once, use chat_wake.",
    {
      id: z.string().regex(SCHEDULE_ID_RE).describe("Lowercase letters, digits and dashes. Reusing one changes that schedule."),
      name: z.string().optional().describe("Display name, and the run chats' title. Defaults to the id."),
      cron: z.string().optional().describe('Five-field cron, e.g. "0 9 * * 1-5". Runs at least 5 minutes apart. Required for a new schedule.'),
      timezone: pin("IANA time zone the cron is read in. Default: the server's."),
      prompt: z.string().optional().describe("What each run is asked, self-contained. Required for a new schedule."),
      reuseChat: z.boolean().optional().describe(
        "true = every run continues the same chat. Good for tracking something over time. The chat keeps its own model and settings once it exists; archive it to start over in a new one. Default false.",
      ),
      enabled: z.boolean().optional().describe("false pauses it. Default true."),
      catchUp: z.boolean().optional().describe("Run once at startup when a run was missed because the app was off. Default true."),
      personaId: pin("Persona for the runs."),
      provider: HarnessKindSchema.refine(isKnownProvider, "not an installed provider").nullable().optional()
        .describe(`Provider for the runs (${providerIds().join(", ")}). Default: the project's. null clears it.`),
      model: pin("Model id. Set provider with it; changing the provider alone clears it."),
      effort: EffortSchema.nullable().optional().describe("Reasoning effort. Default: the project's. null clears it."),
      modeId: pin("Mode id from mode_list. Default: the project's."),
      reason: z.string().optional().describe("Why you want this, shown to the human on the approval card."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.schedules) return missing();
      try {
        const before = await ctx.schedules.list();
        const old = before.schedules.find((v) => v.schedule.id === args.id)?.schedule;
        // A file that doesn't load isn't in the list, so writing would replace somebody's
        // prompt with nobody told, and it may not be committed anywhere.
        const unreadable = (r: SchedulesResponse) => r.errors.find((e) => e.file === `${args.id}.md`);
        const broken = unreadable(before);
        if (broken) {
          return textResult(`schedules/${args.id}.md already exists but does not load (${broken.message}), so it was left alone. Fix that file, or use another id.`, true);
        }
        const kept = <T>(next: T | null | undefined, was: T | undefined): T | undefined => (next === undefined ? was : (next ?? undefined));
        const text = (next: string | null | undefined, was: string | undefined) => kept(next, was)?.trim() || undefined;
        const cron = text(args.cron, old?.cron);
        const prompt = text(args.prompt, old?.prompt);
        if (!cron || !prompt) return textResult("A new schedule needs a cron and a prompt.", true);
        const schedule: ScheduleInput = {
          id: args.id,
          name: text(args.name, old?.name) ?? args.id,
          cron,
          prompt,
          timezone: text(args.timezone, old?.timezone),
          personaId: text(args.personaId, old?.personaId),
          harness: kept(args.provider, old?.harness),
          // A model belongs to one provider: moving the schedule leaves the old one's behind.
          model: text(args.model, args.provider === undefined || args.provider === old?.harness ? old?.model : undefined),
          effort: kept(args.effort, old?.effort),
          modeId: text(args.modeId, old?.modeId),
          reuseChat: args.reuseChat ?? old?.reuseChat,
          enabled: args.enabled ?? old?.enabled,
          catchUp: args.catchUp ?? old?.catchUp,
        };
        // Before the card: a cron that can't run is not worth a human's yes.
        const check = checkCron(schedule.cron, schedule.timezone);
        if (!check.ok) return textResult(`cron "${schedule.cron}": ${check.error} Nothing was saved.`, true);

        const consent = await ctx.schedules.consent({ schedule, isNew: !old, reason: args.reason?.trim() || undefined });
        if (!consent.approved) {
          // Not an error, for the reason spawn_chat's decline isn't: it would be retried.
          return textResult(`Not saved: the schedule was not approved.${consent.message ? ` ${consent.message}` : ""}\nDo NOT retry it; ask the human what they'd prefer.`);
        }
        // The card can stay up for hours, and the human can edit this very schedule
        // meanwhile. Writing the merge from before it would undo that.
        const latest = await ctx.schedules.list();
        const now = latest.schedules.find((v) => v.schedule.id === args.id)?.schedule;
        if (unreadable(latest) || JSON.stringify(now) !== JSON.stringify(old)) {
          return textResult("Not saved: the schedule was changed while the approval was open. Read it with schedule_list, then ask again if your change still makes sense.", true);
        }
        const after = await ctx.schedules.write(schedule);
        const view = after.schedules.find((v) => v.schedule.id === args.id);
        return textResult(`${old ? "Changed" : "Created"} the schedule${consent.auto ? " (auto-approved by the human's settings)" : ""}.\n${view ? renderSchedule(view) : args.id}${inactiveNote(after)}`);
      } catch (err) {
        return textResult(`Could not save that schedule: ${reason(err)}`, true);
      }
    },
  );

  const scheduleDelete = tool(
    "schedule_delete",
    "Delete a scheduled chat so it stops running. Its past runs' chats stay. To stop it for a while, use schedule_write with enabled: false. Only when the human asked, or it is one you made.",
    { id: z.string().regex(SCHEDULE_ID_RE).describe("The schedule's id, from schedule_list.") },
    async (args): Promise<CallToolResult> => {
      if (!ctx.schedules) return missing();
      try {
        await ctx.schedules.remove(args.id);
        return textResult(`Deleted the schedule "${args.id}".`);
      } catch (err) {
        return textResult(`Could not delete that schedule: ${reason(err)}`, true);
      }
    },
  );

  return { scheduleList, scheduleWrite, scheduleDelete };
}
