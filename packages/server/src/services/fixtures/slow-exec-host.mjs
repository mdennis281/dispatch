/**
 * The real helper on a machine where every process start takes 800 ms.
 *
 * A slow `CreateProcess` cannot be asked for, so `spawn` is wrapped in a sleep
 * that holds the thread the same way. It has to be in place before execa binds it.
 */
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

const real = cp.spawn;
cp.spawn = (...args) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
  return real(...args);
};
syncBuiltinESMExports();
await import("../exec-host.mjs");
