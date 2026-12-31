/** Above the box: the messages queued to wake this chat, when each is due, and a way to cancel it. */
import { useEffect, useState } from "react";
import { AlarmClock, X } from "lucide-react";
import type { ChatWake } from "@dispatch/shared";
import { api } from "../../../lib/api.js";
import { untilShort } from "../../../lib/format.js";
import { plainTitle } from "../rows/PeerChatRef.js";
import { useChats } from "../../../stores/chats.js";
import { useNotices } from "../../../stores/notices.js";
import { loadWakes, useWakes } from "../../../stores/wakes.js";
import { Chip } from "../../ui/Chip.js";
import { IconButton } from "../../ui/IconButton.js";
import { ReadOnlyDisabled } from "../../ui/ReadOnly.js";

/** "3:00 PM" today, "Thu, Jan 2, 3:00 PM" any other day. */
function dueText(at: number, now: number): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (d.toDateString() === new Date(now).toDateString()) return time;
  return `${d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })}, ${time}`;
}

export function WakeNotices({ chatId }: { chatId: string }) {
  const wakes = useWakes((s) => s.byChat[chatId]);
  const [now, setNow] = useState(() => Date.now());

  // Events keep it current from here; a reconnect re-reads it (stores/hydrate.ts).
  useEffect(() => void loadWakes(chatId), [chatId]);
  useEffect(() => {
    if (!wakes) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, [wakes]);

  if (!wakes) return null;
  return (
    <ul aria-label="Queued wake messages" className="mb-2 max-h-32 space-y-1 overflow-y-auto">
      {wakes.map((w) => <WakeRow key={w.id} wake={w} now={now} />)}
    </ul>
  );
}

function WakeRow({ wake, now }: { wake: ChatWake; now: number }) {
  const [busy, setBusy] = useState(false);
  const live = useChats((s) => s.byId[wake.fromChatId]?.title);
  const from = wake.fromChatId === wake.chatId ? null : plainTitle(live ?? wake.fromTitle ?? "another chat");
  const cancel = async () => {
    setBusy(true);
    try {
      await api.chats.cancelWake(wake.chatId, wake.id);
    } catch (err) {
      setBusy(false);
      useNotices.getState().push({
        level: "error",
        text: "Couldn't cancel the queued message",
        detail: err instanceof Error ? err.message : String(err),
      });
      void loadWakes(wake.chatId);
    }
  };
  const status = wake.lastError
    ? `retrying: ${wake.lastError}`
    : wake.at <= now
      ? "due, sends when this chat is free"
      : `in ${untilShort(wake.at, now)}`;
  return (
    <li className="flex items-center gap-2 text-xs">
      <Chip icon={<AlarmClock />} className="shrink-0">{dueText(wake.at, now)}</Chip>
      <span className="min-w-0 flex-1 truncate text-secondary" title={wake.message}>
        {from && <span className="text-muted">From {from}: </span>}
        {wake.message}
      </span>
      <span className="max-w-[45%] shrink-0 truncate text-muted" title={status}>{status}</span>
      <ReadOnlyDisabled>
        <IconButton tip="Cancel this queued message" disabled={busy} onClick={() => void cancel()}>
          <X />
        </IconButton>
      </ReadOnlyDisabled>
    </li>
  );
}
