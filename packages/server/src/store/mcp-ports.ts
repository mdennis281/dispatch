/**
 * Which port each project's MCP server has (`mcp_port_lease`).
 */
import { McpPortLeaseSchema, type McpPortLease } from "@dispatch/shared";
import type { StateDb } from "./db.js";
import type { KeyedMutex } from "./fsq.js";
import { decodeRow, StateTable } from "./state-table.js";

export class McpPortTable extends StateTable {
  /** `facade` is the Store's own method, so that one replaced there is used here too. */
  constructor(
    db: StateDb,
    private readonly mutex: KeyedMutex,
    private readonly facade: Pick<McpPortTable, "listMcpPortLeases">,
  ) {
    super(db);
  }

  async listMcpPortLeases(): Promise<McpPortLease[]> {
    // Tolerate a partially-corrupt store: a bad row costs one lease (re-leased on
    // next use), where a throw would cost every session in every project.
    return this.rows("SELECT body FROM mcp_port_lease ORDER BY seq").flatMap((r) => {
      const lease = decodeRow(McpPortLeaseSchema, r.body);
      return lease ? [lease] : [];
    });
  }

  /**
   * Replace the whole lease list under one lock. Allocation must see a
   * consistent view — two concurrent sessions each picking "the lowest free
   * port" from a stale read would pick the SAME one.
   *
   * Still a whole-list replace rather than a row diff, because that is genuinely
   * the shape of the operation: `fn` is handed every lease and returns the set
   * that should exist afterwards. The rows are tiny and there are a handful of
   * them; inventing a per-row key the allocator doesn't have would buy nothing.
   *
   * The MUTEX survives here where every other map dropped it, because `fn` is
   * allowed to be async (the allocator probes sockets) and a synchronous
   * transaction cannot be held across an await. So the transaction covers only
   * the replace, and the mutex covers the read/compute/write triple.
   */
  async updateMcpPortLeases<T>(
    fn: (leases: McpPortLease[]) => { leases: McpPortLease[]; result: T } | Promise<{ leases: McpPortLease[]; result: T }>,
  ): Promise<T> {
    return this.mutex.run("mcp-ports", async () => {
      const current = await this.facade.listMcpPortLeases();
      const { leases, result } = await fn(current);
      const validated = leases.map((l) => McpPortLeaseSchema.parse(l));
      this.db.tx(() => {
        this.db.prepare("DELETE FROM mcp_port_lease").run();
        const ins = this.db.prepare("INSERT INTO mcp_port_lease (body) VALUES (?)");
        for (const lease of validated) ins.run(JSON.stringify(lease));
      });
      return result;
    });
  }
}
