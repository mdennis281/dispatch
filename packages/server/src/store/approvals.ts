/**
 * How each plugin approval request ended (`approval_audit`). Rows are only ever
 * added.
 */
import type { PluginApprovalDecision } from "@dispatch/shared";
import { StateTable } from "./state-table.js";

/** One settled plugin approval request — a row of the `approval_audit` table. */
export interface ApprovalAuditRow {
  requestId: string;
  pluginId: string;
  chatId: string;
  projectId?: string;
  title: string;
  command?: string;
  cwd?: string;
  machine?: string;
  decision: PluginApprovalDecision;
  /** The account that answered; absent for `timeout`/`cancelled` and on installs without sign-in. */
  by?: string;
  requestedAt: number;
  decidedAt: number;
}

export class ApprovalAuditTable extends StateTable {
  /** Record how one plugin approval request ended. A second write for the same request is ignored. */
  async appendApprovalAudit(row: ApprovalAuditRow): Promise<void> {
    this.db
      .prepare(
        "INSERT INTO approval_audit (request_id, plugin, chat_id, project_id, title, command, cwd, machine," +
          " decision, by, requested_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)" +
          " ON CONFLICT(request_id) DO NOTHING",
      )
      .run(
        row.requestId,
        row.pluginId,
        row.chatId,
        row.projectId ?? null,
        row.title,
        row.command ?? null,
        row.cwd ?? null,
        row.machine ?? null,
        row.decision,
        row.by ?? null,
        row.requestedAt,
        row.decidedAt,
      );
  }

  /** The audit trail, newest first. */
  async listApprovalAudit(q: { pluginId?: string; chatId?: string; limit?: number } = {}): Promise<ApprovalAuditRow[]> {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (q.pluginId) {
      where.push("plugin = ?");
      params.push(q.pluginId);
    }
    if (q.chatId) {
      where.push("chat_id = ?");
      params.push(q.chatId);
    }
    params.push(Math.max(1, Math.min(q.limit ?? 200, 1000)));
    return this.rows(
      `SELECT * FROM approval_audit${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY seq DESC LIMIT ?`,
      ...params,
    ).map((r) => ({
      requestId: r.request_id as string,
      pluginId: r.plugin as string,
      chatId: r.chat_id as string,
      ...(r.project_id != null ? { projectId: r.project_id as string } : {}),
      title: r.title as string,
      ...(r.command != null ? { command: r.command as string } : {}),
      ...(r.cwd != null ? { cwd: r.cwd as string } : {}),
      ...(r.machine != null ? { machine: r.machine as string } : {}),
      decision: r.decision as PluginApprovalDecision,
      ...(r.by != null ? { by: r.by as string } : {}),
      requestedAt: Number(r.requested_at),
      decidedAt: Number(r.decided_at),
    }));
  }
}
