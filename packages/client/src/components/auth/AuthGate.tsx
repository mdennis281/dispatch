import { useState, type FormEvent, type ReactNode } from "react";
import { KeyRound, ShieldCheck } from "lucide-react";
import { startAuthentication } from "@simplewebauthn/browser";
import type { AuthSessionResponse } from "@dispatch/shared";
import { Button } from "../ui/Button.js";
import { Field, InlineError, TextInput } from "../sidebar/Modal.js";
import { authPost, useAuth } from "../../stores/auth.js";
import { startLiveApp } from "../../lib/live.js";
import { clearArtifactCacheOnLogout } from "../../lib/artifactCache.js";
import { BootScreen } from "../brand/BootScreen.js";

async function enter(session: AuthSessionResponse): Promise<void> {
  const before = useAuth.getState().ended?.userId;
  if (before && before !== session.user.id) {
    // Somebody else, in a tab still holding the last person's chats, cached
    // artifacts and unsent messages. The cookie is already the new person's.
    await clearArtifactCacheOnLogout();
    location.reload();
    return;
  }
  useAuth.getState().applySession(session);
  const status = useAuth.getState().status;
  if (status) useAuth.getState().applyStatus({ ...status, enabled: true, configured: true, firstRunDismissed: true, user: session.user });
  // The gate only ever renders inside the full shell, never the log popup.
  startLiveApp({ shell: true });
}

function Card({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <div className="w-full max-w-md rounded-xl border border-line-strong bg-overlay p-6 shadow-[var(--shadow-pop)]">
      <div className="mb-5 flex items-start gap-3">
        <span className="flex size-9 items-center justify-center rounded-lg text-accent [&_svg]:size-5"><ShieldCheck /></span>
        <div><h1 className="text-lg font-semibold text-primary">{title}</h1><p className="mt-1 text-sm text-muted">{description}</p></div>
      </div>
      {children}
    </div>
  );
}

function Login() {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const setup = new URLSearchParams(location.search).get("setup");
  const [redeem, setRedeem] = useState(!!setup);
  const wasSignedIn = useAuth((state) => state.ended?.userId !== undefined);

  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(null);
    try {
      const path = redeem ? "/api/auth/setup/redeem" : "/api/auth/login";
      const session = await authPost<AuthSessionResponse>(path, redeem
        ? { code: setup, username, password }
        : { username, password, totp: totp || undefined });
      if (redeem) history.replaceState(null, "", location.pathname);
      await enter(session);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  async function passkey() {
    setBusy(true); setError(null);
    try {
      const begin = await authPost<{ id: string; options: Parameters<typeof startAuthentication>[0]["optionsJSON"] }>("/api/auth/passkeys/login/options");
      const response = await startAuthentication({ optionsJSON: begin.options });
      await enter(await authPost<AuthSessionResponse>("/api/auth/passkeys/login/verify", { id: begin.id, response }));
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  return <Card title={redeem ? "Create your Dispatch account" : "Sign in to Dispatch"}
    description={redeem ? "This one-time invitation expires shortly."
      : wasSignedIn ? "Your session ended. Sign in to carry on where you were."
      : "Your chats and configuration are shared across all accounts."}>
    <form className="space-y-3" onSubmit={submit}>
      <Field label="Username" required><TextInput autoComplete="username webauthn" value={username} onChange={(e) => setUsername(e.target.value)} /></Field>
      <Field label="Password" required><TextInput type="password" autoComplete={redeem ? "new-password" : "current-password"} value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
      {!redeem && <Field label="Authenticator code" hint="only if enabled"><TextInput inputMode="numeric" autoComplete="one-time-code" value={totp} onChange={(e) => setTotp(e.target.value.replace(/\D/g, "").slice(0, 6))} /></Field>}
      <InlineError message={error} />
      <Button className="w-full" size="md" variant="primary" type="submit" disabled={busy}>{busy ? "Please wait…" : redeem ? "Create account" : "Sign in"}</Button>
      {!redeem && <Button className="w-full" size="md" type="button" onClick={() => void passkey()} disabled={busy} leftIcon={<KeyRound />}>Sign in with a passkey</Button>}
      {redeem && <Button className="w-full" variant="link" type="button" onClick={() => setRedeem(false)}>Back to sign in</Button>}
    </form>
  </Card>;
}

/**
 * Sign-in only.
 *
 * The "Protect Dispatch" first-run card used to live here as an overlay that
 * fired on top of the app shell the first time a fresh install loaded. It is now
 * the FIRST STEP of `setup/SetupWizard.tsx`, because it was never the only thing
 * a new install needed set up — it was just the only thing that asked. Enabling
 * auth is still optional, and `firstRunDismissed` still records the answer; the
 * wizard writes it through the same endpoint.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const ready = useAuth((state) => state.ready);
  const status = useAuth((state) => state.status);
  const user = useAuth((state) => state.user);
  if (!ready || !status) return <BootScreen />;
  if (status.enabled && !user) return <div className="grid min-h-screen place-items-center bg-app p-5"><Login /></div>;
  return <>{children}</>;
}
