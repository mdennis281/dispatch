/** `ctx.tools`: what the plugin registers, and the agent's side that calls it. */
import type { PluginTool } from "@dispatch/shared";
import {
  PLUGIN_TOOL_LIMITS,
  PLUGIN_TOOL_NAME_PATTERN,
  normalizePluginToolResult,
  pluginToolError,
  pluginToolQualifiedName,
  pluginToolThrown,
} from "@dispatch/shared";
import type { PluginContext } from "../../index.js";
import type { TestContext } from "../context.js";
import type { TestContextOptions } from "../options.js";

export function fakeTools(opts: TestContextOptions, id: string) {
  const registeredTools = new Map<string, PluginTool>();

  const api: NonNullable<PluginContext["tools"]> = {
    register: (tool) => {
      const t = tool as PluginTool;
      if (!t || typeof t !== "object") throw new Error("tools.register: a tool is an object");
      if (typeof t.name !== "string" || !PLUGIN_TOOL_NAME_PATTERN.test(t.name)) {
        throw new Error(`tools.register: name must match ${PLUGIN_TOOL_NAME_PATTERN} (lower snake case)`);
      }
      const qualified = pluginToolQualifiedName(id, t.name);
      if (qualified.length > PLUGIN_TOOL_LIMITS.qualifiedNameLength) {
        throw new Error(
          `tools.register: "${qualified}" is ${qualified.length} characters; the agent-facing name may be at most ${PLUGIN_TOOL_LIMITS.qualifiedNameLength}`,
        );
      }
      if (typeof t.description !== "string" || !t.description.trim()) {
        throw new Error(`tools.register: ${t.name} needs a description`);
      }
      if (t.description.length > PLUGIN_TOOL_LIMITS.descriptionLength) {
        throw new Error(`tools.register: ${t.name}'s description is over ${PLUGIN_TOOL_LIMITS.descriptionLength} characters`);
      }
      if (typeof t.handler !== "function") throw new Error(`tools.register: ${t.name} needs a handler`);
      if (t.inputSchema !== undefined && t.inputSchema?.type !== "object") {
        throw new Error(`tools.register: ${t.name}'s inputSchema must be a JSON Schema with type "object"`);
      }
      if (registeredTools.has(t.name)) throw new Error(`tools.register: "${t.name}" is already registered; unregister it first`);
      if (registeredTools.size >= PLUGIN_TOOL_LIMITS.toolsPerPlugin) {
        throw new Error(`tools.register: at most ${PLUGIN_TOOL_LIMITS.toolsPerPlugin} tools per plugin`);
      }
      registeredTools.set(t.name, t);
      return () => {
        if (registeredTools.get(t.name) === t) registeredTools.delete(t.name);
      };
    },
  };

  const test: TestContext["tools"] = {
    list: () => [...registeredTools.keys()].sort(),
    get: (name) => {
      const t = registeredTools.get(name);
      if (!t) return undefined;
      return {
        name: t.name,
        qualifiedName: pluginToolQualifiedName(id, t.name),
        description: t.description,
        inputSchema: t.inputSchema ?? { type: "object", properties: {} },
      };
    },
    call: async (name, args = {}, call = {}) => {
      const t = registeredTools.get(name);
      if (!t) return pluginToolError(`The tool ${name} is no longer available`);
      try {
        const out = await t.handler(args, {
          chatId: "test-chat",
          signal: new AbortController().signal,
          ...call,
        });
        // The HOST's normalizer and error text, from shared: a result the
        // host would cut or refuse is cut or refused here too.
        return normalizePluginToolResult(out, opts.name ?? id);
      } catch (err) {
        return pluginToolThrown(err, opts.name ?? id);
      }
    },
  };

  return { api, test };
}
