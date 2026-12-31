/**
 * The turns spawned agents have running. Each lives on a thread of its own, so
 * interrupting the root turn leaves them working — and once the root's turn has
 * ended, they are all there is to stop.
 */
import type { CodexConnection, RpcFrame } from "./rpc.js";

export class ChildTurns {
  private readonly open = new Map<string, string>();

  /** Read off every frame of a child thread: one can be subscribed to after its `turn/started`. */
  note(threadId: string, frame: RpcFrame): void {
    const params = frame.params as { turnId?: unknown; turn?: { id?: unknown } } | undefined;
    if (frame.method === "turn/completed") {
      this.open.delete(threadId);
      return;
    }
    const id = params?.turn?.id ?? params?.turnId;
    if (typeof id === "string") this.open.set(threadId, id);
  }

  /** Each stopped one ends with a `turn/completed` of its own, which reports the run as stopped. */
  async interrupt(conn: Pick<CodexConnection, "call">, signal?: AbortSignal): Promise<void> {
    // Settled: one that has just finished refuses, and must not spare the rest.
    await Promise.allSettled(
      [...this.open].map(([threadId, turnId]) => conn.call("turn/interrupt", { threadId, turnId }, signal)),
    );
  }
}
