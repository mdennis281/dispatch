/**
 * What `GET /api/integration/events` makes of a caller's filters: which ones it
 * refuses, in which words and in which order, and what the feed is then asked.
 *
 * The MCP tool `events_poll` reads the same feed but is not served from here. Its
 * arguments arrive typed, and what it says about a time it cannot read is worded
 * differently. Both wordings are published, so neither can take the other's.
 */
import {
  HttpError,
  INTEGRATION_EVENT_TYPES,
  isIntegrationEventType,
  type IntegrationEventPage,
} from "@dispatch/shared";
import type { EventFeedReach, EventFeedService } from "./event-feed.js";

/** A caller's filters, the time and the event types still as they typed them. */
export interface EventFeedAsk {
  cursor?: string;
  since?: string;
  limit?: number;
  types?: string[];
  projectId?: string;
  chatId?: string;
}

/** Who is asking: how far the feed goes for them, and what they may name in a filter. */
export interface EventFeedCaller {
  reach: EventFeedReach;
  seesProject(projectId: string): boolean;
  /** Throws the refusal when the chat is not there for this caller. */
  requireChat(chatId: string): Promise<unknown>;
}

export async function pollEventFeed(
  feed: Pick<EventFeedService, "poll">,
  q: EventFeedAsk,
  { reach, seesProject, requireChat }: EventFeedCaller,
): Promise<IntegrationEventPage> {
  if (reach.types.length === 0) {
    throw new HttpError(403, "This token has no read scope any event falls under (chats:read, projects:read or attention:read).");
  }
  const unknown = q.types?.filter((t) => !isIntegrationEventType(t));
  if (unknown?.length) {
    throw new HttpError(400, `Unknown event type(s): ${unknown.join(", ")}. Valid: ${INTEGRATION_EVENT_TYPES.join(", ")}.`);
  }
  let since: number | undefined;
  if (q.since) {
    since = /^\d+$/.test(q.since) ? Number(q.since) : Date.parse(q.since);
    if (!Number.isFinite(since)) throw new HttpError(400, `"${q.since}" is not a time — pass epoch ms or ISO 8601.`);
  }
  if (q.projectId && !seesProject(q.projectId)) throw new HttpError(404, `No project "${q.projectId}".`);
  if (q.chatId) await requireChat(q.chatId);
  return feed.poll(
    {
      ...(q.cursor ? { cursor: q.cursor } : {}),
      ...(since !== undefined ? { since } : {}),
      ...(q.limit ? { limit: q.limit } : {}),
      ...(q.types ? { types: q.types.filter(isIntegrationEventType) } : {}),
      ...(q.projectId ? { projectIds: [q.projectId] } : {}),
      ...(q.chatId ? { chatId: q.chatId } : {}),
    },
    reach,
  );
}
