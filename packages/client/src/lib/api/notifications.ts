/** What asks for a person: the attention queue, web push, and outbound webhooks. */
import type {
  AttentionItem,
  NotificationPrefs,
  PermissionRequest,
  WebhookDelivery,
  WebhookSubscription,
  WebhookSubscriptionInput,
  WebhookSubscriptionPublic,
} from "@dispatch/shared";
import {
  AttentionItemSchema,
  PermissionRequestSchema,
  WebhookDeliverySchema,
  WebhookSubscriptionSchema,
} from "@dispatch/shared";
import { get, post, put, del, qs, route } from "./http.js";

/* attention queue snapshot */
export const attention = {
  list: (chatId?: string) =>
    get<AttentionItem[]>(`/api/attention${qs({ chatId })}`, AttentionItemSchema.array()),
  /**
   * Dismiss outstanding items. `kinds` omitted clears only the retrospective
   * ones (idle / done / review) — a permission or question is a blocked agent,
   * and it is what marks that chat "Needs input" in the sidebar.
   *
   * Server-side rather than a local hide: every device reads the same queue,
   * and a client-only drop comes straight back on the next reload.
   */
  clear: (opts: { chatId?: string; kinds?: Array<AttentionItem["kind"]> } = {}) =>
    // An EMPTY `kinds` means "clear nothing", and is answered without a
    // request: serialized it would vanish from the query string and arrive as
    // the omitted-kinds default, which is the broad clear — the exact opposite.
    opts.kinds && opts.kinds.length === 0
      ? Promise.resolve({ cleared: 0, ids: [] as string[] })
      : del<{ cleared: number; ids: string[] }>(
          `/api/attention${qs({ chatId: opts.chatId, kinds: opts.kinds?.join(",") })}`,
        ),
  /** Open permission/question requests to re-materialize inline cards on (re)connect. */
  pendingPermissions: () =>
    get<PermissionRequest[]>("/api/attention/permissions", PermissionRequestSchema.array()),
};

/** Outbound webhook subscriptions — Settings → Integrations. See routes/webhooks.ts. */
export const webhooks = {
  list: () => get<WebhookSubscriptionPublic[]>("/api/webhooks"),
  /** The one response that carries the secret: show it, then forget it. */
  create: (body: WebhookSubscriptionInput) => post<WebhookSubscription>(
    "/api/webhooks",
    body,
    WebhookSubscriptionSchema,
  ),
  /** Partial. A `secret` in the body rotates it and comes back in the response. */
  update: (id: string, body: Partial<WebhookSubscriptionInput>) =>
    put<WebhookSubscriptionPublic & { secret?: string }>(`/api/webhooks/${encodeURIComponent(id)}`, body),
  remove: (id: string) => del<void>(`/api/webhooks/${encodeURIComponent(id)}`),
  /** Fires a synthetic delivery and returns it after the first attempt. */
  test: (id: string) => post<WebhookDelivery>(
    route`/api/webhooks/${encodeURIComponent(id)}/test`,
    undefined,
    WebhookDeliverySchema,
  ),
  deliveries: (id: string, limit = 50) =>
    get<WebhookDelivery[]>(
      route`/api/webhooks/${encodeURIComponent(id)}/deliveries?limit=${limit}`,
      WebhookDeliverySchema.array(),
    ),
  redeliver: (id: string, deliveryId: string) =>
    post<WebhookDelivery>(
      route`/api/webhooks/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(deliveryId)}/redeliver`,
      undefined,
      WebhookDeliverySchema,
    ),
};

/* web push — server-sent notifications (the only path an iOS app has) */
export const push = {
  /** The VAPID public key `pushManager.subscribe` needs. */
  key: () => get<{ publicKey: string }>("/api/push/key"),
  devices: () =>
    get<Array<{ id: string; label?: string; createdAt: number; updatedAt: number }>>(
      "/api/push/devices",
    ),
  /** Forget one device by its fingerprint — for a registration no device can name any more. */
  removeDevice: (id: string) => del<{ removed: boolean }>(`/api/push/devices/${encodeURIComponent(id)}`),
  subscribe: (body: {
    subscription: unknown;
    prefs?: NotificationPrefs;
    label?: string;
    deviceId?: string;
    replaces?: string;
  }) =>
    post<{ id: string; prefs: NotificationPrefs }>("/api/push/subscribe", body),
  /**
   * Retune one device's filters. Server-side because iOS revokes a
   * subscription whose push handler declines to show anything — a muted event
   * has to be one that is never sent. See lib/webPush.ts.
   */
  setPrefs: (endpoint: string, prefs: NotificationPrefs) =>
    put<{ ok: true }>("/api/push/prefs", { endpoint, prefs }),
  /** "The app is in front of me" — suppresses pushes to a screen already showing it. */
  presence: (endpoint: string, inFront: boolean) =>
    post<{ ok: true }>("/api/push/presence", { endpoint, inFront }),
  test: (endpoint: string) => post<{ ok: true }>("/api/push/test", { endpoint }),
  unsubscribe: (endpoint: string) =>
    post<{ removed: boolean }>("/api/push/unsubscribe", { endpoint }),
};
