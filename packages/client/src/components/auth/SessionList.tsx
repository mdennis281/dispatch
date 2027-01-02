/**
 * Active sessions — the list, and the per-session detail modal behind it.
 *
 * The list answers "is anything here not me?" at a glance: device, last seen,
 * and where it is on the network. Everything else — the raw user-agent, both
 * expiries, the geolocation provider's answer in full — lives one click deeper,
 * because a row that shows all of it shows none of it.
 */
import { useState } from "react";
import { Bot, Globe, Laptop, MapPin, Smartphone, Tablet, Trash2 } from "lucide-react";
import { describeSessionClient, type AuthEndedSession, type AuthSecurityOverview, type AuthSessionSummary, type SessionNetwork } from "@dispatch/shared";
import { Button } from "../ui/Button.js";
import { Switch } from "../ui/Switch.js";
import { Modal, TextInput } from "../sidebar/Modal.js";
import { relTime, untilShort } from "../../lib/format.js";

const SCOPE_LABEL: Record<SessionNetwork["scope"], string> = {
  loopback: "This machine",
  private: "Local network",
  public: "Internet",
  unknown: "Unknown network",
};

function DeviceIcon({ session }: { session: AuthSessionSummary }) {
  const Icon = session.client.bot ? Bot
    : session.client.device === "mobile" ? Smartphone
    : session.client.device === "tablet" ? Tablet
    : Laptop;
  return <Icon className="size-3.5 shrink-0 text-faint" />;
}

/** 🇺🇸 from "US" — regional indicators, so no flag assets ship for this. */
function flag(countryCode: string | undefined): string {
  if (!countryCode || !/^[A-Za-z]{2}$/.test(countryCode)) return "";
  return String.fromCodePoint(...[...countryCode.toUpperCase()].map((c) => 0x1f1a5 + c.charCodeAt(0)));
}

function place(network: SessionNetwork): string | null {
  const parts = [network.city, network.region, network.countryCode ?? network.country].filter(Boolean);
  return parts.length ? `${flag(network.countryCode)} ${parts.join(", ")}`.trim() : null;
}

/** The one-line network summary a row shows: the most specific thing we know. */
function networkLine(session: AuthSessionSummary): string {
  const located = place(session.network);
  const ip = session.ip ?? "unknown IP";
  if (located) return `${ip} · ${located}${session.network.isp ? ` · ${session.network.isp}` : ""}`;
  return `${ip} · ${SCOPE_LABEL[session.network.scope]}`;
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  if (value === null || value === undefined || value === "") return null;
  return <div className="flex gap-3 py-1 text-xs">
    <span className="w-28 shrink-0 text-faint">{label}</span>
    <span className="min-w-0 flex-1 break-words text-secondary">{value}</span>
  </div>;
}

function when(ts: number): string {
  return `${relTime(ts)} · ${new Date(ts).toLocaleString()}`;
}

/** A session's row: what it is, when it was last seen and where. Opens the detail. */
export function SessionRow({ session, ended, onOpen, onRevoke }: {
  session: AuthEndedSession;
  /** Over: it says when it ended, and there is nothing left to revoke. */
  ended?: boolean;
  onOpen: () => void;
  onRevoke?: () => void;
}) {
  return <div className="flex items-center gap-2 rounded bg-inset px-2 py-1.5">
    <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={onOpen}>
      <DeviceIcon session={session} />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-1.5 text-xs">
          <span className={`truncate ${ended ? "text-muted" : "text-secondary"}`}>{describeSessionClient(session.client)}</span>
          {session.current && <span className="shrink-0 text-2xs text-accent">This device</span>}
          {ended && <span className="shrink-0 text-2xs text-faint">Ended{session.endedAt ? ` ${relTime(session.endedAt)}` : ""}</span>}
        </span>
        <span className="mt-px flex items-center gap-1 truncate text-2xs text-faint">
          {session.network.scope === "public" ? <Globe className="size-2.5 shrink-0" /> : <MapPin className="size-2.5 shrink-0" />}
          <span className="truncate">{relTime(session.lastSeenAt)} · {networkLine(session)}</span>
        </span>
      </span>
    </button>
    {onRevoke && <Button variant="danger" disabled={session.current} onClick={onRevoke}>Revoke</Button>}
  </div>;
}

export function SessionDetail({ session, account, ended, onClose, onRevoke }: {
  session: AuthEndedSession;
  /** Whose it is, when that is not simply the reader's. */
  account?: string;
  ended?: boolean;
  onClose: () => void;
  onRevoke?: () => void;
}) {
  const { client, network } = session;
  const earlier = session.addresses.filter((a) => a.ip !== session.ip);
  return <Modal
    open
    onClose={onClose}
    width={520}
    icon={<DeviceIcon session={session} />}
    title={describeSessionClient(client)}
    description={session.current ? "This device — the session you are reading this in"
      : `${ended ? "Ended session" : "Signed in"}${account ? ` · ${account}` : ended ? "" : " elsewhere"}`}
    footer={onRevoke && <Button
      variant="danger"
      leftIcon={<Trash2 />}
      disabled={session.current}
      onClick={onRevoke}
    >{session.current ? "Sign out from the account panel" : "Revoke this session"}</Button>}
  >
    <div className="space-y-4">
      <section>
        <p className="mb-1 text-2xs font-medium uppercase tracking-wide text-faint">Client</p>
        <Row label="Browser" value={client.browser ?? "Unrecognised"} />
        <Row label="Operating system" value={client.os ?? "Unrecognised"} />
        <Row label="Device" value={client.bot ? "Automation / non-browser client" : client.device} />
        <Row label="Engine" value={client.engine} />
        {/* Everything above is inferred from this string; show it so a wrong
            inference is diagnosable rather than just puzzling. */}
        <Row label="User agent" value={<span className="cm-mono text-2xs text-muted">{session.userAgent || "(none sent)"}</span>} />
      </section>

      <section>
        <p className="mb-1 text-2xs font-medium uppercase tracking-wide text-faint">Network</p>
        <Row label="IP address" value={<span className="cm-mono">{session.ip ?? "unknown"}</span>} />
        <Row label="Scope" value={SCOPE_LABEL[network.scope]} />
        <Row label="ISP" value={network.isp} />
        <Row label="Organisation" value={network.org} />
        <Row label="Location" value={place(network)} />
        <Row label="Timezone" value={network.timezone} />
        {network.scope === "public" && !network.lookedUpAt && <Row label="Lookup" value="Off — enable IP lookup to resolve ISP and location." />}
        {earlier.length > 0 && <Row label="Earlier addresses" value={<ul className="space-y-0.5">
          {earlier.map((a) => <li key={a.ip}><span className="cm-mono">{a.ip}</span> <span className="text-faint">· until {when(a.lastSeenAt)}</span></li>)}
        </ul>} />}
        {network.error && <Row label="Lookup" value={<span className="text-warning">Failed: {network.error}</span>} />}
        {network.scope !== "public" && network.scope !== "unknown" && <Row label="Lookup" value="Not applicable — private addresses are never sent off this machine." />}
      </section>

      <section>
        <p className="mb-1 text-2xs font-medium uppercase tracking-wide text-faint">Timeline</p>
        <Row label="Last seen" value={when(session.lastSeenAt)} />
        <Row label="Last sign-in refresh" value={when(session.lastUsedAt)} />
        <Row label="Signed in" value={when(session.createdAt)} />
        {ended
          ? <Row label="Ended" value={session.endedAt ? when(session.endedAt) : "Unknown — the account's credentials or sign-in changed"} />
          : <>
            <Row label="Idle expiry" value={`in ${untilShort(session.expiresAt)} · ${new Date(session.expiresAt).toLocaleString()}`} />
            <Row label="Hard expiry" value={`in ${untilShort(session.absoluteExpiresAt)} · ${new Date(session.absoluteExpiresAt).toLocaleString()}`} />
          </>}
      </section>
    </div>
  </Modal>;
}

/**
 * Behind a reverse proxy, every session arrives from the proxy — so the list
 * becomes N rows all claiming one private address, which is the one shape that
 * defeats the whole panel. Detected rather than explained in prose because the
 * operator reading these identical rows has no reason to suspect the IPs are
 * wrong; they look like perfectly ordinary LAN addresses.
 */
function looksProxied(security: AuthSecurityOverview): boolean {
  if (security.trustProxy.active) return false;
  const ips = new Set(security.sessions.filter((s) => s.network.scope === "private").map((s) => s.ip));
  return ips.size === 1 && security.sessions.length > 2;
}

function TrustProxyField({ security, onSave }: {
  security: AuthSecurityOverview;
  onSave: (value: string) => Promise<void>;
}) {
  const { configured, fromEnv, active, pendingRestart } = security.trustProxy;
  const [value, setValue] = useState(configured);
  const dirty = value.trim() !== configured;

  return <form
    className="mt-2.5 cm-hairline-t pt-2.5"
    onSubmit={(event) => { event.preventDefault(); void onSave(value); }}
  >
    <p className="text-xs font-medium text-secondary">Trusted proxies</p>
    <p className="mt-1 text-2xs leading-relaxed text-faint">
      Addresses allowed to set <span className="cm-mono">X-Forwarded-For</span>. Set this to your reverse
      proxy (<span className="cm-mono">10.0.0.1</span>, a CIDR range, or a comma-separated list) so sessions
      show the real client IP instead of the proxy&rsquo;s. The proxy must send the header — on HAProxy
      that is <span className="cm-mono">option forwardfor</span>.{" "}
      {/* What empty MEANS depends on the environment, so say which one applies
          rather than the one that is true more often. Told flatly that empty
          trusts nobody, an operator with DISPATCH_TRUST_PROXY set would clear
          the box to turn trust off and it would stay exactly as it was. */}
      {fromEnv
        ? <>Leave empty to defer to <span className="cm-mono">DISPATCH_TRUST_PROXY</span>, or type{" "}
          <span className="cm-mono">off</span> to countermand it and trust nobody.</>
        : <>Leave empty to trust nobody.</>}
    </p>
    <div className="mt-2 flex gap-2">
      <TextInput
        value={value}
        placeholder={fromEnv ? `${fromEnv} (from DISPATCH_TRUST_PROXY)` : "no proxy trusted"}
        onChange={(e) => setValue(e.target.value)}
      />
      <Button type="submit" disabled={!dirty}>Save</Button>
    </div>
    {pendingRestart
      ? <p className="mt-1 text-2xs text-warning">
          Saved. Restart Dispatch to apply it{active ? ` — still trusting ${active}` : " — nothing is trusted yet"}.
        </p>
      : active && <p className="mt-1 text-2xs text-faint">
          Trusting <span className="cm-mono">{active}</span>. Addresses below update as each session refreshes.
        </p>}
  </form>;
}

export function SessionList({ security, admin, onRevoke, onToggleLookup, onSaveTrustProxy }: {
  security: AuthSecurityOverview;
  /**
   * Whether to offer the two install-wide controls below the list (IP lookup,
   * trusted proxies). Both are owner-only on the server, and every other
   * account used to be shown switches whose only outcome was a 403.
   */
  admin: boolean;
  onRevoke: (id: string) => Promise<void>;
  onToggleLookup: (enabled: boolean) => Promise<void>;
  onSaveTrustProxy: (value: string) => Promise<void>;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  const open = security.sessions.find((s) => s.id === openId) ?? null;
  const anyPublic = security.sessions.some((s) => s.network.scope === "public");

  return <div className="rounded-lg border border-line p-3">
    <p className="mb-2 text-xs font-medium text-secondary">Active sessions</p>
    {looksProxied(security) && <p className="mb-2 rounded bg-inset px-2 py-1.5 text-2xs leading-relaxed text-warning">
      Every session here is on the same local address. If Dispatch is behind a reverse proxy, that is the
      proxy&rsquo;s IP, not each device&rsquo;s — name it under Trusted proxies below.
    </p>}
    <div className="space-y-1">
      {security.sessions.map((session) => <SessionRow
        key={session.id}
        session={session}
        onOpen={() => setOpenId(session.id)}
        onRevoke={() => void onRevoke(session.id)}
      />)}
    </div>

    {admin && <><div className="mt-2.5 cm-hairline-t pt-2.5">
      <Switch
        checked={security.ipLookup}
        onChange={(value) => void onToggleLookup(value)}
        label="Look up ISP and location for public IPs"
      />
      <p className="mt-1 text-2xs leading-relaxed text-faint">
        Sends only public session IPs to ipwho.is. Loopback and local-network addresses are never sent.
        {!anyPublic && " None of your own sessions is on a public address."}
      </p>
    </div>

    <TrustProxyField security={security} onSave={onSaveTrustProxy} /></>}

    {open && <SessionDetail
      session={open}
      onClose={() => setOpenId(null)}
      onRevoke={() => { setOpenId(null); void onRevoke(open.id); }}
    />}
  </div>;
}
