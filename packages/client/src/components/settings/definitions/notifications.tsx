/**
 * How Dispatch reaches you when an agent needs you or finishes.
 *
 * Three different homes for three groups of settings, which is exactly what
 * the scope badges are for:
 *
 *   - the channels and "what to notify me about" are per-DEVICE, in this
 *     browser's localStorage, and apply on click. The permission a
 *     notification depends on is granted per origin per browser, so "on" can
 *     only ever mean "on here". (The filters are also uploaded: iOS revokes a
 *     push subscription whose handler declines to show a notification, so a
 *     muted event has to be one the server never sends — see lib/webPush.ts.)
 *   - the Attention Queue filter is server-side and saves with the bar: the
 *     queue is one list every surface reads, and a device-local answer would
 *     have the phone and the desktop disagreeing about how many chats wait.
 *   - the webhook is server-side too.
 */
import { DISMISSIBLE_ATTENTION_KINDS } from "@dispatch/shared";
import type { AttentionFilter, NotificationPrefs } from "@dispatch/shared";
import { deviceTimeZone, useWebPush } from "../../../lib/webPush.js";
import { DesktopNotifications, PushNotifications } from "../sections/NotificationsSection.js";
import { useDraftField } from "../schema/context.js";
import {
  boolean,
  custom,
  group,
  segmented,
  text,
  type BooleanSetting,
  type SectionSettings,
} from "../schema/types.js";

/**
 * Saved in this browser — but NOT a viewer's to change, unlike every other
 * browser-scoped setting: push registration and the device filters are both
 * written to the server too (the filters so the server can decline to send),
 * and neither route is on the viewer self-service list (viewer-policy.ts).
 */
const DEVICE = { scope: "browser", viewerEditable: false } as const;

type Kind = keyof NotificationPrefs["kinds"];
type ReviewKind = keyof NotificationPrefs["reviewKinds"];

const KIND_ROWS: Array<{ key: Kind; label: string; hint: string }> = [
  { key: "permission", label: "Permission needed", hint: "An agent is blocked on your approval." },
  { key: "question", label: "Question", hint: "An agent asked you something directly." },
  { key: "idle", label: "Waiting for input", hint: "A turn ended and nothing is running." },
  { key: "done", label: "Task done", hint: "A chat finished its work." },
  { key: "review", label: "PR review activity", hint: "Checks, comments and reviews." },
];

const REVIEW_ROWS: Array<{ key: ReviewKind; label: string; hint: string }> = [
  { key: "check", label: "Check failed", hint: "CI went red." },
  { key: "passed", label: "CI passed", hint: "Every check finished green." },
  { key: "comment", label: "Review comment", hint: "A new unresolved thread." },
  { key: "review", label: "Review submitted", hint: "Approved, or changes requested." },
  { key: "settled", label: "PR merged or closed", hint: "The PR reached its end state." },
];

/**
 * The queue filter's kinds: `KIND_ROWS` MINUS permission and question, which
 * it must never be able to mute. Offering them would be offering to hide a
 * chat whose agent is blocked on an answer — `showsInQueue` refuses to mute
 * them whatever is stored; this is the UI not asking in the first place.
 */
const QUEUE_KIND_ROWS = KIND_ROWS.filter((r) => (DISMISSIBLE_ATTENTION_KINDS as readonly string[]).includes(r.key));

/* ------------------------------------------------------- device filters */

/** Device prefs, written against the store's CURRENT prefs (see `useDraft` for why). */
const setPrefs = (fn: (p: NotificationPrefs) => NotificationPrefs) => {
  const { prefs, setPrefs: save } = useWebPush.getState();
  save(fn(prefs));
};

// Unset means ON. A kind added in a later version must not arrive muted on
// every device that already has prefs stored — see `shouldNotify`.
const deviceKind = (r: (typeof KIND_ROWS)[number]): BooleanSetting =>
  boolean({
    id: `notifications.device.${r.key}`,
    label: r.label,
    description: r.hint,
    keywords: "notify notification push toast alert",
    ...DEVICE,
    useControl: () => {
      const prefs = useWebPush((s) => s.prefs);
      return {
        value: prefs.kinds[r.key] !== false,
        set: (v) => setPrefs((p) => ({ ...p, kinds: { ...p.kinds, [r.key]: v } })),
        disabled: !prefs.enabled,
      };
    },
  });

const deviceReviewKind = (r: (typeof REVIEW_ROWS)[number]): BooleanSetting =>
  boolean({
    id: `notifications.device.review.${r.key}`,
    label: r.label,
    description: r.hint,
    keywords: "notify notification pr pull request review ci",
    ...DEVICE,
    useControl: () => {
      const prefs = useWebPush((s) => s.prefs);
      return {
        value: prefs.reviewKinds[r.key] !== false,
        set: (v) => setPrefs((p) => ({ ...p, reviewKinds: { ...p.reviewKinds, [r.key]: v } })),
        disabled: !prefs.enabled || prefs.kinds.review === false,
      };
    },
  });

function quietOf(p: NotificationPrefs) {
  return p.quietHours ?? { enabled: false, start: "22:00", end: "07:00", tz: deviceTimeZone() };
}

// The zone is re-stamped on every edit rather than captured once: the server
// evaluates the window, and a laptop that changed continents would otherwise
// keep going quiet on the old one's clock.
const setQuiet = (q: Partial<NonNullable<NotificationPrefs["quietHours"]>>) =>
  setPrefs((p) => ({ ...p, quietHours: { ...quietOf(p), ...q, tz: deviceTimeZone() } }));

const quietTime = (key: "start" | "end", label: string, description: string) =>
  text({
    id: `notifications.quiet.${key}`,
    label,
    description,
    keywords: "quiet hours do not disturb dnd night time",
    ...DEVICE,
    inputType: "time",
    mono: true,
    useControl: () => {
      const quiet = quietOf(useWebPush((s) => s.prefs));
      return { value: quiet[key], set: (v) => setQuiet({ [key]: v }), disabled: !quiet.enabled };
    },
  });

/* --------------------------------------------------------- queue filter */

const setQueue = (fn: (f: Partial<AttentionFilter>) => Partial<AttentionFilter>) => (l: { attentionQueue?: Partial<AttentionFilter> }) => {
  const f = l.attentionQueue ?? {};
  return { attentionQueue: { kinds: { ...f.kinds }, reviewKinds: { ...f.reviewKinds }, ...fn(f) } as AttentionFilter };
};

const queueKind = (r: (typeof KIND_ROWS)[number]): BooleanSetting =>
  boolean({
    id: `notifications.queue.${r.key}`,
    label: r.label,
    description: r.hint,
    keywords: "attention queue inbox badge hide mute",
    useControl: () =>
      useDraftField(
        (s) => s.attentionQueue?.kinds?.[r.key] !== false,
        (v, l) => setQueue((f) => ({ kinds: { ...f.kinds, [r.key]: v } }))(l),
      ),
  });

const queueReviewKind = (r: (typeof REVIEW_ROWS)[number]): BooleanSetting =>
  boolean({
    id: `notifications.queue.review.${r.key}`,
    label: r.label,
    description: r.hint,
    keywords: "attention queue inbox pr pull request review ci hide mute",
    useControl: () => {
      const field = useDraftField(
        (s) => s.attentionQueue?.reviewKinds?.[r.key] !== false,
        (v, l) => setQueue((f) => ({ reviewKinds: { ...f.reviewKinds, [r.key]: v } }))(l),
      );
      const reviewOn = useDraftField(
        (s) => s.attentionQueue?.kinds?.review !== false,
        () => ({}),
      );
      return field && { ...field, disabled: reviewOn?.value === false };
    },
  });

/* --------------------------------------------------------------- webhook */

const useWebhookOff = () => useDraftField((s) => !s.webhook?.enabled, () => ({}))?.value ?? false;

export function notificationSettings(): SectionSettings {
  return {
    section: "notifications",
    groups: [
      group("This device", [
        custom({
          id: "notifications.push",
          label: "Push notifications",
          description: "Arrive even with Dispatch closed. The only kind that works on iPhone and iPad.",
          keywords: "web push phone ios iphone ipad mobile device register test",
          ...DEVICE,
          layout: "bare",
          Component: PushNotifications,
        }),
        custom({
          id: "notifications.desktop",
          label: "Desktop notifications",
          description: "Shown while Dispatch is open but not focused.",
          keywords: "desktop toast browser notification permission",
          ...DEVICE,
          layout: "bare",
          Component: DesktopNotifications,
        }),
      ]),
      group("What to notify me about", [
        boolean({
          id: "notifications.device.enabled",
          label: "Notify me",
          description: "The master switch for this device's notifications.",
          keywords: "mute all notifications",
          ...DEVICE,
          offLabel: "All muted",
          useControl: () => {
            const enabled = useWebPush((s) => s.prefs.enabled);
            return { value: enabled, set: (v) => setPrefs((p) => ({ ...p, enabled: v })) };
          },
        }),
        ...KIND_ROWS.map(deviceKind),
      ]),
      // One poll can find several at once — a failed check alongside a new
      // comment — so muting nits never swallows a red check.
      group(
        "PR review activity",
        REVIEW_ROWS.map(deviceReviewKind),
        "An update with several reasons notifies if any of them is on.",
      ),
      group("Quiet hours", [
        boolean({
          id: "notifications.quiet.enabled",
          label: "Quiet hours",
          description: "Nothing fires in this window, on this device.",
          keywords: "quiet hours do not disturb dnd night silence",
          ...DEVICE,
          useControl: () => {
            const quiet = quietOf(useWebPush((s) => s.prefs));
            return {
              value: quiet.enabled,
              set: (enabled) => setQuiet({ enabled }),
              note: `Evaluated in ${quiet.tz || deviceTimeZone()} — this device's time zone, so it follows you rather than the server.`,
            };
          },
        }),
        quietTime("start", "From", "When quiet hours begin."),
        quietTime("end", "Until", "When they end."),
      ]),
      // Muting only HIDES. The server goes on recording every item, so turning
      // a kind back on shows what arrived while it was off instead of a gap.
      group(
        "Attention Queue",
        QUEUE_KIND_ROWS.map(queueKind),
        "Hides a kind from the queue on every device. Nothing is deleted. Permission prompts and questions can't be hidden.",
      ),
      // "CI passed" is the row most worth muting: the queue is a to-do list and
      // a green run is not a to-do.
      group(
        "PR activity in the queue",
        REVIEW_ROWS.map(queueReviewKind),
        "An update with several reasons stays if any of them is on.",
      ),
      group("Webhook", [
        boolean({
          id: "notifications.webhook.enabled",
          label: "Webhook",
          description: "POST push events to an ntfy topic or Pushover.",
          keywords: "webhook ntfy pushover push http post",
          onLabel: "Enabled",
          offLabel: "Disabled",
          useControl: () =>
            useDraftField(
              (s) => !!s.webhook?.enabled,
              (enabled, l) => ({ webhook: { ...l.webhook, enabled } }),
            ),
        }),
        segmented<"ntfy" | "pushover">({
          id: "notifications.webhook.kind",
          label: "Provider",
          description: "Which service the webhook speaks.",
          keywords: "webhook ntfy pushover",
          useControl: () => {
            const field = useDraftField(
              (s) => s.webhook?.kind ?? "ntfy",
              (kind: "ntfy" | "pushover", l) => ({ webhook: { ...l.webhook, kind } }),
            );
            const off = useWebhookOff();
            if (!field) return null;
            return {
              ...field,
              disabled: off,
              segments: [
                { value: "ntfy", label: "ntfy" },
                { value: "pushover", label: "Pushover" },
              ],
            };
          },
        }),
        text({
          id: "notifications.webhook.url",
          label: "Webhook URL",
          description: "Where push events POST.",
          keywords: "webhook url endpoint ntfy topic",
          mono: true,
          useControl: () => {
            const field = useDraftField(
              (s) => s.webhook?.url ?? "",
              (url, l) => ({ webhook: { ...l.webhook, url } }),
            );
            const off = useWebhookOff();
            return field && { ...field, disabled: off, placeholder: "https://ntfy.sh/your-topic" };
          },
        }),
      ]),
    ],
  };
}
