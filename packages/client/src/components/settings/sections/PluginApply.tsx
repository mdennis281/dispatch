/** An update that is installed while the old version runs: what Apply now would do to the chats that use the plugin, and doing it. */
import { useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { pluginIdle, type PluginChatUse, type PluginInfo, type PluginUsage } from "@dispatch/shared";
import { InlineError, Modal } from "../../sidebar/Modal.js";
import { Button } from "../../ui/Button.js";
import { api } from "../../../lib/api.js";
import { useNotices } from "../../../stores/notices.js";
import { applied, chatCount } from "./pluginStatus.js";

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function PluginUpdateReady({
  plugin,
  canManage,
  onApplied,
}: {
  plugin: PluginInfo;
  canManage: boolean;
  onApplied: (row: PluginInfo) => void;
}) {
  const pushToast = useNotices((s) => s.push);
  const [usage, setUsage] = useState<PluginUsage | null>(null);
  const [busy, setBusy] = useState<"looking" | "applying" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ready = plugin.updateReady;

  const apply = async (using: PluginUsage) => {
    setBusy("applying");
    setError(null);
    try {
      const result = await api.plugins.apply(plugin.id);
      setUsage(null);
      pushToast(applied(result, using));
      onApplied(result.plugin);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };

  const look = async () => {
    setBusy("looking");
    setError(null);
    try {
      const now = await api.plugins.usage(plugin.id);
      // Nobody is in the way, so there is nothing to ask.
      if (pluginIdle(now)) await apply(now);
      else setUsage(now);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };

  if (!ready) {
    return plugin.updateError ? (
      <InlineError message={`The update did not start: ${plugin.updateError}${plugin.status === "active" ? `. ${plugin.version ? `v${plugin.version}` : "The version before it"} is running again.` : ""}`} />
    ) : null;
  }
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-accent/30 bg-accent-ghost px-2.5 py-2" data-testid={`plugin-update-ready-${plugin.id}`}>
        <p className="min-w-0 flex-1 text-xs leading-relaxed text-secondary">
          <span className="font-medium text-primary">{ready.version && ready.version !== plugin.version ? `v${ready.version}` : "A new version"} is installed.</span>{" "}
          {plugin.version ? `v${plugin.version}` : "The old one"} keeps running until you apply it
          {plugin.autoUpdate === "auto" ? ", or until nothing is using the plugin" : ""}.
        </p>
        {canManage && (
          <Button size="sm" variant="primary" leftIcon={<RefreshCw />} disabled={!!busy} onClick={() => void look()}>
            {busy === "applying" ? "Applying…" : "Apply now"}
          </Button>
        )}
      </div>
      {!usage && <InlineError message={error} />}
      {usage && (
        <ApplyDialog plugin={plugin} usage={usage} busy={busy === "applying"} error={error} onClose={() => setUsage(null)} onApply={() => void apply(usage)} />
      )}
    </>
  );
}

function ApplyDialog({ plugin, usage, busy, error, onClose, onApply }: {
  plugin: PluginInfo;
  usage: PluginUsage;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onApply: () => void;
}) {
  const working = usage.chats.filter((c) => c.working);
  const losing = usage.chats.filter((c) => c.loses.length);
  const resting = usage.chats.length - working.length;
  const close = () => {
    if (!busy) onClose();
  };
  return (
    <Modal
      open
      onClose={close}
      width={460}
      icon={<RefreshCw />}
      title={`Update ${plugin.name}`}
      description={plugin.updateReady?.version && plugin.version ? `v${plugin.version} → v${plugin.updateReady.version}` : plugin.id}
      footer={
        <>
          {error && (
            <div className="mr-auto min-w-0 flex-1">
              <InlineError message={error} />
            </div>
          )}
          <Button variant="ghost" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={onApply} disabled={busy}>
            {busy ? "Applying…" : working.length ? `Halt ${chatCount(working.length)} and update` : "Update"}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm" data-testid="plugin-apply-usage">
        {working.length > 0 && (
          <Part title="Halted for the update, then continued">
            {working.map((c) => <ChatLine key={c.id} chat={c} />)}
          </Part>
        )}
        {(losing.length > 0 || usage.other.length > 0) && (
          <Part title="Ended, and not started again">
            {losing.map((c) => <ChatLine key={c.id} chat={c} detail={c.loses.join(", ")} />)}
            {usage.other.map((what) => <li key={what}>{what}</li>)}
          </Part>
        )}
        {usage.restarts.length > 0 && (
          <Part title="Restarted with it">
            {usage.restarts.map((name) => <li key={name}>{name}</li>)}
          </Part>
        )}
        {usage.silent.length > 0 && (
          <p className="text-xs leading-relaxed text-warn">
            {usage.silent.join(", ")} {usage.silent.length === 1 ? "does" : "do"} not report background work, so anything{" "}
            {usage.silent.length === 1 ? "it is" : "they are"} doing by {usage.silent.length === 1 ? "itself" : "themselves"} is cut short.
          </p>
        )}
        {resting > 0 && (
          <p className="text-xs text-muted">
            {chatCount(resting)} {working.length ? "more " : ""}{resting === 1 ? "uses" : "use"} it and {resting === 1 ? "is" : "are"} not working right now.
          </p>
        )}
        <p className="text-xs text-muted">If the new version does not start, the old one is put back.</p>
      </div>
    </Modal>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <p className="mb-1 text-xs font-medium text-secondary">{title}</p>
      <ul className="list-disc space-y-0.5 pl-4 text-xs">{children}</ul>
    </div>
  );
}

function ChatLine({ chat, detail }: { chat: PluginChatUse; detail?: string }) {
  return (
    <li>
      <span className="text-primary">{chat.title}</span>
      {detail && <span className="text-muted">: {detail}</span>}
    </li>
  );
}
