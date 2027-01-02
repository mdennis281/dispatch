/** Asking a plugin what it is busy with (`inUse`). */
import { errorMessage, type PluginUse } from "@dispatch/shared";
import { withBudget } from "./budget.js";
import type { PluginRecord } from "./record.js";

/** It answers from memory, and a dialog waits for it. */
const IN_USE_BUDGET_MS = 2_000;

/**
 * Undefined when it does not say: it has no such hook, or the hook failed or took too long.
 * One without server code has nothing to be busy with.
 */
export async function askInUse(rec: PluginRecord | undefined, log: (line: string) => void): Promise<PluginUse[] | undefined> {
  if (!rec?.manifest?.server) return [];
  const ask = rec.module?.inUse;
  if (!ask) return undefined;
  try {
    const said = await withBudget(Promise.resolve().then(() => ask.call(rec.module)), IN_USE_BUDGET_MS, "inUse()");
    return said.map(({ what, chatId }) => ({ what: String(what), ...(typeof chatId === "string" ? { chatId } : {}) }));
  } catch (err) {
    log(`[dispatch] plugin "${rec.id}" inUse failed: ${errorMessage(err)}`);
    return undefined;
  }
}
