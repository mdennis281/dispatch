/** What `ctx.providers` does to the host: a provider comes with its plugin, and goes with it. */
import type { ProviderDescriptor } from "@dispatch/shared";
import type { EventBus } from "../../bus.js";
import type { Harness, HarnessRegistry } from "../../harness/index.js";
import { logger } from "../../log.js";
import type { ProviderLogins } from "../provider-logins.js";
import type { SessionBroker } from "../session-broker.js";

const log = logger("services");

export interface ProviderHostDeps {
  bus: Pick<EventBus, "publish">;
  broker: Pick<SessionBroker, "providerSwitchedOff">;
  harnesses: Pick<HarnessRegistry, "register" | "unregister">;
  logins: Pick<ProviderLogins, "refresh" | "forget">;
  /** The server is shutting down, and takes the plugins with it. */
  goingDown: () => boolean;
}

/**
 * Announced on the bus either way: a chat's provider-unavailable state is derived from the registered list, so an open
 * tab re-reads it here, and a chat on a plugin that was just re-enabled recovers without a reload (#426).
 */
export function providerHost({ bus, broker, harnesses, logins, goingDown }: ProviderHostDeps) {
  return {
    register(harness: Harness, descriptor: ProviderDescriptor): void {
      harnesses.register(harness, descriptor);
      bus.publish({ type: "providers-changed" });
      // Learn its login in the background, before anyone sends: a probe only for a provider that is registered, so a
      // disabled plugin's CLI is never spawned (#422).
      void logins.refresh(harness.kind).catch(log.swallow("provider login probe failed", { harness: harness.kind }));
    },
    async unregister(kind: string): Promise<void> {
      // The registry drops it before this call returns, so nothing more starts on it. The chats are ended in the same
      // tick, or what the provider's runtimes say as they go would be reported as well.
      const gone = harnesses.unregister(kind);
      // Not in a shutdown: the list of what the next boot resumes is taken after this, and a chat that had just been
      // ended here would not be on it.
      await Promise.all([gone, goingDown() ? undefined : broker.providerSwitchedOff(kind)]);
      logins.forget(kind);
      bus.publish({ type: "providers-changed" });
    },
  };
}
