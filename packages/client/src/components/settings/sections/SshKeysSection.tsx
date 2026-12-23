/**
 * Settings → SSH keys. The app's SSH identities and who may use them.
 *
 * A key here is USED by agents, never read: a chat granted one signs with it
 * through its shells' SSH_AUTH_SOCK, and no route — this page included —
 * ever returns a private key. So the page is about two things: getting keys
 * in (generate, or paste one in once), and deciding who holds them: project
 * grants (every chat AND sub-app of the project) made here or from a chat's
 * card, chat grants made only from cards, plugin grants made only here.
 *
 * Like Integrations, nothing here rides the settings draft: every action
 * applies the moment it's clicked, and the save bar ignores the section. The
 * list is a store (stores/sshKeys.ts) so a grant approved in a chat appears
 * here without a reload.
 */
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Check, Copy, KeySquare, Pencil, Plus, Trash2, X } from "lucide-react";
import type { SshKeyGrant, SshKeyPluginGrant, SshKeyPluginOption, SshKeySummary } from "@dispatch/shared";
import { Button } from "../../ui/Button.js";
import { Chip } from "../../ui/Chip.js";
import { Select } from "../../ui/Select.js";
import { Field, InlineError, TextArea, TextInput } from "../../sidebar/Modal.js";
import { useAuth } from "../../../stores/auth.js";
import { useRealProjects } from "../../../stores/projects.js";
import { useSshKeys } from "../../../stores/sshKeys.js";
import { api } from "../../../lib/api.js";
import { relTime } from "../../../lib/format.js";
import { cn } from "../../../lib/cn.js";

/** Owner-only on the server; on an open install the one local person is the owner. */
function useCanManage(): boolean {
  const enabled = useAuth((s) => s.status?.enabled === true);
  const owner = useAuth((s) => s.user?.owner === true);
  return !enabled || owner;
}

export function SshKeysSection() {
  const { listing, error, load } = useSshKeys();
  const canManage = useCanManage();
  const [adding, setAdding] = useState<"generate" | "import" | null>(null);

  useEffect(() => {
    void load();
  }, [load]);

  const grantsByKey = useMemo(() => {
    const m = new Map<string, SshKeyGrant[]>();
    for (const g of listing?.grants ?? []) m.set(g.keyId, [...(m.get(g.keyId) ?? []), g]);
    return m;
  }, [listing]);
  const pluginGrantsByKey = useMemo(() => {
    const m = new Map<string, SshKeyPluginGrant[]>();
    for (const g of listing?.pluginGrants ?? []) m.set(g.keyId, [...(m.get(g.keyId) ?? []), g]);
    return m;
  }, [listing]);

  return (
    <div className="space-y-3">
      <div className="rounded-lg border border-line p-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-medium text-secondary">Keys</p>
            <p className="text-2xs text-faint">
              Agents ask for a key with <span className="cm-mono">ssh_key_request</span>, or for a new one with{" "}
              <span className="cm-mono">ssh_key_create</span>; you choose this chat or the whole project. Granted keys just work with <span className="cm-mono">ssh</span>,{" "}
              <span className="cm-mono">git</span> and <span className="cm-mono">scp</span> in that chat's shells — and a
              project grant in the project's sub-apps too. Plugins that declare the{" "}
              <span className="cm-mono">ssh</span> capability can be handed a key here.
            </p>
          </div>
          {canManage && !adding && (
            <div className="flex gap-2">
              <Button leftIcon={<Plus />} onClick={() => setAdding("generate")}>
                Generate
              </Button>
              <Button onClick={() => setAdding("import")}>Import</Button>
            </div>
          )}
        </div>

        <div className="mt-2 space-y-2">
          {!canManage && <p className="text-xs text-muted">Only the owner can add, change or grant SSH keys.</p>}
          {adding && (
            <AddKeyForm
              mode={adding}
              onDone={() => {
                setAdding(null);
                void load();
              }}
              onCancel={() => setAdding(null)}
            />
          )}
          <InlineError message={error} />
          {listing === null && !error ? (
            <p className="text-xs text-faint">Loading…</p>
          ) : listing && listing.keys.length === 0 ? (
            <p className="text-xs text-faint">No SSH keys yet. Generate one, then add its public key to the hosts it should reach.</p>
          ) : (
            listing?.keys.map((k) => (
              <KeyRow
                key={k.id}
                sshKey={k}
                grants={grantsByKey.get(k.id) ?? []}
                pluginGrants={pluginGrantsByKey.get(k.id) ?? []}
                plugins={listing.plugins ?? []}
                chatTitles={listing.chatTitles}
                canManage={canManage}
                onChanged={() => void load()}
              />
            ))
          )}
        </div>
      </div>
    </div>
  );
}

function AddKeyForm({ mode, onDone, onCancel }: { mode: "generate" | "import"; onDone: () => void; onCancel: () => void }) {
  const [name, setName] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.sshKeys.create(
        mode === "generate"
          ? { mode, name }
          : { mode, name, privateKey, ...(passphrase ? { passphrase } : {}) },
      );
      // The pasted key is gone from the page the moment it is stored.
      setPrivateKey("");
      setPassphrase("");
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="space-y-3 rounded-md border border-line bg-inset/40 p-3" onSubmit={submit}>
      <Field label="Name" hint="what agents and cards call it">
        <TextInput autoFocus value={name} placeholder="deploy@prod" maxLength={64} onChange={(e) => setName(e.target.value)} />
      </Field>
      {mode === "generate" ? (
        <p className="text-2xs leading-snug text-faint">
          A new ed25519 key. Its private half never leaves Dispatch — copy the public key into each host's{" "}
          <span className="cm-mono">~/.ssh/authorized_keys</span> (or a deploy-key setting) after.
        </p>
      ) : (
        <>
          <Field label="Private key" hint="the file without .pub">
            <TextArea
              rows={6}
              value={privateKey}
              spellCheck={false}
              autoComplete="off"
              placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
              className="cm-mono !text-2xs"
              onChange={(e) => setPrivateKey(e.target.value)}
            />
          </Field>
          <Field label="Passphrase" hint="PEM keys only">
            <TextInput type="password" value={passphrase} autoComplete="off" onChange={(e) => setPassphrase(e.target.value)} />
          </Field>
          <p className="text-2xs leading-snug text-faint">
            Stored encrypted on this machine and never shown again. A passphrase-protected OpenSSH key can't be
            opened here — strip the passphrase from a copy with <span className="cm-mono">ssh-keygen -p</span> first.
          </p>
        </>
      )}
      <InlineError message={error} />
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
        <Button
          type="submit"
          variant="primary"
          disabled={busy || !name.trim() || (mode === "import" && !privateKey.trim())}
        >
          {mode === "generate" ? "Generate key" : "Import key"}
        </Button>
      </div>
    </form>
  );
}

function KeyRow({
  sshKey,
  grants,
  pluginGrants,
  plugins,
  chatTitles,
  canManage,
  onChanged,
}: {
  sshKey: SshKeySummary;
  grants: SshKeyGrant[];
  pluginGrants: SshKeyPluginGrant[];
  plugins: SshKeyPluginOption[];
  chatTitles: Record<string, string>;
  canManage: boolean;
  onChanged: () => void;
}) {
  const projects = useRealProjects();
  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? id;
  const [copied, setCopied] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(sshKey.name);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pick, setPick] = useState("");

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const projectGrants = grants.filter((g) => g.scope === "project");
  const chatGrants = grants.filter((g) => g.scope === "chat");
  const grantable = projects.filter((p) => !projectGrants.some((g) => g.projectId === p.id));
  const grantablePlugins = plugins.filter((p) => p.canUse && !pluginGrants.some((g) => g.pluginId === p.id));
  const pluginOf = (id: string) => plugins.find((p) => p.id === id);
  // One picker for both kinds; the value says which (`project:<id>` / `plugin:<id>`).
  const pickOptions = [
    { value: "", label: "Grant to…" },
    ...grantable.map((p) => ({ value: `project:${p.id}`, label: p.name, group: "Projects — chats and sub-apps" })),
    ...grantablePlugins.map((p) => ({ value: `plugin:${p.id}`, label: p.name, group: "Plugins" })),
  ];
  const grant = (value: string) => {
    const cut = value.indexOf(":");
    const [kind, target] = [value.slice(0, cut), value.slice(cut + 1)];
    return kind === "plugin" ? api.sshKeys.grantPlugin(sshKey.id, target) : api.sshKeys.grantProject(sshKey.id, target);
  };

  return (
    <div className="rounded-md border border-line-soft bg-panel-2/40 p-2.5">
      <div className="flex flex-wrap items-start gap-2">
        <KeySquare className="mt-0.5 size-3.5 shrink-0 text-muted" />
        <div className="min-w-0 flex-1">
          {renaming ? (
            <form
              className="flex items-center gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                void run(() => api.sshKeys.rename(sshKey.id, name)).then(() => setRenaming(false));
              }}
            >
              <TextInput autoFocus value={name} maxLength={64} onChange={(e) => setName(e.target.value)} className="!py-0.5" />
              <Button type="submit" variant="primary" leftIcon={<Check />} disabled={!name.trim()} aria-label="Save name" />
              <Button type="button" leftIcon={<X />} onClick={() => setRenaming(false)} aria-label="Cancel rename" />
            </form>
          ) : (
            <p className="flex items-center gap-1.5 text-sm font-medium text-primary">
              <span className="break-words">{sshKey.name}</span>
              <Chip tone="muted">{sshKey.source}</Chip>
            </p>
          )}
          <p className="cm-mono break-all text-2xs text-faint">
            {sshKey.type} · {sshKey.fingerprint}
          </p>
          <p className="text-2xs text-faint">
            Added {relTime(sshKey.createdAt)}
            {sshKey.lastUsedAt ? ` · last used ${relTime(sshKey.lastUsedAt)}` : " · never used"}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            leftIcon={copied ? <Check /> : <Copy />}
            onClick={() =>
              void navigator.clipboard?.writeText(sshKey.publicKey).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              })
            }
          >
            {copied ? "Copied" : "Public key"}
          </Button>
          {canManage && !renaming && (
            <Button leftIcon={<Pencil />} aria-label={`Rename ${sshKey.name}`} onClick={() => setRenaming(true)} />
          )}
          {canManage &&
            (confirmDelete ? (
              <>
                <Button variant="danger" onClick={() => void run(() => api.sshKeys.remove(sshKey.id))}>
                  Delete key
                </Button>
                <Button leftIcon={<X />} aria-label="Keep key" onClick={() => setConfirmDelete(false)} />
              </>
            ) : (
              <Button leftIcon={<Trash2 />} aria-label={`Delete ${sshKey.name}`} onClick={() => setConfirmDelete(true)} />
            ))}
        </div>
      </div>
      {confirmDelete && (
        <p className="mt-1.5 text-2xs text-danger">
          Deleting it revokes every grant below and can't be undone — hosts that trust it keep the public key until you
          remove it there.
        </p>
      )}

      <div className="mt-2 space-y-1 border-t border-line-soft pt-2">
        <p className="text-2xs font-medium uppercase tracking-wide text-faint">Access</p>
        {grants.length === 0 && pluginGrants.length === 0 && (
          <p className="text-xs text-faint">No project, chat or plugin can use this key yet.</p>
        )}
        {[...projectGrants, ...chatGrants].map((g) => (
          <div key={g.id} className="flex items-center gap-2 text-xs">
            <Chip tone={g.scope === "project" ? "accent" : "muted"}>{g.scope}</Chip>
            <span className="min-w-0 flex-1 truncate text-secondary" title={g.reason}>
              {g.scope === "project"
                ? projectName(g.projectId)
                : `${chatTitles[g.chatId ?? ""] ?? "Chat on another instance"} · ${projectName(g.projectId)}`}
              {g.scope === "project" && <span className="text-faint"> · chats and sub-apps</span>}
              <span className="text-faint"> · {g.via === "approval" ? "approved" : "added"} {relTime(g.grantedAt)}</span>
            </span>
            {canManage && (
              <Button size="sm" onClick={() => void run(() => api.sshKeys.revoke(g.id))}>
                Revoke
              </Button>
            )}
          </div>
        ))}
        {pluginGrants.map((g) => {
          const p = pluginOf(g.pluginId);
          // Said plainly: a grant that serves nothing right now must not read as live.
          const state = !p
            ? " · not installed on this instance"
            : !p.canUse
              ? " · no longer declares ssh — unused"
              : !p.active
                ? " · not running"
                : "";
          return (
            <div key={g.id} className="flex items-center gap-2 text-xs">
              <Chip tone="muted">plugin</Chip>
              <span className="min-w-0 flex-1 truncate text-secondary">
                {p?.name ?? g.pluginId}
                <span className="text-faint">
                  {state} · added {relTime(g.grantedAt)}
                </span>
              </span>
              {canManage && (
                <Button size="sm" onClick={() => void run(() => api.sshKeys.revoke(g.id))}>
                  Revoke
                </Button>
              )}
            </div>
          );
        })}
        {canManage && pickOptions.length > 1 && (
          <div className={cn("flex items-center gap-2 pt-1")}>
            <Select options={pickOptions} value={pick} onChange={setPick} width={240} />
            <Button disabled={!pick} onClick={() => void run(() => grant(pick)).then(() => setPick(""))}>
              Grant
            </Button>
          </div>
        )}
        <InlineError message={error} />
      </div>
    </div>
  );
}
