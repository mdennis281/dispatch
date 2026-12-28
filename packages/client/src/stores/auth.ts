import { create } from "zustand";
import type { AuthSessionResponse, AuthStatus, AuthUserSummary } from "@dispatch/shared";
import { failureOf } from "../lib/apiError.js";

interface AuthStore {
  ready: boolean;
  status: AuthStatus | null;
  /**
   * `initializeAuth` could not reach the server, so `status` below is a
   * PLACEHOLDER rather than an answer.
   *
   * It has to be a placeholder — the shell needs a shape to render against — but
   * the placeholder says "auth is off", and if auth is in fact on that is a lie
   * with consequences: the app boots an unauthenticated shell whose every
   * control fails, and the WS upgrade is refused with a 401 the browser never
   * surfaces. This flag is how the connecting screen knows to ask again once the
   * server answers, instead of leaving the tab wrong until someone reloads.
   */
  unreachable: boolean;
  accessToken: string | null;
  user: AuthUserSummary | null;
  /**
   * The server said the session is over, and when. `userId` is whose it was, if
   * this tab had somebody signed in: absent, nobody was signed out, the tab just
   * opened without a session. Null again once somebody signs in.
   */
  ended: { at: number; userId?: string } | null;
  applyStatus: (status: AuthStatus) => void;
  markUnreachable: () => void;
  applySession: (session: AuthSessionResponse) => void;
  noteEnded: () => void;
  clear: () => void;
}

function tellWorker(token: string | null): void {
  if (typeof navigator === "undefined") return;
  navigator.serviceWorker?.controller?.postMessage({ type: "auth-token", token });
  navigator.serviceWorker?.ready.then((registration) => registration.active?.postMessage({ type: "auth-token", token })).catch(() => {});
}

let startingOver = false;

/**
 * Somebody else signed in where a session ended. This tab still holds the last
 * person's chats, their cached artifacts and any message that was waiting for
 * the connection, which would now go out under the new person's name. The
 * cookie is already the new person's, so a fresh page is theirs.
 *
 * Imported here and not at the top: the cache reads through `lib/api.ts`, which
 * needs this module first.
 */
async function startOver(): Promise<void> {
  if (startingOver) return;
  startingOver = true;
  try { await (await import("../lib/artifactCache.js")).clearArtifactCacheOnLogout(); }
  finally { location.reload(); }
}

export const useAuth = create<AuthStore>((set, get) => ({
  ready: false, status: null, unreachable: false, accessToken: null, user: null, ended: null,
  applyStatus: (status) => set({ ready: true, status, user: status.user, unreachable: false }),
  markUnreachable: () => set({ unreachable: true }),
  applySession: (session) => {
    // Here, because every way in passes here: the form, the service worker
    // handing on another tab's session, and our own refresh finding their cookie.
    // The current user too: a tab that was asleep never heard its session ended.
    const before = get().user?.id ?? get().ended?.userId;
    if (before && before !== session.user.id) { void startOver(); return; }
    tellWorker(session.accessToken);
    set((state) => ({ accessToken: session.accessToken, user: session.user, ended: null,
      status: state.status ? { ...state.status, user: session.user } : state.status }));
  },
  noteEnded: () => {
    const userId = get().user?.id ?? get().ended?.userId;
    set({ ended: { at: Date.now(), ...(userId ? { userId } : {}) } });
    get().clear();
  },
  clear: () => { tellWorker(null); set((state) => ({ accessToken: null, user: null,
    status: state.status ? { ...state.status, user: null } : state.status })); },
}));

/**
 * Whether the signed-in account is a read-only viewer. False with sign-in off
 * (no user — the person at this computer is the owner) and for owner/member.
 * The server enforces this; the SPA reads it only to stop offering controls
 * that would be refused. See components/ui/ReadOnly.tsx.
 */
export function useReadOnly(): boolean {
  return useAuth((state) => state.user?.role === "viewer");
}

/** Signed out as far as this tab knows: sign-in is on and nobody is. */
export function isSignedOut(state: Pick<AuthStore, "status" | "user">): boolean {
  return state.status?.enabled === true && !state.user;
}

/**
 * What asking for a new access token came to.
 *
 * `unknown` is everything that is not an answer about the session: another tab
 * refreshing at this moment (409), too many attempts (429), a server restarting,
 * and whatever a proxy in front of it says in its own name, 401 included. It
 * used to be read as "signed out" at boot, and once a signed-out tab goes to
 * the sign-in form by itself, a wrong guess costs a password.
 */
type RefreshOutcome = "ok" | "signed-out" | "unknown";

/**
 * How long "the session is over" stands before anybody asks again. The pollers
 * do not know about it, and one signed-out tab asking on every poll used up the
 * refresh allowance of every device behind the same address. Asked again at all
 * because a popup has no sign-in form: it comes back when the main window has
 * signed in.
 */
const ENDED_RECHECK_MS = 30_000;

/**
 * Waits after "another refresh is under way" (409), which the page and the
 * service worker cause each other all day. Its cookie is usually here within
 * the first. Together they outlast the two seconds the server says that for, so
 * if the other answer was lost, ours is taken.
 */
const CONFLICT_WAITS_MS = [50, 300, 900, 1_500];

let refreshInFlight: Promise<RefreshOutcome> | null = null;

/**
 * Turning sign-in off ends every session as well, and a tab that took that for
 * being signed out asked for a password that would not have let it in: with
 * sign-in off nobody gets a ticket. False when it is on, or nobody could say.
 */
export async function noticeSignInOff(): Promise<boolean> {
  try {
    const response = await fetch("/api/auth/status", { credentials: "same-origin" });
    const status = response.ok ? await response.json() as AuthStatus : null;
    if (status?.enabled !== false) return false;
    // Status first: "sign-in on, nobody signed in" is the sign-in form.
    useAuth.getState().applyStatus(status);
    useAuth.getState().clear();
    return true;
  } catch { return false; }
}

async function refreshAttempt(conflicts = 0): Promise<RefreshOutcome> {
  const response = await fetch("/api/auth/refresh", { method: "POST", credentials: "same-origin",
    headers: { "x-dispatch-session": "refresh" } });
  const wait = CONFLICT_WAITS_MS[conflicts];
  if (response.status === 409 && wait !== undefined) {
    await new Promise((resolve) => setTimeout(resolve, wait));
    return refreshAttempt(conflicts + 1);
  }
  if (!response.ok) {
    // `signedOut` is Dispatch's own word for it, on nothing else.
    const body = response.status === 401 ? await response.json().catch(() => null) as { signedOut?: unknown } | null : null;
    if (body?.signedOut !== true) return "unknown";
    if (await noticeSignInOff()) return "ok";
    useAuth.getState().noteEnded();
    return "signed-out";
  }
  useAuth.getState().applySession(await response.json() as AuthSessionResponse);
  return "ok";
}

async function refresh(): Promise<RefreshOutcome> {
  if (refreshInFlight) return refreshInFlight;
  const { ended } = useAuth.getState();
  if (ended && Date.now() - ended.at < ENDED_RECHECK_MS) return "signed-out";
  refreshInFlight = refreshAttempt().finally(() => { refreshInFlight = null; });
  return refreshInFlight;
}

export async function initializeAuth(): Promise<void> {
  try {
    const first = await fetch("/api/auth/status", { credentials: "same-origin" });
    const status = await first.json() as AuthStatus;
    // DON'T PUBLISH THIS ONE YET when a cookie refresh is still to come.
    //
    // `/api/auth/status` is asked without a bearer — there isn't one yet — so a
    // returning user whose refresh cookie is perfectly good gets back
    // `{ enabled: true, user: null }`: signed out, for the two round trips it
    // takes to prove otherwise. Publishing that is not a cosmetic flicker. It is
    // precisely the state `isBootReady` reads as "the sign-in form is the
    // finished screen", and `startBootSplash` LATCHES on the first `true` — so
    // the splash stopped waiting for the REST snapshot on every authenticated
    // load and lifted at `MIN_MS` onto a shell with nothing in it. On loopback
    // the data beat it anyway and nothing showed; over a slow link it is
    // seconds of empty app. Leaving `ready` false until we actually know is
    // what the splash and the "Starting Dispatch…" placeholder are both for.
    if (status.enabled && !status.user) {
      const outcome = await refresh();
      // Not an answer, so not the sign-in form either: `catch` below holds the
      // place, and the connecting screen asks again once the server answers.
      if (outcome === "unknown") throw new Error("the session could not be checked");
      if (outcome === "ok") {
        const token = useAuth.getState().accessToken;
        const response = await fetch("/api/auth/status", { headers: token ? { authorization: `Bearer ${token}` } : undefined });
        if (response.ok) {
          useAuth.getState().applyStatus(await response.json() as AuthStatus);
          return;
        }
        // The re-ask failed, but the REFRESH did not — and that is the one that
        // decides whether there is a session. `applySession` already installed
        // its access token and its user, so publishing the anonymous first
        // answer here would show a signed-in user the sign-in form while
        // holding a perfectly good token, and `main.tsx` would never start the
        // live app. Take the refresh's word for the user and the first status
        // for everything else; the re-ask exists only to pick up fields that
        // may have changed, and losing it costs nothing a reload won't fix.
        const user = useAuth.getState().user;
        if (user) {
          useAuth.getState().applyStatus({ ...status, user });
          return;
        }
      }
      // The refresh itself said no. The first answer was right after all, and
      // the sign-in form is where this goes.
    }
    useAuth.getState().applyStatus(status);
  } catch {
    // Keep the normal reconnecting shell when the server is temporarily down,
    // or could not say whether there is a session —
    // but FLAG it, because this answer is a guess. `ConnectingScreen` re-runs
    // this the moment the server starts answering again, so a tab that booted
    // during an outage ends up with the real auth state rather than this stand-in.
    useAuth.getState().applyStatus({ enabled: false, configured: false, firstRunDismissed: true, user: null });
    useAuth.getState().markUnreachable();
  }
}

/**
 * Whether `input` resolves to this page's own origin. Every caller today hands
 * `sessionFetch` a same-origin path, but nothing enforced it: one absolute URL
 * from a plugin, a rendered asset reference or a future caller and the bearer
 * token — the whole session — would ride along to a third-party host (CodeQL
 * js/request-forgery #65). Fails closed: an unparsable input, or no `location`
 * at all, counts as foreign.
 */
export function isSameOrigin(input: RequestInfo | URL): boolean {
  if (typeof location === "undefined") return false;
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  try {
    return new URL(raw, location.href).origin === location.origin;
  } catch {
    return false;
  }
}

export async function sessionFetch(input: RequestInfo | URL, init: RequestInit = {}, retry = true): Promise<Response> {
  const sameOrigin = isSameOrigin(input);
  const token = useAuth.getState().accessToken;
  const headers = new Headers(init.headers);
  if (token && sameOrigin) headers.set("authorization", `Bearer ${token}`);
  const response = await fetch(input, { ...init, headers, credentials: "same-origin" });
  // A foreign host's 401 says nothing about OUR session — refreshing on it
  // would rotate the refresh cookie on a stranger's say-so and replay the
  // request for nothing.
  if (sameOrigin && response.status === 401 && retry && useAuth.getState().status?.enabled && await refresh() === "ok") {
    return sessionFetch(input, init, false);
  }
  return response;
}

export async function authPost<T>(path: string, body?: unknown): Promise<T> {
  // Only declare a JSON body when there is one: a bodyless POST that still
  // announces application/json is rejected by Fastify's parser with
  // FST_ERR_CTP_EMPTY_JSON_BODY (400) before the route ever runs, which is what
  // silently broke TOTP setup, passkey enrollment, invites, logout and disable.
  const headers: Record<string, string> = { "x-dispatch-session": "refresh" };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await sessionFetch(path, { method: "POST", headers,
    body: body === undefined ? undefined : JSON.stringify(body) });
  if (!response.ok) throw await failureOf(response, { method: "POST", fallback: "Authentication request failed" });
  return await response.json().catch(() => ({})) as T;
}

export async function authDelete<T>(path: string, body?: unknown): Promise<T> {
  const response = await sessionFetch(path, { method: "DELETE", headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  if (!response.ok) throw await failureOf(response, { method: "DELETE", fallback: "Authentication request failed" });
  return await response.json().catch(() => ({})) as T;
}

export async function authPut<T>(path: string, body: unknown): Promise<T> {
  const response = await sessionFetch(path, { method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify(body) });
  if (!response.ok) throw await failureOf(response, { method: "PUT", fallback: "Authentication request failed" });
  return await response.json().catch(() => ({})) as T;
}
