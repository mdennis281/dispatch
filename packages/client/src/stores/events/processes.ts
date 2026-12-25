/** What a chat or project started: sub-apps and terminals. */
import { useRunners } from "../runners.js";
import { useTerminals } from "../terminals.js";
import type { Handlers } from "./handlers.js";

export const processEvents = {
  "runner-log": (evt) => {
    useRunners.getState().appendLog(evt.runnerId, {
      stream: evt.stream,
      line: evt.line,
      ts: evt.ts,
    });
  },

  "runner-update": (evt) => {
    useRunners.getState().upsert(evt.runner);
  },

  "terminal-update": (evt) => {
    useTerminals.getState().upsert(evt.terminal);
  },

  "terminal-output": (evt) => {
    useTerminals.getState().appendLine(evt.terminalId, {
      stream: evt.stream,
      chunk: evt.chunk,
      ts: evt.ts,
    });
  },

  "terminal-closed": (evt) => {
    useTerminals.getState().close(evt.terminalId);
  },

  "terminal-backends": (evt) => {
    useTerminals.getState().setBackends(evt.backends, evt.ports);
  },
} satisfies Partial<Handlers>;
