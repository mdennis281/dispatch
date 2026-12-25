/**
 * Runner rows and their output lines (`runner`, `runner_line`).
 */
import { RunnerInstanceSchema, RunnerLogLineSchema, type RunnerInstance, type RunnerLogLine } from "@dispatch/shared";
import { StateTable } from "./state-table.js";

export class RunnerTable extends StateTable {
  async listRunners(): Promise<RunnerInstance[]> {
    return this.rows("SELECT body FROM runner ORDER BY seq").map((r) =>
      RunnerInstanceSchema.parse(JSON.parse(r.body as string)),
    );
  }
  async getRunner(id: string): Promise<RunnerInstance | null> {
    const row = this.db.prepare("SELECT body FROM runner WHERE id = ?").get(id);
    return row ? RunnerInstanceSchema.parse(JSON.parse(row.body as string)) : null;
  }
  async saveRunner(runner: RunnerInstance): Promise<RunnerInstance> {
    const validated = RunnerInstanceSchema.parse(runner);
    // ON CONFLICT leaves `seq` alone, so re-saving a runner doesn't move it to
    // the end of the roster the way a rewritten JSON array would.
    this.db
      .prepare(
        "INSERT INTO runner (id, body) VALUES (?, ?)" +
          " ON CONFLICT(id) DO UPDATE SET body = excluded.body",
      )
      .run(validated.id, JSON.stringify(validated));
    return validated;
  }
  async appendRunnerLog(
    runnerId: string,
    line: RunnerLogLine,
    maxLines = 2000,
  ): Promise<void> {
    const validated = RunnerLogLineSchema.parse(line);
    this.db.tx(() => {
      this.db
        .prepare("INSERT INTO runner_line (runner_id, ts, stream, line) VALUES (?, ?, ?, ?)")
        .run(runnerId, validated.ts, validated.stream, validated.line);
      // Bound each transcript in the database just like the old memory ring.
      // The OFFSET row is the first one we must discard; a run below the cap
      // makes the subquery empty and the DELETE a no-op.
      this.db
        .prepare(
          "DELETE FROM runner_line WHERE runner_id = ? AND seq <= (" +
            "SELECT seq FROM runner_line WHERE runner_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?" +
            ")",
        )
        .run(runnerId, runnerId, maxLines);
    });
  }
  async listRunnerLogs(runnerId: string): Promise<RunnerLogLine[]> {
    return this.rows(
      "SELECT ts, stream, line FROM runner_line WHERE runner_id = ? ORDER BY seq",
      runnerId,
    ).map((row) => RunnerLogLineSchema.parse(row));
  }
  async deleteRunner(id: string): Promise<void> {
    this.db.tx(() => {
      this.db.prepare("DELETE FROM runner_line WHERE runner_id = ?").run(id);
      this.db.prepare("DELETE FROM runner WHERE id = ?").run(id);
    });
  }
}
