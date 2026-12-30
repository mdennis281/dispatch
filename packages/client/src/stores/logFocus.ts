import { create } from "zustand";
import { openAppSettings, useView } from "./view.js";

/**
 * The request the server log is being opened on, from an error toast to
 * Settings → Server log. A hand-over and not a setting: the viewer takes it into
 * its own filters and clears it, so coming back to the page later starts fresh.
 */
interface LogFocusStore {
  reqId: string | null;
  taken: () => void;
}

export const useLogFocus = create<LogFocusStore>((set) => ({
  reqId: null,
  taken: () => set({ reqId: null }),
}));

/** Show one request's lines in Settings → Server log. */
export function openRequestLog(reqId: string): void {
  useLogFocus.setState({ reqId });
  // An overlay covers the page, and a tap that opens something underneath looks
  // like a tap that did nothing. The phone's chat list and Ship/Run pane are not
  // drawn while settings is up, so they stay as they are for the way back.
  useView.getState().closeOverlay();
  openAppSettings("logs");
}
