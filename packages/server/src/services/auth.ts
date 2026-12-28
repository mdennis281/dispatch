import { createHash, createHmac, randomBytes } from "node:crypto";
import { safeEqual } from "./safe-equal.js";
import { checkPasskeyRegistration, checkPasskeySignIn } from "./passkey-verify.js";
import { stat } from "node:fs/promises";
import { withFileLock } from "@dispatch/cli/core";
import { hash as argonHash, verify as argonVerify } from "@node-rs/argon2";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
  type AuthenticatorTransportFuture,
} from "@simplewebauthn/server";
import type {
  AuthSecurityOverview,
  AuthSessionResponse,
  AuthSessionSummary,
  AuthSetupCode,
  AuthTotpSetup,
  AuthStatus,
  AuthTrustProxy,
  AuthUserSummary,
  SessionNetwork,
  UserRole,
} from "@dispatch/shared";
import { HttpError, describeUserAgent, isUserRole } from "@dispatch/shared";
import { IpGeo } from "./ip-geo.js";
import { describeTrustProxy, trustProxyError } from "../trust-proxy.js";
import type { Store } from "../store/index.js";
import { readJson, writeJsonAtomic } from "../store/fsq.js";
import { IntegrationTokenService, type IntegrationIdentity } from "./integration-tokens.js";
import type {
  IntegrationTokenCreateRequest,
  IntegrationTokenCreated,
  IntegrationTokenSummary,
  IntegrationTokenUpdateRequest,
} from "@dispatch/shared";
import { logger } from "../log.js";

const ACCESS_SECONDS = 10 * 60;
const REFRESH_SLIDING_MS = 30 * 24 * 60 * 60 * 1000;
const REFRESH_ABSOLUTE_MS = 90 * 24 * 60 * 60 * 1000;
const CHALLENGE_MS = 5 * 60 * 1000;
const SETUP_MS = 15 * 60 * 1000;
const CONCURRENT_REFRESH_GRACE_MS = 2_000;
/** Refresh tokens given out for the same cookie and not yet seen again. See {@link RefreshFamily.previousHash}. */
const MAX_UNSEEN_TOKENS = 8;
const AUTH_LOCK_WAIT_MS = 5_000;
/**
 * How long a last-seen stamp may sit in memory before it reaches disk. Every
 * authenticated request touches it, so writing through would turn a session file
 * write into a per-request cost; the only thing at risk is up to a minute of
 * "last seen" precision across an unclean shutdown.
 */
const LAST_SEEN_FLUSH_MS = 60_000;

export const REFRESH_COOKIE = "dispatch_refresh";

interface PasswordCredential { hash: string }
interface PasskeyCredential {
  id: string;
  publicKey: string;
  counter: number;
  transports?: AuthenticatorTransportFuture[];
  name: string;
  createdAt: number;
  lastUsedAt?: number;
}
interface TotpCredential {
  secret: string;
  enabledAt: number;
  /**
   * The highest RFC 6238 time-step ever accepted for this user. Without it a
   * code stayed valid for its whole ~90 s drift window, so anyone who saw one
   * (shoulder, screen share, a proxy log of the login body) could replay it.
   * Persisted with the secret, in auth.json, so neither a restart nor the
   * other instance sharing config reopens the window. Absent on credentials
   * enrolled before this existed, which simply accept their next code.
   */
  lastStep?: number;
}
interface StoredUser {
  id: string;
  username: string;
  displayName: string;
  /**
   * The pre-roles flag, still written alongside {@link role}. Two reasons it is
   * not dropped: an auth.json from before roles has ONLY this, and must keep
   * working byte-for-byte until something next saves it; and the config dir is
   * shared with the other instance, which may be an older build that reads
   * nothing else. Read it through {@link roleOf}, never directly.
   */
  owner: boolean;
  /** Absent on accounts written before roles existed — see {@link roleOf}. */
  role?: UserRole;
  disabled: boolean;
  createdAt: number;
  password?: PasswordCredential;
  passkeys: PasskeyCredential[];
  totp?: TotpCredential;
  /** Provider links resolve to this stable user id; authorization never depends on provider shape. */
  externalIdentities?: Array<{ provider: string; subject: string; linkedAt: number }>;
  securityVersion?: number;
}
interface RefreshFamily {
  id: string;
  userId: string;
  securityVersion?: number;
  authEpoch?: number;
  currentHash: string;
  /**
   * The last token the browser is KNOWN to hold, because it sent it. Its
   * successor is only known to have been sent.
   *
   * So this one coming back is not a replay until a successor has been seen: an
   * answer that never arrived (a laptop going back to sleep, a page reloaded
   * over a stalled server) leaves the browser with this cookie and no way to
   * say so. It used to end the session. On the installed app that had ended
   * nearly every session there was.
   *
   * Theft is still caught. A copied cookie gets its holder a successor of their
   * own, the first successor to come back drops the others, and the other
   * holder's next refresh then ends the session for both.
   */
  previousHash?: string;
  /** The other successors of `previousHash`: given out before `currentHash`, not seen since. */
  unseenHashes?: string[];
  rotatedAt?: number;
  uaBinding: string;
  userAgent: string;
  ip?: string;
  createdAt: number;
  lastUsedAt: number;
  /**
   * Last authenticated request. Optional because sessions written before this
   * field existed have none — they fall back to `lastUsedAt`, which is the same
   * value they would have had anyway.
   */
  lastSeenAt?: number;
  expiresAt: number;
  absoluteExpiresAt: number;
  revokedAt?: number;
}
interface SetupCodeRow {
  id: string;
  hash: string;
  createdBy: string;
  /** Absent on links minted before roles; those always made members. */
  role?: UserRole;
  expiresAt: number;
  usedAt?: number;
}
interface AuthData {
  version: 1;
  signingSecret: string;
  sessionEpoch?: number;
  users: StoredUser[];
  setupCodes: SetupCodeRow[];
}
interface AuthSessionData { version: 1; sessions: RefreshFamily[] }

function emptyAuthData(): AuthData {
  return { version: 1, signingSecret: b64url(randomBytes(32)), sessionEpoch: 0, users: [], setupCodes: [] };
}

/** Serialise read-modify-write of `auth.json` across processes (see {@link withFileLock}). */
function withAuthFileLock<T>(authFile: string, task: () => Promise<T>): Promise<T> {
  return withFileLock(authFile, task, {
    waitMs: AUTH_LOCK_WAIT_MS,
    busy: () => new AuthFailure(503, "Authentication data is busy. Try again shortly."),
  });
}

interface Challenge {
  kind: "register" | "login";
  challenge: string;
  userId?: string;
  expiresAt: number;
}

export class AuthFailure extends HttpError {}

/**
 * A browser session's identity. `kind` is the discriminant against
 * {@link IntegrationIdentity}: every route that reaches for `user` or
 * `sessionId` narrows on it first, and the ones that only a person may call
 * (the WS ticket, every account mutation) refuse the other kind outright.
 */
export interface RequestIdentity {
  kind: "user";
  user: AuthUserSummary;
  sessionId: string;
  securityVersion: number;
  authEpoch: number;
}

/** Whatever the gate stamped: a person's session or an integration token. */
export type AnyRequestIdentity = RequestIdentity | IntegrationIdentity;

function b64url(input: Uint8Array | string): string {
  return Buffer.from(input).toString("base64url");
}
function digest(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}
function normalizeUsername(value: string): string {
  return value.trim().normalize("NFKC").toLocaleLowerCase("en-US");
}

function validateWebAuthnConfig(input: { canonicalUrl: string; rpId?: string }): { canonicalUrl: string; rpId: string } {
  let canonical: URL;
  try { canonical = new URL(input.canonicalUrl); }
  catch { throw new AuthFailure(400, "Canonical URL is invalid."); }
  if (canonical.protocol !== "https:" && canonical.hostname !== "localhost" && canonical.hostname !== "127.0.0.1") {
    throw new AuthFailure(400, "Non-local passkey origins must use HTTPS.");
  }
  const rpId = (input.rpId?.trim() || canonical.hostname).toLowerCase();
  const host = canonical.hostname.toLowerCase();
  if (host !== rpId && !host.endsWith(`.${rpId}`)) {
    throw new AuthFailure(400, "The passkey RP ID must be the canonical hostname or its parent domain.");
  }
  return { canonicalUrl: canonical.origin, rpId };
}

/** Stable enough to catch token theft without revoking on patch-version churn. */
export function normalizeUserAgent(ua: string): string {
  const major = (pattern: RegExp, name: string): string | undefined => {
    const version = pattern.exec(ua)?.[1];
    return version ? `${name}/${version}` : undefined;
  };
  const browser =
    major(/Edg\/(\d+)/, "edge") ??
    major(/Firefox\/(\d+)/, "firefox") ??
    major(/(?:Chrome|CriOS)\/(\d+)/, "chrome") ??
    major(/Version\/(\d+).*Safari/, "safari") ??
    "other/0";
  const os = /Windows NT/.test(ua)
    ? "windows"
    : /Android/.test(ua)
      ? "android"
      : /(?:iPhone|iPad|iPod)/.test(ua)
        ? "ios"
        : /Mac OS X/.test(ua)
          ? "macos"
          : /Linux/.test(ua)
            ? "linux"
            : "other";
  const device = /Mobile|Android|iPhone|iPod/.test(ua)
    ? "mobile"
    : /iPad|Tablet/.test(ua)
      ? "tablet"
      : "desktop";
  return `${browser}|${os}|${device}`;
}

/**
 * Whether `seen` is the browser a session was bound to, or a later version of
 * it. The version is part of the binding, and holding it exactly meant that
 * Chrome updating itself signed people out. Never an earlier one: browsers do
 * not go back.
 */
function sameOrNewerBrowser(bound: string, seen: string): boolean {
  const parts = (binding: string) => {
    const [browser = "", ...system] = binding.split("|");
    const [name, major] = browser.split("/");
    return { who: [name, ...system].join("|"), major: Number(major) };
  };
  const was = parts(bound);
  const is = parts(seen);
  return was.who === is.who && is.major >= was.major;
}

/**
 * A refresh that is refused for good. `signedOut` is what lets the browser tell
 * this from a 401 written by a proxy in front of us, or a 409 or 429 that will
 * pass: only on this one does it drop to the sign-in form.
 */
function signedOut(message: string): AuthFailure {
  return new AuthFailure(401, message, { detail: { signedOut: true } });
}

/**
 * A stored account's role. Migration happens HERE, on read, rather than by
 * rewriting auth.json at boot: a legacy row says only `owner: true|false`, which
 * maps exactly onto owner / member (invited accounts were members in all but
 * name). A boot-time rewrite would have changed a file the other instance may
 * be mid-read of, for no gain — the next ordinary save carries `role` along.
 */
function roleOf(user: StoredUser): UserRole {
  if (isUserRole(user.role)) return user.role;
  return user.owner ? "owner" : "member";
}

/** Stamp a role onto a stored account, keeping the legacy flag in step with it. */
function assignRole(user: StoredUser, role: UserRole): void {
  user.role = role;
  user.owner = role === "owner";
}

function ownerCount(data: AuthData): number {
  return data.users.filter((u) => roleOf(u) === "owner").length;
}

function userSummary(user: StoredUser): AuthUserSummary {
  const role = roleOf(user);
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role,
    owner: role === "owner",
    disabled: user.disabled,
    createdAt: user.createdAt,
    hasPassword: !!user.password,
    passkeyCount: user.passkeys.length,
    totpEnabled: !!user.totp,
  };
}

function securityVersion(user: StoredUser): number {
  return user.securityVersion ?? 0;
}

function authEpoch(data: AuthData): number {
  return data.sessionEpoch ?? 0;
}

function sessionSummary(row: RefreshFamily, network: SessionNetwork, currentId?: string): AuthSessionSummary {
  return {
    id: row.id,
    current: row.id === currentId,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    lastSeenAt: row.lastSeenAt ?? row.lastUsedAt,
    expiresAt: row.expiresAt,
    absoluteExpiresAt: row.absoluteExpiresAt,
    userAgent: row.userAgent,
    client: describeUserAgent(row.userAgent),
    ip: row.ip,
    network,
  };
}

function parseBase32(value: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of value.replace(/=+$/g, "").toUpperCase()) {
    const n = alphabet.indexOf(c);
    if (n < 0) throw new Error("invalid base32");
    bits += n.toString(2).padStart(5, "0");
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(Number.parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

function toBase32(value: Buffer): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = [...value].map((n) => n.toString(2).padStart(8, "0")).join("");
  let out = "";
  while (bits.length) {
    out += alphabet[Number.parseInt(bits.slice(0, 5).padEnd(5, "0"), 2)];
    bits = bits.slice(5);
  }
  return out;
}

/**
 * The time-step `code` belongs to, within ±1 step of `at`, or null. Callers
 * that accept a code must also refuse any step at or below the last one they
 * accepted (see `TotpCredential.lastStep`) — a match alone is replayable.
 */
export function matchTotpStep(secret: string, code: string, at = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  for (let drift = -1; drift <= 1; drift++) {
    const step = Math.floor(at / 30_000) + drift;
    let counter = step;
    const buf = Buffer.alloc(8);
    for (let i = 7; i >= 0; i--) { buf[i] = counter & 0xff; counter = Math.floor(counter / 256); }
    const hmac = createHmac("sha1", parseBase32(secret)).update(buf).digest();
    const offset = hmac[hmac.length - 1]! & 0x0f;
    const value = ((hmac[offset]! & 0x7f) << 24) | (hmac[offset + 1]! << 16) |
      (hmac[offset + 2]! << 8) | hmac[offset + 3]!;
    if (String(value % 1_000_000).padStart(6, "0") === code) return step;
  }
  return null;
}

export class AuthService {
  private data: AuthData | null = null;
  private sessionData: AuthSessionData | null = null;
  private loadPromise: Promise<AuthData> | null = null;
  private authStamp: string | null = null;
  private authReload: Promise<void> | null = null;
  private mutationTail: Promise<void> = Promise.resolve();
  private writeChain: Promise<void> = Promise.resolve();
  private challenges = new Map<string, Challenge>();
  private rates = new Map<string, number[]>();
  /**
   * Password-login budgets. The account limit used to be keyed on the username
   * alone, so anyone who knew a username could spend its budget and lock the
   * real user out. Now the tight limit is per (username, client IP) and the
   * username-only one is a ceiling sized so that ONE source can never reach it
   * (8/min from one IP is at most 80 per 10 min) — it only trips on guessing
   * spread across several addresses. The IP is `req.ip`, which honours the
   * trusted-proxy setting (trust-proxy.ts). A field rather than constants so a
   * test can shrink the ceiling instead of running hundreds of Argon2 hashes.
   */
  private loginLimits = {
    perIp: { max: 8, windowMs: 60_000 },
    perUserIp: { max: 8, windowMs: 60_000 },
    perUser: { max: 200, windowMs: 10 * 60_000 },
  };
  private revocationListeners = new Set<(sessionId: string) => void>();
  private settingsCache: { value: Awaited<ReturnType<Store["getSettings"]>>["auth"]; expiresAt: number } | null = null;
  private settingsLoad: Promise<Awaited<ReturnType<Store["getSettings"]>>["auth"]> | null = null;
  private readonly geo: IpGeo;
  /**
   * What `buildApp` resolved for `trustProxy` before Fastify was constructed.
   * Held rather than re-derived because the saved setting can change under a
   * running process, and the panel's job is to show that it has.
   */
  private readonly trustProxyBoot: { fromEnv: string; active: string };
  private lastSeenFlush: NodeJS.Timeout | null = null;
  /**
   * Integration tokens, owned here so their lifetime is tied to the auth gate's:
   * minting refuses while auth is off, and turning auth off revokes them with
   * the sessions. Persisted beside the sessions, per instance.
   */
  readonly tokens: IntegrationTokenService;

  constructor(private store: Store, geo?: IpGeo, trustProxy?: { fromEnv: string; active: string }) {
    this.geo = geo ?? new IpGeo();
    this.trustProxyBoot = trustProxy ?? { fromEnv: "", active: "" };
    this.tokens = new IntegrationTokenService(store.integrationTokensFile());
  }

  /** Serialize check-then-write credential/session mutations within this process. */
  private async exclusive<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.mutationTail;
    let release!: () => void;
    this.mutationTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { return await task(); }
    finally { release(); }
  }

  private async sharedMutation<T>(task: () => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      await this.load();
      return withAuthFileLock(this.store.authFile(), async () => {
        await this.reloadAuth(true);
        return task();
      });
    });
  }

  onSessionRevoked(listener: (sessionId: string) => void): () => void {
    this.revocationListeners.add(listener);
    return () => this.revocationListeners.delete(listener);
  }
  private notifyRevoked(sessionId: string): void {
    for (const listener of this.revocationListeners) listener(sessionId);
  }

  private async load(): Promise<AuthData> {
    if (!this.data) {
      if (!this.loadPromise) this.loadPromise = this.loadOnce();
      try { await this.loadPromise; }
      catch (error) { this.loadPromise = null; throw error; }
    }
    await this.reloadAuth(false);
    return this.data!;
  }

  private async loadOnce(): Promise<AuthData> {
    const [raw, rawSessions] = await Promise.all([
      readJson(this.store.authFile()) as Promise<AuthData | undefined>,
      readJson(this.store.authSessionsFile()) as Promise<AuthSessionData | undefined>,
    ]);
    this.data = raw?.version === 1 ? raw : emptyAuthData();
    this.sessionData = rawSessions?.version === 1 ? rawSessions : { version: 1, sessions: [] };
    this.authStamp = await this.readAuthStamp();
    // auth.json is created only by a shared mutation while holding its
    // cross-process lock. Session state is per-instance and needs no file lock.
    if (!rawSessions) await this.persistSessions();
    return this.data;
  }

  private async readAuthStamp(): Promise<string | null> {
    try {
      const info = await stat(this.store.authFile(), { bigint: true });
      return `${info.mtimeNs}:${info.size}:${info.ino}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private async reloadAuth(force: boolean): Promise<void> {
    if (this.authReload) {
      await this.authReload;
      if (force) return this.reloadAuth(true);
      return;
    }
    this.authReload = (async () => {
      const stamp = await this.readAuthStamp();
      if (!force && stamp === this.authStamp) return;
      const raw = await readJson(this.store.authFile()) as AuthData | undefined;
      this.data = raw?.version === 1 ? raw : emptyAuthData();
      this.authStamp = await this.readAuthStamp();
    })().finally(() => { this.authReload = null; });
    return this.authReload;
  }

  private async persistAuth(): Promise<void> {
    await this.queuePersist(true, false);
  }

  private async persistSessions(): Promise<void> {
    await this.queuePersist(false, true);
  }

  /**
   * Record that this session just made an authenticated request. Runs on EVERY
   * request, so it only mutates memory and arms one debounced write — the
   * alternative is an atomic rewrite of the session file per API call.
   */
  private touch(family: RefreshFamily): void {
    const now = Date.now();
    if (family.lastSeenAt && now - family.lastSeenAt < 1_000) return;
    family.lastSeenAt = now;
    if (this.lastSeenFlush) return;
    this.lastSeenFlush = setTimeout(() => {
      this.lastSeenFlush = null;
      void this.persistSessions().catch(logger("auth").swallow("session persist failed"));
    }, LAST_SEEN_FLUSH_MS);
    // Never hold the process open for a timestamp.
    this.lastSeenFlush.unref?.();
  }

  /** Land the pending last-seen stamps. Called on server close. */
  async dispose(): Promise<void> {
    await this.tokens.dispose();
    if (!this.lastSeenFlush) return;
    clearTimeout(this.lastSeenFlush);
    this.lastSeenFlush = null;
    if (this.sessionData) await this.persistSessions().catch(logger("auth").swallow("last-seen times not saved at shutdown"));
  }

  private async queuePersist(auth: boolean, sessions: boolean): Promise<void> {
    const value = this.data;
    const sessionValue = this.sessionData;
    if (!value || !sessionValue) return;
    // A transient disk error must fail this operation without permanently
    // poisoning every later recovery write in the process.
    this.writeChain = this.writeChain.catch(() => {}).then(async () => {
      const writes: Promise<void>[] = [];
      if (auth) writes.push(writeJsonAtomic(this.store.authFile(), value, { mode: 0o600 }));
      if (sessions) writes.push(writeJsonAtomic(this.store.authSessionsFile(), sessionValue, { mode: 0o600 }));
      await Promise.all(writes);
      if (auth) this.authStamp = await this.readAuthStamp();
    });
    await this.writeChain;
  }

  private limit(key: string, max = 8, windowMs = 60_000): void {
    const now = Date.now();
    for (const [id, challenge] of this.challenges) {
      if (challenge.expiresAt <= now) this.challenges.delete(id);
    }
    const hits = (this.rates.get(key) ?? []).filter((n) => n > now - windowMs);
    if (hits.length >= max) throw new AuthFailure(429, "Too many attempts. Try again shortly.");
    hits.push(now);
    this.rates.set(key, hits);
  }

  async settings(): Promise<Awaited<ReturnType<Store["getSettings"]>>["auth"]> {
    const now = Date.now();
    if (this.settingsCache && this.settingsCache.expiresAt > now) return this.settingsCache.value;
    if (!this.settingsLoad) {
      this.settingsLoad = this.store.getSettings().then((settings) => {
        this.settingsCache = { value: settings.auth, expiresAt: Date.now() + 1_000 };
        return settings.auth;
      }).finally(() => { this.settingsLoad = null; });
    }
    return this.settingsLoad;
  }

  private async saveAuthSettings(auth: NonNullable<Awaited<ReturnType<Store["getSettings"]>>["auth"]>): Promise<void> {
    const settings = await this.store.getSettings();
    await this.store.saveSettings({ ...settings, auth });
    this.settingsCache = { value: auth, expiresAt: Date.now() + 1_000 };
  }

  /**
   * Whether a public session IP may be sent to the geolocation provider.
   * Unset reads as ON: this is an opt-OUT, and every config.json predating the
   * setting belongs to an install that never chose to turn it off.
   */
  async ipLookupEnabled(): Promise<boolean> {
    return (await this.settings())?.ipLookup !== false;
  }

  async setIpLookup(identity: RequestIdentity, enabled: boolean): Promise<{ ipLookup: boolean }> {
    return this.sharedMutation(async () => {
      if (!identity.user.owner) throw new AuthFailure(403, "Owner access required.");
      const settings = await this.store.getSettings();
      if (!settings.auth) throw new AuthFailure(409, "Authentication is not configured.");
      await this.saveAuthSettings({ ...settings.auth, ipLookup: enabled });
      return { ipLookup: enabled };
    });
  }

  /**
   * The saved setting, the environment under it, and what this process booted
   * with. `||` rather than `??` on the fallback: a setting cleared to empty
   * means "defer to the environment", which is also what an absent key means.
   */
  async trustProxy(): Promise<AuthTrustProxy> {
    const configured = (await this.settings())?.trustedProxies?.trim() ?? "";
    const effective = configured || this.trustProxyBoot.fromEnv;
    return {
      configured,
      fromEnv: this.trustProxyBoot.fromEnv,
      active: this.trustProxyBoot.active,
      // Both sides through the same resolver, so the comparison is between
      // OUTCOMES. Comparing raw strings made `off` (trusts nobody) look
      // different from `` (trusts nobody), and a restart notice appeared for a
      // change that would do nothing.
      pendingRestart: describeTrustProxy(effective) !== this.trustProxyBoot.active,
    };
  }

  async setTrustProxy(identity: RequestIdentity, value: string): Promise<AuthTrustProxy> {
    return this.sharedMutation(async () => {
      if (!identity.user.owner) throw new AuthFailure(403, "Owner access required.");
      const trimmed = value.trim();
      // Rejected HERE rather than at boot, which is the whole point of
      // validating: a typo that reaches proxy-addr throws inside the Fastify
      // constructor, and the operator would discover it as a server that no
      // longer starts — from a settings panel they can no longer reach.
      const invalid = trustProxyError(trimmed);
      if (invalid) throw new AuthFailure(400, `Trusted proxies: ${invalid}`);
      const settings = await this.store.getSettings();
      if (!settings.auth) throw new AuthFailure(409, "Authentication is not configured.");
      await this.saveAuthSettings({ ...settings.auth, trustedProxies: trimmed || undefined });
      return this.trustProxy();
    });
  }

  async enabled(): Promise<boolean> {
    return (await this.settings())?.enabled === true;
  }

  private sign(payload: Record<string, unknown>): string {
    if (!this.data) throw new Error("auth data not loaded");
    const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const body = b64url(JSON.stringify(payload));
    const signature = createHmac("sha256", Buffer.from(this.data.signingSecret, "base64url"))
      .update(`${header}.${body}`).digest("base64url");
    return `${header}.${body}.${signature}`;
  }

  private verifyJwt(token: string, type: "access" | "ws"): Record<string, unknown> | null {
    if (!this.data) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const expected = createHmac("sha256", Buffer.from(this.data.signingSecret, "base64url"))
      .update(`${parts[0]}.${parts[1]}`).digest("base64url");
    if (!safeEqual(expected, parts[2]!)) return null;
    try {
      const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
      if (payload.typ !== type || typeof payload.exp !== "number" || payload.exp <= Math.floor(Date.now() / 1000)) return null;
      return payload;
    } catch { return null; }
  }

  async authenticateAccess(token: string | undefined): Promise<RequestIdentity | null> {
    const data = await this.load();
    if (!token) return null;
    const payload = this.verifyJwt(token, "access");
    if (!payload || typeof payload.sub !== "string" || typeof payload.sid !== "string") return null;
    const user = data.users.find((u) => u.id === payload.sub && !u.disabled);
    const family = this.sessionData!.sessions.find((s) => s.id === payload.sid && !s.revokedAt);
    const version = user ? securityVersion(user) : -1;
    const epoch = authEpoch(data);
    if (!user || !family || family.userId !== user.id || family.securityVersion !== version || payload.ver !== version ||
        family.authEpoch !== epoch || payload.aep !== epoch ||
        family.expiresAt <= Date.now() || family.absoluteExpiresAt <= Date.now()) return null;
    this.touch(family);
    return { kind: "user", user: userSummary(user), sessionId: family.id, securityVersion: version, authEpoch: epoch };
  }

  /**
   * Resolve a `dsp_` bearer. Only meaningful while auth is enabled — the gate
   * never runs otherwise — and bound to the current epoch, so a token minted
   * before authentication was last turned off is dead even if the explicit
   * revoke never reached its file (a token minted offline while the server was
   * down, say).
   */
  async authenticateIntegration(token: string | undefined): Promise<IntegrationIdentity | null> {
    const data = await this.load();
    return this.tokens.authenticate(token, authEpoch(data));
  }

  /**
   * The epoch a credential minted now would carry. The OAuth server stamps it
   * on every grant so a refresh token outlives "turn authentication off" no
   * better than the access tokens it mints: `disable()` bumps the epoch and
   * a grant from before it refuses to refresh.
   */
  async currentAuthEpoch(): Promise<number> {
    return authEpoch(await this.load());
  }

  /* ----------------------------------------------------- integration tokens */

  async listIntegrationTokens(identity: RequestIdentity): Promise<IntegrationTokenSummary[]> {
    if (!identity.user.owner) throw new AuthFailure(403, "Owner access required.");
    return this.tokens.list();
  }

  /**
   * Mint a token for a person at the Settings pane. Owner-only: a token is an
   * instance-wide credential and is not bounded by the minting account's own
   * reach, so letting a non-owner mint one would be a privilege escalation.
   *
   * `clientId` is the seam workstream F mints through: an OAuth grant calls
   * this with the client set and the human never sees the value.
   */
  async mintIntegrationToken(
    identity: RequestIdentity | { kind: "oauth"; clientId: string },
    input: IntegrationTokenCreateRequest,
  ): Promise<IntegrationTokenCreated> {
    if (identity.kind === "user" && !identity.user.owner) throw new AuthFailure(403, "Owner access required.");
    // An unauthenticated install has nothing to scope — every caller already
    // holds everything — and a token would only pretend otherwise.
    if (!(await this.enabled())) throw new AuthFailure(409, "Enable authentication before minting integration tokens.");
    const data = await this.load();
    try {
      return await this.tokens.mint(input, {
        authEpoch: authEpoch(data),
        ...(identity.kind === "oauth" ? { clientId: identity.clientId } : {}),
      });
    } catch (error) {
      // The CLI core reports a bad request as its own error class; here it is a 400.
      if (error instanceof Error && error.name === "CmError") throw new AuthFailure(400, error.message);
      throw error;
    }
  }

  /**
   * Owner-only for the same reason minting is, and more so: `owner` trust tells
   * every agent the token's words are the human's own, and a scope added here
   * is a grant the bot never had to ask for.
   */
  async updateIntegrationToken(
    identity: RequestIdentity,
    id: string,
    patch: IntegrationTokenUpdateRequest,
  ): Promise<IntegrationTokenSummary> {
    if (!identity.user.owner) throw new AuthFailure(403, "Owner access required.");
    let result: Awaited<ReturnType<IntegrationTokenService["update"]>>;
    try {
      result = await this.tokens.update(id, patch);
    } catch (error) {
      if (error instanceof Error && error.name === "CmError") throw new AuthFailure(400, error.message);
      throw error;
    }
    if (result.ok) return result.summary;
    if (result.reason === "oauth") {
      throw new AuthFailure(409, "An app connected with OAuth gets its scopes from its grant. Disconnect it and connect again to change them.");
    }
    throw new AuthFailure(404, "Token not found.");
  }

  async revokeIntegrationToken(identity: RequestIdentity, id: string): Promise<void> {
    if (!identity.user.owner) throw new AuthFailure(403, "Owner access required.");
    if (!(await this.tokens.revoke(id))) throw new AuthFailure(404, "Token not found.");
  }

  async authenticateWs(ticket: string | undefined): Promise<RequestIdentity | null> {
    const data = await this.load();
    if (!ticket) return null;
    const payload = this.verifyJwt(ticket, "ws");
    if (!payload || typeof payload.sub !== "string" || typeof payload.sid !== "string") return null;
    const user = data.users.find((u) => u.id === payload.sub && !u.disabled);
    const family = this.sessionData!.sessions.find((s) => s.id === payload.sid && !s.revokedAt);
    const now = Date.now();
    const version = user ? securityVersion(user) : -1;
    const epoch = authEpoch(data);
    if (!(user && family && family.userId === user.id && family.securityVersion === version && payload.ver === version &&
        family.authEpoch === epoch && payload.aep === epoch &&
        family.expiresAt > now && family.absoluteExpiresAt > now)) return null;
    this.touch(family);
    return { kind: "user", user: userSummary(user), sessionId: family.id, securityVersion: version, authEpoch: epoch };
  }

  async identityStillValid(identity: RequestIdentity): Promise<boolean> {
    const data = await this.load();
    const user = data.users.find((row) => row.id === identity.user.id && !row.disabled);
    // The role is compared too: a socket stamps its identity once, at connect,
    // so without this an owner demoting someone to viewer would leave that
    // person's open socket answering permission prompts until they reloaded.
    // Polled from shared config, so it holds across both instances.
    return !!user && securityVersion(user) === identity.securityVersion && authEpoch(data) === identity.authEpoch &&
      roleOf(user) === identity.user.role;
  }

  async status(token?: string): Promise<AuthStatus> {
    const data = await this.load();
    const settings = await this.settings();
    const identity = await this.authenticateAccess(token);
    return {
      enabled: settings?.enabled === true,
      configured: data.users.length > 0,
      firstRunDismissed: settings?.firstRunDismissed === true || (!settings && !this.store.isFreshInstall()),
      canonicalUrl: settings?.canonicalUrl,
      rpId: settings?.rpId,
      user: identity?.user ?? null,
    };
  }

  /**
   * "Not now" on the fresh-install sign-in prompt. It records the dismissal and
   * nothing else once sign-in is on: it used to write `enabled: false`
   * unconditionally, which made it a second, unguarded "turn sign-in off" —
   * one that skipped everything `disable()` does (owner check, revoking every
   * session and token). Under the shared lock so it cannot read "off" while a
   * concurrent bootstrap turns sign-in on, then write "off" over it.
   */
  async dismissFirstRun(): Promise<void> {
    return this.sharedMutation(async () => {
      const settings = await this.store.getSettings();
      if (settings.auth?.enabled === true) {
        if (settings.auth.firstRunDismissed !== true) {
          await this.saveAuthSettings({ ...settings.auth, firstRunDismissed: true });
        }
        return;
      }
      await this.saveAuthSettings({ ...settings.auth, enabled: false, firstRunDismissed: true });
    });
  }

  async bootstrap(input: { username: string; displayName?: string; password: string; canonicalUrl: string; rpId?: string }, meta: { ua: string; ip?: string }): Promise<{ session: AuthSessionResponse; refreshToken: string }> {
    return this.sharedMutation(() => this.bootstrapUnsafe(input, meta));
  }

  private async bootstrapUnsafe(input: { username: string; displayName?: string; password: string; canonicalUrl: string; rpId?: string }, meta: { ua: string; ip?: string }): Promise<{ session: AuthSessionResponse; refreshToken: string }> {
    const data = await this.load();
    this.limit(`bootstrap:${meta.ip ?? "local"}`, 5, 5 * 60_000);
    if (data.users.length) throw new AuthFailure(409, "Authentication is already configured.");
    this.validatePassword(input.password);
    const webauthn = validateWebAuthnConfig(input);
    const user: StoredUser = {
      id: crypto.randomUUID(), username: normalizeUsername(input.username),
      displayName: input.displayName?.trim() || input.username.trim(), owner: true, role: "owner",
      disabled: false, createdAt: Date.now(), passkeys: [], externalIdentities: [], securityVersion: 1,
      password: { hash: await this.hashPassword(input.password) },
    };
    if (!user.username) throw new AuthFailure(400, "Username is required.");
    data.users.push(user);
    // Persist the recoverable owner before flipping the gate on. A crash between
    // these writes leaves auth safely disabled and re-enableable from Settings,
    // never enabled with no account capable of logging in.
    await this.persistAuth();
    await this.saveAuthSettings({
      enabled: true, firstRunDismissed: true,
      canonicalUrl: webauthn.canonicalUrl,
      rpId: webauthn.rpId,
    });
    return this.issueSession(user, meta);
  }

  private validatePassword(password: string): void {
    if (password.length < 12 || password.length > 256) throw new AuthFailure(400, "Password must be 12–256 characters.");
  }
  private hashPassword(password: string): Promise<string> {
    // 2 is Argon2id. The package exposes it as an ambient const enum, which
    // cannot be imported under this repo's verbatimModuleSyntax setting.
    return argonHash(password, { algorithm: 2, memoryCost: 19_456, timeCost: 3, parallelism: 1 });
  }

  private async bumpSecurity(user: StoredUser, currentSessionId?: string): Promise<void> {
    user.securityVersion = securityVersion(user) + 1;
    if (currentSessionId) {
      const current = this.sessionData!.sessions.find((row) => row.id === currentSessionId && !row.revokedAt);
      if (current) {
        current.securityVersion = user.securityVersion;
        await this.persistSessions();
      }
    }
  }

  // A shared mutation, not just `exclusive`: accepting a TOTP code writes its
  // step to auth.json, which may only be written under the cross-process lock —
  // and re-reading it under that lock is what stops the OTHER instance from
  // accepting the same code in the same window.
  async login(input: { username: string; password: string; totp?: string }, meta: { ua: string; ip?: string }): Promise<{ session: AuthSessionResponse; refreshToken: string }> {
    return this.sharedMutation(() => this.loginUnsafe(input, meta));
  }

  private async loginUnsafe(input: { username: string; password: string; totp?: string }, meta: { ua: string; ip?: string }): Promise<{ session: AuthSessionResponse; refreshToken: string }> {
    const data = await this.load();
    const ip = meta.ip ?? "local";
    const { perIp, perUserIp, perUser } = this.loginLimits;
    this.limit(`login:${ip}`, perIp.max, perIp.windowMs);
    const username = normalizeUsername(input.username);
    const userKey = digest(username);
    // Order matters: a source that has spent its own budget is refused before
    // its attempt can count against the account-wide ceiling.
    this.limit(`login-user-ip:${userKey}:${ip}`, perUserIp.max, perUserIp.windowMs);
    this.limit(`login-user:${userKey}`, perUser.max, perUser.windowMs);
    const user = data.users.find((u) => u.username === username && !u.disabled);
    // Always execute Argon2, so timing does not reveal whether an account exists.
    const fallback = "$argon2id$v=19$m=19456,t=3,p=1$ZGlzcGF0Y2gtZmFsbGJhY2s$4MCOGNkPQFwxrvDZjGuJTfRhXMAd5lZld0T4V0PC4tI";
    let valid = false;
    try { valid = await argonVerify(user?.password?.hash ?? fallback, input.password); } catch { valid = false; }
    const step = user?.totp ? matchTotpStep(user.totp.secret, input.totp ?? "") : null;
    if (!user || !valid || (user.totp && (step === null || step <= (user.totp.lastStep ?? -1)))) {
      throw new AuthFailure(401, "Invalid username or credentials.");
    }
    if (user.totp && step !== null) {
      user.totp.lastStep = step;
      await this.persistAuth();
    }
    return this.issueSession(user, meta);
  }

  private async issueSession(user: StoredUser, meta: { ua: string; ip?: string }): Promise<{ session: AuthSessionResponse; refreshToken: string }> {
    const data = await this.load();
    const now = Date.now();
    const id = crypto.randomUUID();
    const secret = b64url(randomBytes(32));
    const raw = `${id}.${secret}`;
    const version = securityVersion(user);
    const epoch = authEpoch(data);
    this.sessionData!.sessions.push({ id, userId: user.id, securityVersion: version, authEpoch: epoch, currentHash: digest(raw),
      uaBinding: normalizeUserAgent(meta.ua), userAgent: meta.ua.slice(0, 300), ip: meta.ip,
      createdAt: now, lastUsedAt: now, lastSeenAt: now, expiresAt: now + REFRESH_SLIDING_MS,
      absoluteExpiresAt: now + REFRESH_ABSOLUTE_MS });
    await this.persistSessions();
    const nowSec = Math.floor(now / 1000);
    return { refreshToken: raw, session: {
      accessToken: this.sign({ sub: user.id, sid: id, ver: version, aep: epoch, typ: "access", iat: nowSec, exp: nowSec + ACCESS_SECONDS }),
      expiresIn: ACCESS_SECONDS, user: userSummary(user),
    }};
  }

  async refresh(raw: string | undefined, meta: { ua: string; ip?: string }): Promise<{ session: AuthSessionResponse; refreshToken: string }> {
    return this.exclusive(() => this.refreshUnsafe(raw, meta));
  }

  private async refreshUnsafe(raw: string | undefined, meta: { ua: string; ip?: string }): Promise<{ session: AuthSessionResponse; refreshToken: string }> {
    const data = await this.load();
    this.limit(`refresh:${meta.ip ?? "local"}`, 30);
    const id = raw?.split(".", 1)[0];
    const family = this.sessionData!.sessions.find((s) => s.id === id);
    const now = Date.now();
    if (!raw || !family || family.revokedAt || family.expiresAt <= now || family.absoluteExpiresAt <= now) {
      throw signedOut("Session expired.");
    }
    const end = async (why: string): Promise<AuthFailure> => {
      family.revokedAt = now;
      await this.persistSessions();
      this.notifyRevoked(family.id);
      // Being signed out left no trace, so nobody could say why it kept
      // happening. No session id: it is half of the refresh token.
      logger("auth").warn("session ended", { why, browser: family.uaBinding,
        ...(family.rotatedAt ? { sinceRefreshMs: now - family.rotatedAt } : {}) });
      return signedOut("Session revoked.");
    };
    const incoming = digest(raw);
    const browser = normalizeUserAgent(meta.ua);
    const isPrevious = !!family.previousHash && safeEqual(incoming, family.previousHash);
    const isSuccessor = [family.currentHash, ...(family.unseenHashes ?? [])].some((hash) => safeEqual(incoming, hash));
    if (!isPrevious && !isSuccessor) {
      // The family id is itself unguessable and only leaves the server inside a
      // refresh token. Any other secret for that family is therefore a replay.
      throw await end("an old refresh token was used again");
    }
    if (!sameOrNewerBrowser(family.uaBinding, browser)) throw await end("a different browser used it");
    // Two requests that left together, not an answer that was lost: the other
    // one's cookie is on its way, and a second one here could overtake it.
    if (isPrevious && family.rotatedAt && now - family.rotatedAt <= CONCURRENT_REFRESH_GRACE_MS && family.ip === meta.ip) {
      throw new AuthFailure(409, "Session refreshed concurrently. Retry with the current cookie.");
    }
    const user = data.users.find((u) => u.id === family.userId && !u.disabled);
    if (!user) throw signedOut("Session expired.");
    const version = securityVersion(user);
    const epoch = authEpoch(data);
    if (family.securityVersion !== version || family.authEpoch !== epoch) {
      throw await end("the account's credentials or sign-in changed");
    }
    const next = `${family.id}.${b64url(randomBytes(32))}`;
    if (isSuccessor) {
      family.previousHash = incoming;
      delete family.unseenHashes;
    } else {
      family.unseenHashes = [...(family.unseenHashes ?? []), family.currentHash].slice(-MAX_UNSEEN_TOKENS);
    }
    family.currentHash = digest(next);
    family.uaBinding = browser;
    family.userAgent = meta.ua.slice(0, 300);
    family.rotatedAt = now;
    family.lastUsedAt = now;
    // Where the session is NOW, not where it signed in. The address was only
    // ever written at login, so a session list is a 90-day-old snapshot: a
    // laptop that moved networks kept its old address, and turning on
    // DISPATCH_TRUST_PROXY changed no existing row at all — every one stayed
    // on the proxy's 10.0.0.1 until its owner happened to sign in again.
    // Written after the concurrent-refresh check above, which compares
    // against the address the PREVIOUS rotation came from.
    if (meta.ip) family.ip = meta.ip;
    family.expiresAt = Math.min(now + REFRESH_SLIDING_MS, family.absoluteExpiresAt);
    await this.persistSessions();
    const nowSec = Math.floor(now / 1000);
    return { refreshToken: next, session: {
      accessToken: this.sign({ sub: user.id, sid: family.id, ver: version, aep: epoch, typ: "access", iat: nowSec, exp: nowSec + ACCESS_SECONDS }),
      expiresIn: ACCESS_SECONDS, user: userSummary(user),
    }};
  }

  async wsTicket(identity: RequestIdentity): Promise<string> {
    await this.load();
    const now = Math.floor(Date.now() / 1000);
    return this.sign({ sub: identity.user.id, sid: identity.sessionId, ver: identity.securityVersion,
      aep: identity.authEpoch, typ: "ws", iat: now, exp: now + 30 });
  }

  async logout(sessionId: string): Promise<void> {
    return this.exclusive(() => this.logoutUnsafe(sessionId));
  }

  private async logoutUnsafe(sessionId: string): Promise<void> {
    await this.load();
    const row = this.sessionData!.sessions.find((s) => s.id === sessionId);
    if (row) { row.revokedAt = Date.now(); await this.persistSessions(); this.notifyRevoked(row.id); }
  }

  async disable(identity: RequestIdentity): Promise<void> {
    return this.sharedMutation(() => this.disableUnsafe(identity));
  }

  private async disableUnsafe(identity: RequestIdentity): Promise<void> {
    if (!identity.user.owner) throw new AuthFailure(403, "Owner access required.");
    const data = await this.load();
    const now = Date.now();
    for (const row of this.sessionData!.sessions) if (!row.revokedAt) {
      row.revokedAt = now;
      this.notifyRevoked(row.id);
    }
    // Revoke first: a crash can leave auth enabled, but can never leave tokens
    // live after Settings says it was disabled and those credentials are re-used.
    await this.persistSessions();
    // Integration tokens follow the sessions' rule. Explicitly, AND by the
    // epoch bump below: the explicit stamp is what the Settings list shows,
    // the epoch is what catches a token this process never loaded.
    await this.tokens.revokeAll().catch(logger("auth").swallow("integration tokens not marked revoked when sign-in was turned off"));
    data.sessionEpoch = authEpoch(data) + 1;
    await this.persistAuth();
    const settings = await this.store.getSettings();
    await this.saveAuthSettings({ ...settings.auth, enabled: false, firstRunDismissed: true });
  }

  // Shared for the same reason as `login`, whose body this runs.
  async enableWithPassword(input: { username: string; password: string; totp?: string }, meta: { ua: string; ip?: string }) {
    return this.sharedMutation(() => this.enableWithPasswordUnsafe(input, meta));
  }

  private async enableWithPasswordUnsafe(input: { username: string; password: string; totp?: string }, meta: { ua: string; ip?: string }) {
    if ((await this.enabled())) throw new AuthFailure(409, "Authentication is already enabled.");
    const result = await this.loginUnsafe(input, meta);
    const settings = await this.store.getSettings();
    await this.saveAuthSettings({ ...settings.auth, enabled: true, firstRunDismissed: true });
    return result;
  }

  async security(identity: RequestIdentity): Promise<AuthSecurityOverview> {
    const data = await this.load();
    const user = data.users.find((u) => u.id === identity.user.id)!;
    const rows = this.sessionData!.sessions.filter((s) => s.userId === user.id && !s.revokedAt && s.absoluteExpiresAt > Date.now());
    // Lookups are cached and coalesced per address, and a failing provider
    // resolves to a scope-only description rather than rejecting — so awaiting
    // them here costs one round trip the first time a public IP is seen.
    const lookup = await this.ipLookupEnabled();
    const networks = await Promise.all(rows.map((row) => this.geo.describe(row.ip, lookup)));
    return { user: userSummary(user),
      ipLookup: lookup,
      trustProxy: await this.trustProxy(),
      sessions: rows.map((row, index) => sessionSummary(row, networks[index]!, identity.sessionId)),
      passkeys: user.passkeys.map(({ id, name, createdAt, lastUsedAt }) => ({ id, name, createdAt, lastUsedAt })),
    };
  }

  async listUsers(identity: RequestIdentity): Promise<AuthUserSummary[]> {
    if (!identity.user.owner) throw new AuthFailure(403, "Owner access required.");
    return (await this.load()).users.map(userSummary);
  }

  async updateWebAuthnSettings(identity: RequestIdentity, input: { canonicalUrl: string; rpId?: string }): Promise<{ canonicalUrl: string; rpId: string }> {
    return this.sharedMutation(async () => {
      if (!identity.user.owner) throw new AuthFailure(403, "Owner access required.");
      const webauthn = validateWebAuthnConfig(input);
      const settings = await this.store.getSettings();
      await this.saveAuthSettings({ ...settings.auth, ...webauthn, enabled: true, firstRunDismissed: true });
      return webauthn;
    });
  }

  /** `role` as it was sent. Judged after the owner check, so only an owner learns which roles exist. */
  async createSetupCode(identity: RequestIdentity, role: string = "member"): Promise<AuthSetupCode> {
    return this.sharedMutation(() => this.createSetupCodeUnsafe(identity, role));
  }

  private async createSetupCodeUnsafe(identity: RequestIdentity, role: string): Promise<AuthSetupCode> {
    if (!identity.user.owner) throw new AuthFailure(403, "Owner access required.");
    if (!isUserRole(role)) throw new AuthFailure(400, "Unknown role.");
    const data = await this.load();
    const code = b64url(randomBytes(18));
    const row: SetupCodeRow = { id: crypto.randomUUID(), hash: digest(code), createdBy: identity.user.id, expiresAt: Date.now() + SETUP_MS, role };
    data.setupCodes.push(row);
    await this.persistAuth();
    const canonicalUrl = (await this.settings())?.canonicalUrl;
    if (!canonicalUrl) throw new AuthFailure(400, "Configure a canonical URL before inviting accounts.");
    return { code, url: `${canonicalUrl}/?setup=${encodeURIComponent(code)}`, expiresAt: row.expiresAt, role };
  }

  async redeemSetupCode(input: { code: string; username: string; displayName?: string; password: string }, meta: { ua: string; ip?: string }) {
    return this.sharedMutation(() => this.redeemSetupCodeUnsafe(input, meta));
  }

  private async redeemSetupCodeUnsafe(input: { code: string; username: string; displayName?: string; password: string }, meta: { ua: string; ip?: string }) {
    const data = await this.load();
    this.limit(`setup:${meta.ip ?? "local"}`, 8, 5 * 60_000);
    const row = data.setupCodes.find((s) => !s.usedAt && s.expiresAt > Date.now() && safeEqual(s.hash, digest(input.code)));
    if (!row) throw new AuthFailure(400, "Setup link is invalid or expired.");
    this.validatePassword(input.password);
    const username = normalizeUsername(input.username);
    if (!username || data.users.some((u) => u.username === username)) throw new AuthFailure(400, "Unable to create account.");
    const user: StoredUser = { id: crypto.randomUUID(), username,
      displayName: input.displayName?.trim() || input.username.trim(), owner: false,
      disabled: false, createdAt: Date.now(), passkeys: [], externalIdentities: [], securityVersion: 1,
      password: { hash: await this.hashPassword(input.password) } };
    assignRole(user, isUserRole(row.role) ? row.role : "member");
    row.usedAt = Date.now();
    data.users.push(user);
    await this.persistAuth();
    return this.issueSession(user, meta);
  }

  async updatePassword(identity: RequestIdentity, input: { currentPassword: string; password: string }): Promise<void> {
    return this.sharedMutation(() => this.updatePasswordUnsafe(identity, input));
  }

  private async updatePasswordUnsafe(identity: RequestIdentity, input: { currentPassword: string; password: string }): Promise<void> {
    const data = await this.load();
    const user = data.users.find((u) => u.id === identity.user.id)!;
    if (!user.password || !(await argonVerify(user.password.hash, input.currentPassword))) throw new AuthFailure(401, "Current password is incorrect.");
    this.validatePassword(input.password);
    user.password = { hash: await this.hashPassword(input.password) };
    await this.bumpSecurity(user, identity.sessionId);
    await this.persistAuth();
  }

  async beginTotp(identity: RequestIdentity): Promise<AuthTotpSetup> {
    const data = await this.load();
    const user = data.users.find((u) => u.id === identity.user.id)!;
    const secret = toBase32(randomBytes(20));
    this.challenges.set(`totp:${user.id}`, { kind: "register", challenge: secret, userId: user.id, expiresAt: Date.now() + CHALLENGE_MS });
    return { secret, uri: `otpauth://totp/Dispatch:${encodeURIComponent(user.username)}?secret=${secret}&issuer=Dispatch` };
  }

  async confirmTotp(identity: RequestIdentity, code: string): Promise<void> {
    return this.sharedMutation(() => this.confirmTotpUnsafe(identity, code));
  }

  private async confirmTotpUnsafe(identity: RequestIdentity, code: string): Promise<void> {
    const data = await this.load();
    const challenge = this.challenges.get(`totp:${identity.user.id}`);
    const step = challenge && challenge.expiresAt >= Date.now() ? matchTotpStep(challenge.challenge, code) : null;
    if (!challenge || step === null) throw new AuthFailure(400, "Invalid verification code.");
    const user = data.users.find((u) => u.id === identity.user.id)!;
    // The enrolment code counts as used: it was on screen moments ago and must
    // not then double as a login.
    user.totp = { secret: challenge.challenge, enabledAt: Date.now(), lastStep: step };
    this.challenges.delete(`totp:${identity.user.id}`);
    await this.bumpSecurity(user, identity.sessionId);
    await this.persistAuth();
  }

  async disableTotp(identity: RequestIdentity, password: string): Promise<void> {
    return this.sharedMutation(() => this.disableTotpUnsafe(identity, password));
  }

  private async disableTotpUnsafe(identity: RequestIdentity, password: string): Promise<void> {
    const data = await this.load();
    const user = data.users.find((u) => u.id === identity.user.id)!;
    if (!user.password || !(await argonVerify(user.password.hash, password))) throw new AuthFailure(401, "Password is incorrect.");
    delete user.totp;
    await this.bumpSecurity(user, identity.sessionId);
    await this.persistAuth();
  }

  async registrationOptions(identity: RequestIdentity) {
    const data = await this.load();
    const user = data.users.find((u) => u.id === identity.user.id)!;
    const settings = await this.settings();
    if (!settings?.rpId || !settings.canonicalUrl) throw new AuthFailure(400, "Configure a canonical URL before adding passkeys.");
    const options = await generateRegistrationOptions({ rpName: "Dispatch", rpID: settings.rpId,
      userName: user.username, userDisplayName: user.displayName, userID: Buffer.from(user.id),
      attestationType: "none", authenticatorSelection: { residentKey: "required", userVerification: "required" },
      excludeCredentials: user.passkeys.map((p) => ({ id: p.id, transports: p.transports })) });
    this.challenges.set(`reg:${user.id}`, { kind: "register", challenge: options.challenge, userId: user.id, expiresAt: Date.now() + CHALLENGE_MS });
    return options;
  }

  async verifyRegistration(identity: RequestIdentity, response: RegistrationResponseJSON, name?: string): Promise<void> {
    return this.sharedMutation(() => this.verifyRegistrationUnsafe(identity, response, name));
  }

  private async verifyRegistrationUnsafe(identity: RequestIdentity, response: RegistrationResponseJSON, name?: string): Promise<void> {
    const data = await this.load();
    const settings = await this.settings();
    const challenge = this.challenges.get(`reg:${identity.user.id}`);
    if (!settings?.rpId || !settings.canonicalUrl || !challenge || challenge.expiresAt < Date.now()) throw new AuthFailure(400, "Passkey challenge expired.");
    const verified = await checkPasskeyRegistration({ response, expectedChallenge: challenge.challenge,
      expectedOrigin: settings.canonicalUrl, expectedRPID: settings.rpId, requireUserVerification: true });
    if (!verified.verified) throw new AuthFailure(400, "Passkey verification failed.");
    const user = data.users.find((u) => u.id === identity.user.id)!;
    const cred = verified.registrationInfo.credential;
    if (!user.passkeys.some((p) => p.id === cred.id)) user.passkeys.push({ id: cred.id,
      publicKey: b64url(cred.publicKey), counter: cred.counter, transports: response.response.transports,
      name: name?.trim() || "Passkey", createdAt: Date.now() });
    this.challenges.delete(`reg:${identity.user.id}`);
    await this.bumpSecurity(user, identity.sessionId);
    await this.persistAuth();
  }

  async authenticationOptions(meta?: { ip?: string }) {
    await this.load();
    this.limit(`passkey-options:${meta?.ip ?? "local"}`, 20);
    const settings = await this.settings();
    if (!settings?.rpId) throw new AuthFailure(400, "Passkeys are not configured.");
    const options = await generateAuthenticationOptions({ rpID: settings.rpId, userVerification: "required" });
    const id = b64url(randomBytes(18));
    this.challenges.set(`login:${id}`, { kind: "login", challenge: options.challenge, expiresAt: Date.now() + CHALLENGE_MS });
    return { id, options };
  }

  async verifyAuthentication(input: { id: string; response: AuthenticationResponseJSON }, meta: { ua: string; ip?: string }) {
    return this.sharedMutation(() => this.verifyAuthenticationUnsafe(input, meta));
  }

  private async verifyAuthenticationUnsafe(input: { id: string; response: AuthenticationResponseJSON }, meta: { ua: string; ip?: string }) {
    const data = await this.load();
    this.limit(`passkey:${meta.ip ?? "local"}`);
    const settings = await this.settings();
    const challenge = this.challenges.get(`login:${input.id}`);
    const user = data.users.find((u) => u.passkeys.some((p) => p.id === input.response.id) && !u.disabled);
    const passkey = user?.passkeys.find((p) => p.id === input.response.id);
    if (!settings?.rpId || !settings.canonicalUrl || !challenge || challenge.expiresAt < Date.now() || !user || !passkey) throw new AuthFailure(401, "Unable to sign in with this passkey.");
    const verified = await checkPasskeySignIn({ response: input.response,
      expectedChallenge: challenge.challenge, expectedOrigin: settings.canonicalUrl, expectedRPID: settings.rpId,
      credential: { id: passkey.id, publicKey: Buffer.from(passkey.publicKey, "base64url"), counter: passkey.counter, transports: passkey.transports },
      requireUserVerification: true });
    if (!verified.verified) throw new AuthFailure(401, "Unable to sign in with this passkey.");
    passkey.counter = verified.authenticationInfo.newCounter;
    passkey.lastUsedAt = Date.now();
    this.challenges.delete(`login:${input.id}`);
    await this.persistAuth();
    return this.issueSession(user, meta);
  }

  async removePasskey(identity: RequestIdentity, passkeyId: string): Promise<void> {
    return this.sharedMutation(() => this.removePasskeyUnsafe(identity, passkeyId));
  }

  private async removePasskeyUnsafe(identity: RequestIdentity, passkeyId: string): Promise<void> {
    const data = await this.load();
    const user = data.users.find((u) => u.id === identity.user.id)!;
    if (user.passkeys.length <= 1 && !user.password) throw new AuthFailure(400, "Add another login method before removing this passkey.");
    user.passkeys = user.passkeys.filter((p) => p.id !== passkeyId);
    await this.bumpSecurity(user, identity.sessionId);
    await this.persistAuth();
  }

  async revokeSession(identity: RequestIdentity, id: string): Promise<void> {
    return this.exclusive(() => this.revokeSessionUnsafe(identity, id));
  }

  private async revokeSessionUnsafe(identity: RequestIdentity, id: string): Promise<void> {
    await this.load();
    const row = this.sessionData!.sessions.find((s) => s.id === id && s.userId === identity.user.id);
    if (!row) throw new AuthFailure(404, "Session not found.");
    row.revokedAt = Date.now();
    await this.persistSessions();
    this.notifyRevoked(row.id);
  }

  async ownerResetUser(identity: RequestIdentity, userId: string, password: string): Promise<void> {
    return this.sharedMutation(() => this.ownerResetUserUnsafe(identity, userId, password));
  }

  private async ownerResetUserUnsafe(identity: RequestIdentity, userId: string, password: string): Promise<void> {
    if (!identity.user.owner) throw new AuthFailure(403, "Owner access required.");
    this.validatePassword(password);
    const data = await this.load();
    const user = data.users.find((u) => u.id === userId);
    if (!user) throw new AuthFailure(404, "Account not found.");
    const hash = await this.hashPassword(password);
    for (const row of this.sessionData!.sessions) if (row.userId === userId) {
      row.revokedAt = Date.now(); this.notifyRevoked(row.id);
    }
    await this.persistSessions();
    user.password = { hash };
    delete user.totp;
    user.securityVersion = securityVersion(user) + 1;
    await this.persistAuth();
  }

  async ownerDeleteUser(identity: RequestIdentity, userId: string): Promise<void> {
    return this.sharedMutation(() => this.ownerDeleteUserUnsafe(identity, userId));
  }

  private async ownerDeleteUserUnsafe(identity: RequestIdentity, userId: string): Promise<void> {
    if (!identity.user.owner) throw new AuthFailure(403, "Owner access required.");
    const data = await this.load();
    const user = data.users.find((u) => u.id === userId);
    if (!user) throw new AuthFailure(404, "Account not found.");
    // Deleting yourself would end the very session asking, and an install with
    // no owner left has nobody who can manage accounts or turn sign-in off —
    // recoverable only from the CLI. Other owners may go.
    if (user.id === identity.user.id) throw new AuthFailure(400, "You cannot delete your own account.");
    if (roleOf(user) === "owner" && ownerCount(data) <= 1) {
      throw new AuthFailure(400, "The last owner cannot be deleted.");
    }
    for (const row of this.sessionData!.sessions) if (row.userId === userId) this.notifyRevoked(row.id);
    this.sessionData!.sessions = this.sessionData!.sessions.filter((s) => s.userId !== userId);
    await this.persistSessions();
    data.users = data.users.filter((u) => u.id !== userId);
    await this.persistAuth();
  }

  async setUserRole(identity: RequestIdentity, userId: string, role: string | undefined): Promise<AuthUserSummary> {
    return this.sharedMutation(() => this.setUserRoleUnsafe(identity, userId, role));
  }

  private async setUserRoleUnsafe(identity: RequestIdentity, userId: string, role: string | undefined): Promise<AuthUserSummary> {
    if (!identity.user.owner) throw new AuthFailure(403, "Owner access required.");
    if (!isUserRole(role)) throw new AuthFailure(400, "Unknown role.");
    const data = await this.load();
    const user = data.users.find((u) => u.id === userId);
    if (!user) throw new AuthFailure(404, "Account not found.");
    if (roleOf(user) === role) return userSummary(user);
    // The same floor deletion keeps: with no owner left, nobody can manage
    // accounts or turn sign-in off, and the only way back is the local CLI.
    // Demoting YOURSELF is allowed while another owner remains — it is the
    // ordinary way to hand an install over.
    if (roleOf(user) === "owner" && ownerCount(data) <= 1) {
      throw new AuthFailure(400, "The last owner cannot be demoted.");
    }
    assignRole(user, role);
    await this.persistAuth();
    // No session is revoked and no securityVersion bumped: a role change is not
    // a credential change, and signing the person out would be a needless
    // surprise. HTTP requests re-read the account each time, and open sockets
    // close on the next `identityStillValid` poll, which compares the role.
    return userSummary(user);
  }
}
