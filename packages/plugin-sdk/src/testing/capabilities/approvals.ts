/** `ctx.approvals`: cards answered by the test's `approve`. */
import type { PluginApprovalResult } from "@dispatch/shared";
import {
  PLUGIN_APPROVAL_DEFAULT_TIMEOUT_SECONDS,
  PLUGIN_APPROVAL_LIMITS,
  PLUGIN_APPROVAL_MAX_TIMEOUT_SECONDS,
} from "@dispatch/shared";
import type { PluginContext } from "../../index.js";
import type { TestContext } from "../context.js";
import type { TestContextOptions } from "../options.js";

export function fakeApprovals(opts: TestContextOptions) {
  const approvalLog: TestContext["approvals"] = [];

  const api: NonNullable<PluginContext["approvals"]> = {
    // The host's refusals, so a plugin's error path is exercised here too.
    request: async (chatId, req) => {
      if (typeof chatId !== "string" || !chatId) throw new Error("approvals.request: chatId is required");
      const title = typeof req?.title === "string" ? req.title.trim() : "";
      if (!title) throw new Error("approvals.request: title is required");
      for (const [key, max] of Object.entries(PLUGIN_APPROVAL_LIMITS)) {
        const v = key === "title" ? title : (req as unknown as Record<string, unknown>)[key];
        if (v === undefined) continue;
        if (typeof v !== "string") throw new Error(`approvals.request: ${key} must be a string`);
        if (v.length > max) throw new Error(`approvals.request: ${key} is over ${max} characters`);
      }
      const timeoutSeconds = req.timeoutSeconds ?? PLUGIN_APPROVAL_DEFAULT_TIMEOUT_SECONDS;
      if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > PLUGIN_APPROVAL_MAX_TIMEOUT_SECONDS) {
        throw new Error(`approvals.request: timeoutSeconds must be above 0 and at most ${PLUGIN_APPROVAL_MAX_TIMEOUT_SECONDS}`);
      }
      if (req.signal?.aborted) return { decision: "cancelled", at: Date.now() };
      const entry: TestContext["approvals"][number] = { chatId, request: req };
      approvalLog.push(entry);
      const scripted = Promise.resolve(opts.approve ? opts.approve(chatId, req) : ("timeout" as const)).then(
        (a): PluginApprovalResult => {
          const r = typeof a === "string" ? { decision: a } : a;
          // As on the host: a name only on an answer a person gave.
          const named = r.decision === "approved" || r.decision === "denied";
          return { decision: r.decision, ...(named && r.by ? { by: r.by } : {}), at: Date.now() };
        },
      );
      const withdrawn = new Promise<PluginApprovalResult>((resolve) => {
        req.signal?.addEventListener("abort", () => resolve({ decision: "cancelled", at: Date.now() }), {
          once: true,
        });
      });
      entry.result = await Promise.race([scripted, withdrawn]);
      return entry.result;
    },
  };

  return { api, log: approvalLog };
}
