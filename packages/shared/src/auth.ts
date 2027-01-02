/** Provider-neutral identity and session contracts shared by server and SPA. */
import type { SessionClient } from "./user-agent.js";

export type AuthMethod = "password" | "passkey";

/**
 * What a signed-in person may do. Ordered: each role can do everything the one
 * after it can.
 *
 * - `owner`  — everything, including accounts, sign-in settings and plugins.
 * - `member` — what an invited account always could: everything but those.
 * - `viewer` — read-only. Browses projects, chats, transcripts, PRs, diffs and
 *   artifacts; cannot send, start, stop, answer, run, edit, merge or manage.
 *
 * The server is the only enforcer. The SPA reads this to hide controls that
 * would be refused anyway, never to decide what is allowed.
 */
export const USER_ROLES = ["owner", "member", "viewer"] as const;
export type UserRole = (typeof USER_ROLES)[number];

const ROLE_RANK: Record<UserRole, number> = { owner: 2, member: 1, viewer: 0 };

/** Whether `role` carries at least the privileges of `min`. */
export function roleAtLeast(role: UserRole, min: UserRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[min];
}

export function isUserRole(value: unknown): value is UserRole {
  return typeof value === "string" && (USER_ROLES as readonly string[]).includes(value);
}

export interface AuthUserSummary {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  /**
   * `role === "owner"`, kept because it predates roles and code on both sides
   * still asks the yes/no question. Always derived from `role`, never stored
   * independently of it, so the two cannot disagree.
   */
  owner: boolean;
  disabled: boolean;
  createdAt: number;
  hasPassword: boolean;
  passkeyCount: number;
  totpEnabled: boolean;
}

/**
 * Where a session's IP sits. Only `public` addresses can be geolocated at all;
 * the rest are stated as what they are rather than looked up and blanked.
 */
export type SessionNetworkScope = "loopback" | "private" | "public" | "unknown";

export interface SessionNetwork {
  scope: SessionNetworkScope;
  /** Owning network, from the IP lookup — e.g. "Frontier Communications". */
  isp?: string;
  /** Organisation, when the provider reports one distinct from the ISP. */
  org?: string;
  city?: string;
  region?: string;
  country?: string;
  /** ISO 3166-1 alpha-2, for the flag the SPA renders. */
  countryCode?: string;
  timezone?: string;
  /** When the lookup answered. Absent when no lookup has run. */
  lookedUpAt?: number;
  /** Why there is no geo data, when a lookup was attempted and failed. */
  error?: string;
}

/** An address a session was used from, and the first and last refresh that came from it. */
export interface SessionAddress {
  ip: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface AuthSessionSummary {
  id: string;
  current: boolean;
  createdAt: number;
  /** Last refresh-token rotation — i.e. last re-authentication, not last use. */
  lastUsedAt: number;
  /**
   * Last authenticated request or socket ticket from this session. This is the
   * "last seen" a human means; `lastUsedAt` only moves every ACCESS_SECONDS.
   */
  lastSeenAt: number;
  expiresAt: number;
  absoluteExpiresAt: number;
  userAgent: string;
  /** Parsed from `userAgent` server-side so both surfaces agree on the label. */
  client: SessionClient;
  /** Where it is now. `network` describes this one. */
  ip?: string;
  /** Everywhere it has been, `ip` first, then most recent first. Capped by the server. */
  addresses: SessionAddress[];
  network: SessionNetwork;
}

export interface AuthEndedSession extends AuthSessionSummary {
  /** Absent when it is not known: a credential change the session file never heard of ended it. */
  endedAt?: number;
}

/** One account's connections to this Dispatch, as an owner sees them. */
export interface AuthAccountActivity {
  userId: string;
  /** Last authenticated request from any of its sessions, ended ones included. Absent if it never had one here. */
  lastSeenAt?: number;
  /** Signed in now. Most recently seen first, as is `ended`. */
  sessions: AuthSessionSummary[];
  /** The latest few that are over; `endedCount` is all of them. */
  ended: AuthEndedSession[];
  endedCount: number;
}

export interface AuthStatus {
  enabled: boolean;
  configured: boolean;
  firstRunDismissed: boolean;
  canonicalUrl?: string;
  rpId?: string;
  user: AuthUserSummary | null;
}

export interface AuthSessionResponse {
  accessToken: string;
  expiresIn: number;
  user: AuthUserSummary;
}

/**
 * Reverse-proxy trust, as the session panel needs to explain it: what is saved,
 * what the environment supplies underneath it, and what this PROCESS is actually
 * enforcing. Three values rather than one because the setting only takes effect
 * at boot — the panel has to be able to say "saved, restart to apply" instead of
 * claiming a change that is still sitting in config.json.
 */
export interface AuthTrustProxy {
  /** The saved setting. Empty means "whatever the environment says". */
  configured: string;
  /** `DISPATCH_TRUST_PROXY`, the fallback under `configured`. */
  fromEnv: string;
  /**
   * What this running process resolved at boot, in words — empty if it trusts
   * nobody, `any upstream` for blanket trust. The OUTCOME, never the raw
   * setting: `off` is a valid value whose outcome is "nobody".
   */
  active: string;
  /** `configured`/`fromEnv` resolve to something the process isn't running. */
  pendingRestart: boolean;
}

export interface AuthSecurityOverview {
  user: AuthUserSummary;
  sessions: AuthSessionSummary[];
  /** Whether public session IPs are being geolocated (Settings opt-out). */
  ipLookup: boolean;
  trustProxy: AuthTrustProxy;
  passkeys: Array<{ id: string; name: string; createdAt: number; lastUsedAt?: number }>;
}

/** A pending authenticator enrollment: the key to type, and the URI to scan. */
export interface AuthTotpSetup {
  secret: string;
  uri: string;
}

export interface AuthSetupCode {
  code: string;
  url: string;
  expiresAt: number;
  /** The role the account redeemed from this link will have. */
  role: UserRole;
}
