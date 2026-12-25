/**
 * The registry an app gets when nobody hands it one. A module of its own so the
 * tests can put a quiet one in its place, see `real-providers.setup.ts`.
 */
import { HarnessRegistry } from "./index.js";

export const defaultRegistry = (): HarnessRegistry => new HarnessRegistry();
