/** Where a chat's terminals may run, as the registry is told it and answers it. */

/** The `terminalLocations` lists, raw: `resolveTerminalLocations` decides which one speaks. */
export interface AllowedLocationLayers {
  project?: string[];
  app?: string[];
  /** A layer could not be read, so a missing list may not mean "no list". */
  unreadable?: boolean;
}

/** Where a chat's new terminals go, and where they could. */
export interface ChatTerminalLocation {
  current: string;
  /** What it would be without the chat's own pin. */
  inherited: string;
  pinned: boolean;
  options: { id: string; label: string; unavailable?: string }[];
}
