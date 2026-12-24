/**
 * Everything that tells someone something happened: the notifier, webhooks,
 * Web Push, the two feeds an integration reads, the needs-input inbox, and the
 * homepage that sums it up. All of them listen to the bus; none of them acts on
 * a chat.
 */
import { logger } from "../../log.js";
import { AttentionQueue } from "../attention.js";
import { ChatStreamService } from "../chat-stream.js";
import type { ServiceOverrides, Services } from "../container.js";
import { EventFeedService } from "../event-feed.js";
import { HomeService } from "../home.js";
import { Notifier } from "../notifier.js";
import { PushService } from "../push.js";
import { WebhookService } from "../webhooks.js";

const log = logger("services");

type Built = "notifier" | "webhooks" | "eventFeed" | "chatStream" | "push" | "attention" | "home";

export type OutboundWiringDeps = Pick<Services, "config" | "store" | "bus" | "broker" | "metrics"> & {
  overrides: Pick<ServiceOverrides, Built>;
  /** A turn is about to open here, so the chat has not settled. */
  hasPendingWork: (chatId: string) => boolean;
};

export function wireOutbound(
  { config, store, bus, broker, metrics, overrides, hasPendingWork }: OutboundWiringDeps,
): Pick<Services, Built> {
  const notifier = overrides.notifier ?? new Notifier({ bus, store });
  // Outbound webhooks. Same seam as the notifier — a bus consumer whose only
  // side effect is an HTTP POST — plus the completion notice's settle rule for
  // the derived `chat-settled`, which is why it reads the broker's live status
  // and pending work rather than trusting the raw `idle` edge.
  const webhooks =
    overrides.webhooks ??
    new WebhookService({
      bus,
      store,
      getStatus: (chatId) => broker.getStatus(chatId),
      hasPendingWork,
    });
  // The integration event feed: the pull-side twin of the webhooks, for a
  // connector that can only make tool calls. Same settle inputs, same reason.
  const eventFeed =
    overrides.eventFeed ??
    new EventFeedService({
      bus,
      db: store.stateDb,
      store,
      getStatus: (chatId) => broker.getStatus(chatId),
      hasPendingWork,
    });
  // The integration chat stream. Same settle inputs as the feed, for its
  // `settled` frame; it buffers in-flight text for every chat, watched or not,
  // because a dropped caller reconnects to a chat nobody else is watching.
  const chatStream =
    overrides.chatStream ??
    new ChatStreamService({
      bus,
      store,
      getStatus: (chatId) => broker.getStatus(chatId),
      hasPendingWork,
    });
  // Web Push. The keypair goes in the CONFIG root (shared, and regenerating it
  // would silently invalidate every phone's subscription); the registry goes in
  // the per-instance DATA root, so a dev server never pushes to devices that
  // registered against the installed app. See services/push.ts.
  const push =
    overrides.push ??
    new PushService({
      bus,
      configDir: config.configDir ?? config.dataDir,
      dataDir: config.dataDir,
      onError: (err) => log.warn("web push failed", { err }),
    });
  const attention = overrides.attention ?? new AttentionQueue({ bus });
  // The homepage rollup. Reads the ledger and the (already in-memory) chat
  // records; spawns nothing. See `home.ts` for why it is cached rather than
  // computed per request.
  const home = overrides.home ?? new HomeService({ store, metrics, attention });
  return { notifier, webhooks, eventFeed, chatStream, push, attention, home };
}
