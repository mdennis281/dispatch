/**
 * The plain-text tool reply every manager MCP tool module answers with. Its own
 * module rather than an export of manager-mcp.ts: the tool modules import that
 * file for TYPES only, and a value import would turn its import of them into a
 * load-order cycle.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export function textResult(text: string, isError = false): CallToolResult {
  return { content: [{ type: "text", text }], isError };
}
