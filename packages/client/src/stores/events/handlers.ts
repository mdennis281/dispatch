import type { WsServerEvent } from "@dispatch/shared";

/** What to do for each event the server can send, by its type. */
export type Handlers = {
  [T in WsServerEvent["type"]]: (evt: Extract<WsServerEvent, { type: T }>) => void;
};
