import { startLiveData, useConnection } from "../stores/index.js";
import { isSignedOut, useAuth } from "../stores/auth.js";
import { ws } from "./ws.js";
import { startClientPlugins } from "../plugins/start.js";
import { startTtsFeeder } from "./ttsFeeder.js";

let started = false;

/**
 * Tie the connection to the session, for as long as the tab lives.
 *
 * Signed out: `AuthGate` draws the sign-in form by itself, so what is left is to
 * stop. The socket used to be reopened forever against a server that had already
 * said no, with the connecting screen on top of the form.
 *
 * Signed in again, here or through the service worker: carry on. The stores were
 * never dropped, so the person is back on the chat and the page they were on.
 *
 * The shell only. A popup has no sign-in form to stop at, and comes back by
 * retrying once the main window has signed in.
 */
function followSession(): void {
  useAuth.subscribe((state, previous) => {
    const out = isSignedOut(state);
    if (out === isSignedOut(previous)) return;
    if (out) ws.close();
    else ws.reopen();
  });
}

/**
 * Idempotent because first-run setup can enable auth after the open shell booted,
 * and because signing in again after the session ended comes back through here.
 *
 * `shell` is the full app, as opposed to the detached log popup, which calls
 * this too (it needs the socket) and must load neither plugins nor the TTS
 * feeder: it has no composer, no settings rail and no chat to read aloud,
 * and a plugin control registering into a window with nowhere to draw it is
 * a toast about nothing. Both only run once the auth gate has let the app
 * through — this is the chokepoint for boot and for sign-in alike.
 */
export function startLiveApp(opts: { shell?: boolean } = {}): void {
  if (started) {
    // A new token from the service worker: worth not sitting out a backoff for.
    ws.connect();
    return;
  }
  started = true;
  if (opts.shell) {
    followSession();
    startTtsFeeder();
    startClientPlugins();
  }
  // Published to the store so `ConnectingScreen` can tell "we're trying and
  // failing" from "we haven't started" — the latter is what sitting on the
  // sign-in form looks like, and diagnosing a connection nobody asked for yet
  // would put a fault screen over a healthy server.
  useConnection.getState().noteLiveStarted();
  startLiveData();
  ws.connect();
}
