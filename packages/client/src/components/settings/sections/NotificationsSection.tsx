import { useCallback, useEffect, useState } from "react";
import { Button } from "../../ui/Button.js";
import { Switch } from "../../ui/Switch.js";
import { useBrowserNotify, notifyUnavailableReason } from "../../../lib/browserNotify.js";
import { useWebPush, pushUnavailableReason } from "../../../lib/webPush.js";
import { api } from "../../../lib/api.js";

/**
 * The two device-level notification CHANNELS — this browser's push
 * registration and its in-page toasts. Each is a card with its own buttons
 * (enable, test, turn off) rather than one value, so they are custom settings;
 * the filters and the webhook are plain ones (definitions/notifications).
 *
 * Both are per-DEVICE: the permission a notification depends on is granted per
 * origin per browser, so "on" can only ever mean "on here".
 */


/* ------------------------------------------------------------------ push */

/**
 * Server-sent Web Push. The only notification path that reaches a phone: iOS
 * suspends a backgrounded home-screen app, so the in-page toast below can never
 * fire there.
 */
export function PushNotifications() {
  const state = useWebPush((s) => s.state);
  const busy = useWebPush((s) => s.busy);
  const error = useWebPush((s) => s.error);
  const notice = useWebPush((s) => s.notice);
  const enable = useWebPush((s) => s.enable);
  const disable = useWebPush((s) => s.disable);
  const test = useWebPush((s) => s.test);
  const hydrate = useWebPush((s) => s.hydrate);
  const unavailable = pushUnavailableReason();

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  return (
    <div className="rounded-md border border-line bg-inset/40 px-2.5 py-2">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium text-secondary">Push notifications</span>
        {unavailable ? null : state === "subscribed" ? (
          <div className="flex items-center gap-1.5">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void test()}>
              {busy ? "Sending…" : "Send test"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void disable()}>
              Turn off
            </Button>
          </div>
        ) : (
          <Button size="sm" disabled={busy} onClick={() => void enable()}>
            {busy ? "Enabling…" : "Enable"}
          </Button>
        )}
      </div>
      {/* Server-sent, so they arrive with the app closed — the only kind that
          works on iPhone/iPad, where iOS suspends a backgrounded web app and a
          suspended app can't raise a toast. */}
      <p className="mt-1 text-xs leading-snug text-faint">
        {unavailable ??
          (state === "subscribed"
            ? "This device is registered and gets notifications even with Dispatch closed."
            : "Arrive even with Dispatch closed. The only kind that works on iPhone and iPad.")}
      </p>
      {error ? <p className="mt-1 text-xs leading-snug text-warn">{error}</p> : null}
      {notice && !error ? (
        <p className="mt-1 text-xs leading-snug text-faint">{notice}</p>
      ) : null}
      {unavailable ? null : <PushDevices />}
    </div>
  );
}

type PushDevice = Awaited<ReturnType<typeof api.push.devices>>[number];

/** The server's fingerprint of an endpoint (routes/push.ts), so this device can find itself. */
async function fingerprint(endpoint: string): Promise<string | null> {
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0"))
      .join("")
      .slice(0, 12);
  } catch {
    return null; // no SubtleCrypto (insecure origin) — every row just gets a Remove
  }
}

/**
 * Every registration the server will push to.
 *
 * Exists because a registration can outlive anything that could retune it: a
 * reinstalled home-screen app gets a new endpoint AND a new device id, so the old
 * entry keeps receiving pushes under the filters it was registered with — the
 * "PR review ping with review muted" report — and only a human can say that the
 * second "iPhone" in this list is the same phone.
 */
function PushDevices() {
  const endpoint = useWebPush((s) => s.endpoint);
  const [devices, setDevices] = useState<PushDevice[] | null>(null);
  const [self, setSelf] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);

  const load = useCallback(() => {
    api.push.devices().then(setDevices, () => setDevices(null));
  }, []);
  useEffect(load, [load, endpoint]);
  useEffect(() => {
    if (endpoint) void fingerprint(endpoint).then(setSelf);
    else setSelf(null);
  }, [endpoint]);

  if (!devices?.length) return null;

  const remove = async (id: string) => {
    setRemoving(id);
    try {
      await api.push.removeDevice(id);
    } catch {
      /* already gone — the reload below shows the truth either way */
    } finally {
      setRemoving(null);
      load();
    }
  };

  return (
    <div className="mt-2 border-t border-line pt-2">
      <span className="text-xs font-medium text-faint">Registered devices</span>
      <ul className="mt-1 space-y-1">
        {devices.map((d) => (
          <li key={d.id} className="flex items-center justify-between gap-3 text-xs">
            <span className="min-w-0 truncate text-secondary">
              {d.label ?? "Device"}
              <span className="text-faint">
                {d.id === self ? " · this device" : ` · last seen ${new Date(d.updatedAt).toLocaleDateString()}`}
              </span>
            </span>
            {d.id === self ? null : (
              <Button
                size="sm"
                variant="ghost"
                disabled={removing === d.id}
                onClick={() => void remove(d.id)}
              >
                {removing === d.id ? "Removing…" : "Remove"}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ---------------------------------------------------------- in-page toast */

export function DesktopNotifications() {
  const enabled = useBrowserNotify((s) => s.enabled);
  const permission = useBrowserNotify((s) => s.permission);
  const setEnabled = useBrowserNotify((s) => s.setEnabled);
  const request = useBrowserNotify((s) => s.request);
  const unavailable = notifyUnavailableReason();

  return (
    <div className="rounded-md border border-line bg-inset/40 px-2.5 py-2">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium text-secondary">Desktop notifications</span>
        {unavailable || permission === "unsupported" ? null : permission === "granted" ? (
          <Switch checked={enabled} onChange={setEnabled} label={enabled ? "On" : "Muted"} />
        ) : permission === "denied" ? (
          <span className="text-xs text-warn">Blocked</span>
        ) : (
          <Button size="sm" onClick={() => void request()}>
            Enable
          </Button>
        )}
      </div>
      <p className="mt-1 text-xs leading-snug text-faint">
        {unavailable ??
          (permission === "denied"
            ? "You blocked notifications for this origin — re-allow them in the browser's site settings, then reopen this page."
            : "Shown while Dispatch is open but not focused. Clicking one opens the chat.")}
      </p>
    </div>
  );
}
