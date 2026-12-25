/** `ctx.bus`: a listener list the test publishes into. */
import type { WsServerEvent, WsServerEventType } from "@dispatch/shared";
import type { PluginContext } from "../../index.js";
import type { TestContext } from "../context.js";

export function fakeEvents() {
  const listeners = new Set<(evt: WsServerEvent) => void>();

  const api: NonNullable<PluginContext["bus"]> = {
    on: <T extends WsServerEventType>(type: T, fn: (evt: Extract<WsServerEvent, { type: T }>) => void) => {
      const wrapped = (evt: WsServerEvent) => {
        if (evt.type === type) fn(evt as Extract<WsServerEvent, { type: T }>);
      };
      listeners.add(wrapped);
      return () => listeners.delete(wrapped);
    },
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };

  const test: Pick<TestContext, "publish" | "listenerCount"> = {
    publish: (evt) => {
      for (const fn of [...listeners]) fn(evt);
    },
    listenerCount: () => listeners.size,
  };

  return { api, test };
}
