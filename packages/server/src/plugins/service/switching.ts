/**
 * One switch of a plugin at a time: on, off, installed, updated, removed. Switched on while
 * its switch-off was still running, a plugin was found "active" and asked for no restart,
 * and its row went on saying "active" when the switch-off had stopped it.
 *
 * It says so once the last one under way is over, and not after each: one that restarts a
 * plugin starts what depends on it in turn, and a tab told in between would take down the
 * browser halves of those that are about to come back.
 */
import { KeyedMutex } from "../../store/fsq.js";

export class PluginSwitching {
  private readonly turns = new KeyedMutex();
  private underWay = 0;

  constructor(private readonly settled: () => void) {}

  async run<T>(id: string, task: () => Promise<T>): Promise<T> {
    this.underWay++;
    try {
      return await this.turns.run(id, task);
    } finally {
      if (--this.underWay === 0) this.settled();
    }
  }
}
