/**
 * What the app does for each event the server sends. `lib/ws.ts` calls
 * `applyServerEvent` for every frame. The handlers are in `events/`, one file per
 * domain, because every feature used to add its case to one switch here and
 * parallel branches kept meeting in it.
 *
 * To add an event, write its handler in its domain's file. One without a handler
 * does not compile.
 */
import type { WsServerEvent } from "@dispatch/shared";
import { publishServerEvent } from "../lib/eventTap.js";
import { appEvents } from "./events/app.js";
import { attentionEvents } from "./events/attention.js";
import { chatEvents } from "./events/chats.js";
import { processEvents } from "./events/processes.js";
import { projectEvents } from "./events/projects.js";
import type { Handlers } from "./events/handlers.js";

type Handle = (evt: WsServerEvent) => void;

/**
 * Put together on the first event and not while this file loads. The handlers
 * reach `lib/ws.ts`, which reaches back here, so a domain's table can still be
 * unset at that point, and spreading it then loses every handler in it.
 *
 * A `Map`, because a lookup in a plain object also finds what every object has:
 * an unknown type named `hasOwnProperty` would be called, and throw.
 */
let handlers: Map<string, Handle> | undefined;
function handlerFor(type: string): Handle | undefined {
  if (!handlers) {
    const all: Handlers = {
      ...chatEvents,
      ...attentionEvents,
      ...projectEvents,
      ...processEvents,
      ...appEvents,
    };
    // Each is filed under its own event's type, which the compiler cannot follow
    // through a lookup.
    handlers = new Map(Object.entries(all) as [string, Handle][]);
  }
  return handlers.get(type);
}

/**
 * The one reducer: apply a server event to the stores, then hand the frame to
 * the event tap (lib/eventTap) for plugin code. The tap runs AFTER the handler
 * so a listener reads the stores as they are once the event has landed.
 */
export function applyServerEvent(evt: WsServerEvent): void {
  const handle = handlerFor(evt.type);
  // Absent only for a type this build does not know.
  if (typeof handle === "function") handle(evt);
  publishServerEvent(evt);
}
