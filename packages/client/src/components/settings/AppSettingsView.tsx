/**
 * AppSettingsView — app-wide preferences, one section at a time.
 *
 * This was a 480px modal with a single scrolling column, and it had grown to
 * cover theme, authentication, model defaults, transcript filtering, token
 * limits, notification webhooks, the update channel and a button that stops the
 * server. Nothing connected any two of those except their scroll positions, and
 * the only way to reach the last one was to scroll past all the others.
 *
 * Now it's a page with a rail (see SettingsShell for the responsive behaviour)
 * and a registry (see appSections). Loading, the draft and the single Save stay
 * exactly where they were — only the layout changed. The draft itself lives in
 * a store rather than in this component, because a page can be navigated away
 * from at any moment and half-typed settings should not be the price (see
 * stores/settingsDraft).
 *
 * Only the settings the server actually stores are exposed (see
 * AppSettingsSchema); saving merges + revalidates server-side.
 */
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import type { HarnessKind, ModelOption } from "@dispatch/shared";
import { InlineError } from "../sidebar/Modal.js";
import { Spinner } from "../ui/Spinner.js";
import {
  api,
  type AppSettings,
  type AppSettingsDefaults,
  type HarnessInfo,
} from "../../lib/api.js";
import { useNotices } from "../../stores/notices.js";
import { useSettings } from "../../stores/settings.js";
import { useView, type AppSettingsSection } from "../../stores/view.js";
import {
  useAppSettingsDraft,
  appSettingsDirty,
  dirtyAppSections,
} from "../../stores/settingsDraft.js";
import { SettingsShell } from "./SettingsShell.js";
import { normalizeAppSettings as normalize } from "./normalizeAppSettings.js";
import { settingsSaveBar } from "./saveBar.js";
import { APP_SECTIONS, APP_SECTION_BY_ID, pluginSectionDef, useAppSections } from "./appSections.js";
import { useSlots } from "../../plugins/slots.js";
import { PluginSlot } from "../../plugins/PluginSlot.js";
import { AppearanceSection } from "./sections/AppearanceSection.js";
import { KeybindsSection } from "./sections/KeybindsSection.js";
import { AccountsSection } from "./sections/AccountsSection.js";
import { ChatSection } from "./sections/ChatSection.js";
import { ReviewSection } from "./sections/ReviewSection.js";
import { ContextSection, normalizeContextLimits } from "./sections/ContextSection.js";
import { AgentContextSection } from "./sections/AgentContextSection.js";
import { RetentionSection } from "./sections/RetentionSection.js";
import { BrowserStorageSection } from "./sections/BrowserStorageSection.js";
import { enforceArtifactCacheLimits } from "../../lib/artifactCache.js";
import { PermissionsSection } from "./sections/PermissionsSection.js";
import { NotificationsSection } from "./sections/NotificationsSection.js";
import { IntegrationsSection } from "./sections/IntegrationsSection.js";
import { SshKeysSection } from "./sections/SshKeysSection.js";
import { PluginsSection } from "./sections/PluginsSection.js";
import { GlobalAuthoredSection } from "./sections/GlobalAuthoredSection.js";
import { AuthSettings } from "../auth/AuthSettings.js";
import { UpdateBanner } from "../update/UpdateBanner.js";
import { StopDispatch } from "./StopDispatch.js";
import { RestartDispatch } from "./RestartDispatch.js";
import { ReadOnlyFieldset } from "../ui/ReadOnly.js";
import { useReadOnly } from "../../stores/auth.js";

/** Sections a viewer can still change — see the comment where it is used. */
const VIEWER_EDITABLE_SECTIONS: ReadonlySet<AppSettingsSection> = new Set<AppSettingsSection>(["auth", "appearance", "keybinds", "storage"]);

export function AppSettingsView() {
  const section = useView((s) => s.appSection);
  const setSection = useView((s) => s.setAppSection);
  const pushToast = useNotices((s) => s.push);

  const saved = useAppSettingsDraft((s) => s.saved);
  const draft = useAppSettingsDraft((s) => s.draft);
  const patch = useAppSettingsDraft((s) => s.patch);
  const dirty = useAppSettingsDraft(appSettingsDirty);
  // Derived here rather than through a selector: `dirtyAppSections` builds a new
  // Set each call, and a selector that never returns a referentially-equal value
  // re-renders on every unrelated store write (and trips React's
  // "getSnapshot should be cached" guard).
  const dirtySections = useMemo(() => dirtyAppSections({ saved, draft }), [saved, draft]);

  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [harnesses, setHarnesses] = useState<HarnessInfo[]>([]);
  const [serverDefaults, setServerDefaults] = useState<AppSettingsDefaults | null>(null);
  const [catalogs, setCatalogs] = useState<Partial<Record<HarnessKind, ModelOption[]>>>({});

  // Load once. A draft already in the store means unsaved edits from an earlier
  // visit, and refetching would silently throw them away — the exact failure
  // hoisting the draft out of this component existed to prevent.
  const hasDraft = draft !== null;
  useEffect(() => {
    if (hasDraft) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    api.settings
      .get()
      .then((s) => {
        if (cancelled) return;
        const next = normalize(s);
        useAppSettingsDraft.getState().hydrate(next);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [hasDraft]);

  // Catalogs are cheap and can change under us (a provider installed since the
  // last visit), so unlike the draft they refresh on every mount. The server's
  // own defaults ride along for the same reason — an env var moves when the
  // server restarts, and a field that names a stale one is worse than a blank.
  // Here rather than in the draft effect above, which is SKIPPED when a draft
  // already exists: unsaved edits must not cost the fields their placeholders.
  useEffect(() => {
    void api.settings.defaults().then(setServerDefaults).catch(() => setServerDefaults(null));
    void api.harnesses
      .list()
      .then((h) => {
        setHarnesses(h);
        for (const { kind } of h) {
          void api.models
            .list(kind)
            .then((models) => setCatalogs((current) => ({ ...current, [kind]: models })))
            .catch(() => {});
        }
      })
      .catch(() => setHarnesses([]));
  }, []);

  const discard = useCallback(() => {
    useAppSettingsDraft.getState().discard();
  }, []);

  const save = useCallback(async () => {
    if (busy || !draft) return;
    setBusy(true);
    setError(null);
    const body: AppSettings = {
      ...draft,
      defaultModeId: draft.defaultModeId || undefined,
      globalChatModeId: draft.globalChatModeId || undefined,
      // `|| undefined` so a typed-then-deleted box (and a literal 0, which the
      // server rejects as not-positive) clears back to the default rather than
      // failing the save.
      maxActiveSessions: draft.maxActiveSessions || undefined,
      // `?? undefined`, not `|| undefined`: 0 is MEANINGFUL here (never retire),
      // and `||` would silently turn it back into "use the default".
      idleSessionMinutes: draft.idleSessionMinutes ?? undefined,
      webhook: { ...draft.webhook, url: draft.webhook?.url?.trim() || undefined },
      autoCompact: {
        ...draft.autoCompact,
        window: draft.autoCompact?.window || undefined,
        // An empty box is "no standing focus", not an empty string the broker
        // would dutifully send as `/compact `.
        instructions: draft.autoCompact?.instructions?.trim() || undefined,
      },
      harness: {
        ...draft.harness,
        defaultHarness: draft.harness?.defaultHarness || undefined,
        defaults: draft.harness?.defaults ?? {},
        contextLimits: normalizeContextLimits(draft.harness?.contextLimits ?? {}),
      },
    };
    try {
      const result = await api.settings.update(body);
      const next = normalize(result);
      useAppSettingsDraft.getState().commit(next);
      // Push into the live store too: transcripts read this on every render and
      // would otherwise keep the boot-time value until a reload.
      useSettings.getState().apply(result);
      // A lowered cache budget must take effect now, not at the next write —
      // the Browser storage page re-measures off this same settings change and
      // would otherwise show a cache still over the limit it just saved.
      void enforceArtifactCacheLimits();
      pushToast({ level: "info", text: "Settings saved" });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [busy, draft, pushToast]);

  const sections = useAppSections();
  // A viewer may browse every section but save none of them — the server
  // refuses `PUT /api/settings` and every other write here (viewer-policy.ts).
  // Except the ones that are theirs: their own sign-in (password, 2FA,
  // passkeys, sessions — the server's self-service allowlist) and the ones
  // that live in this browser (theme, shortcuts, local storage). With no save
  // bar for a viewer, nothing they touch there can reach the server.
  const readOnly = useReadOnly();
  const Locked = readOnly && !VIEWER_EDITABLE_SECTIONS.has(section) ? ReadOnlyFieldset : Fragment;
  // A plugin's section (host.slots.settingsSection), when the selected id is
  // one. Rendered by the plugin; the heading and blurb are the host's.
  const pluginSection = useSlots((s) => s.settingsSections).find((e) => e.key === section);
  const def =
    APP_SECTION_BY_ID.get(section) ?? (pluginSection ? pluginSectionDef(pluginSection) : APP_SECTIONS[0]!);
  const Icon = def.icon;
  const paneProps = draft ? { draft, patch, harnesses, catalogs, serverDefaults } : null;

  return (
    <SettingsShell<AppSettingsSection>
      icon={<SlidersHorizontal />}
      title="Settings"
      subtitle="App-wide preferences, persisted server-side"
      sections={sections.map((s) => ({
        id: s.id,
        icon: s.icon,
        label: s.label,
        blurb: s.blurb,
        keywords: s.keywords,
        // Per section, so the dot points at what you actually edited. Auth,
        // accounts, plugins, updates and system never appear here — they save
        // through their own endpoints and have nothing in the draft.
        dirty: dirtySections.has(s.id),
      }))}
      active={section}
      onSelect={setSection}
      footer={readOnly ? undefined : settingsSaveBar({
        error,
        dirty,
        busy: busy,
        onDiscard: discard,
        onSave: () => void save(),
      })}
    >
      <div className="space-y-3">
        <div>
          <div className="flex items-center gap-2 [&_svg]:size-4">
            <Icon className="shrink-0 text-accent" />
            <h3 className="text-base font-semibold text-primary">{def.label}</h3>
          </div>
          {def.explainer && (
            <p className="mt-1.5 text-xs leading-relaxed text-muted">{def.explainer}</p>
          )}
        </div>

        <Locked key={section}>
        {loading && !draft ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted">
            <Spinner size={14} /> Loading settings…
          </div>
        ) : pluginSection ? (
          <PluginSlot
            pluginId={pluginSection.pluginId}
            slot={`settingsSection ${pluginSection.def.id}`}
            render={pluginSection.def.render}
            args={[]}
          />
        ) : section === "auth" ? (
          <AuthSettings />
        ) : section === "integrations" ? (
          <IntegrationsSection />
        ) : section === "ssh-keys" ? (
          <SshKeysSection />
        ) : section === "updates" ? (
          <UpdateBanner />
        ) : section === "system" ? (
          <div className="flex flex-col gap-4">
            <RestartDispatch />
            <StopDispatch />
          </div>
        ) : section === "accounts" ? (
          <AccountsSection />
        ) : section === "permissions" ? (
          <PermissionsSection />
        ) : section === "authored" ? (
          <GlobalAuthoredSection />
        ) : section === "plugins" ? (
          <PluginsSection />
        ) : section === "keybinds" ? (
          // Ahead of the gate for the same reason as storage: it lives in this
          // browser, so a server that can't load settings mustn't cost it.
          <KeybindsSection />
        ) : section === "storage" ? (
          // Ahead of the `!paneProps` gate: the survey is of THIS device and
          // needs nothing from the server, so a settings load failure costs
          // only the two limit fields, not the page.
          <BrowserStorageSection pane={paneProps} />
        ) : !paneProps ? (
          <InlineError message={error ?? "Settings could not be loaded."} />
        ) : section === "appearance" ? (
          <AppearanceSection {...paneProps} />
        ) : section === "chat" ? (
          <ChatSection {...paneProps} />
        ) : section === "review" ? (
          <ReviewSection {...paneProps} />
        ) : section === "context" ? (
          <ContextSection {...paneProps} />
        ) : section === "agent-context" ? (
          <AgentContextSection {...paneProps} />
        ) : section === "retention" ? (
          <RetentionSection {...paneProps} />
        ) : (
          <NotificationsSection {...paneProps} />
        )}
        </Locked>
      </div>
    </SettingsShell>
  );
}
