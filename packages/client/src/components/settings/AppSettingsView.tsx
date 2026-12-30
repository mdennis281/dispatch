/**
 * AppSettingsView — app-wide preferences, one section at a time.
 *
 * This was a 480px modal with a single scrolling column, and it had grown to
 * cover theme, authentication, model defaults, transcript filtering, token
 * limits, notification webhooks, the update channel and a button that stops the
 * server. Nothing connected any two of those except their scroll positions, and
 * the only way to reach the last one was to scroll past all the others.
 *
 * Now it's a page with a rail (see SettingsShell for the responsive behaviour),
 * a section registry (appSections) and a SETTING registry (definitions/): every
 * control on the page is a typed setting (schema/types), rendered by one row
 * component, so the search can match a single setting and show it — live —
 * beside the matches from every other section. The draft itself lives in
 * a store rather than in this component, because a page can be navigated away
 * from at any moment and half-typed settings should not be the price (see
 * stores/settingsDraft).
 *
 * It takes the whole window, with no sidebar (lib/fullWindow). Beside one
 * project's chats it read as that project's settings.
 *
 * Only the settings the server actually stores are exposed (see
 * AppSettingsSchema); saving merges + revalidates server-side.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import type { HarnessKind, ModelOption } from "@dispatch/shared";
import { InlineError } from "../sidebar/Modal.js";
import { ReadOnlyHint } from "../ui/ReadOnly.js";
import {
  api,
  type AppSettings,
  type AppSettingsDefaults,
  type HarnessInfo,
} from "../../lib/api.js";
import { enforceArtifactCacheLimits } from "../../lib/artifactCache.js";
import { useLeaveOnEscape } from "../../lib/leaveOnEscape.js";
import { useNotices } from "../../stores/notices.js";
import { usePermissions } from "../../stores/permissions.js";
import { useLogFocus } from "../../stores/logFocus.js";
import { useSettings } from "../../stores/settings.js";
import { leaveAppSettings, useView, type AppSettingsSection } from "../../stores/view.js";
import {
  useAppSettingsDraft,
  appSettingsDirty,
  dirtyAppSections,
} from "../../stores/settingsDraft.js";
import { useReadOnly } from "../../stores/auth.js";
import { SettingsShell, type ShellSearch } from "./SettingsShell.js";
import { normalizeAppSettings as normalize } from "./normalizeAppSettings.js";
import { settingsSaveBar } from "./saveBar.js";
import { APP_SECTIONS, useAppSections } from "./appSections.js";
import { useSettingsRegistry } from "./definitions/index.js";
import { normalizeContextLimits } from "./definitions/sessions.js";
import { SettingsDataProvider, useSettingsEnv, type SettingsData } from "./schema/context.js";
import { SettingGroups, visibleGroups } from "./schema/SettingGroups.js";
import { SearchResults } from "./schema/SearchResults.js";
import { settingAnchor, viewerEditable } from "./schema/SettingRow.js";
import { searchSettings } from "./schema/search.js";
import type { SettingDef } from "./schema/types.js";

export function AppSettingsView() {
  const section = useView((s) => s.appSection);
  const setSection = useView((s) => s.setAppSection);
  const pushToast = useNotices((s) => s.push);

  const saved = useAppSettingsDraft((s) => s.saved);
  const draft = useAppSettingsDraft((s) => s.draft);
  const dirty = useAppSettingsDraft(appSettingsDirty);
  // Derived here rather than through a selector: `dirtyAppSections` builds a new
  // Set each call, and a selector that never returns a referentially-equal value
  // re-renders on every unrelated store write (and trips React's
  // "getSnapshot should be cached" guard).
  const dirtySections = useMemo(() => dirtyAppSections({ saved, draft }), [saved, draft]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [harnesses, setHarnesses] = useState<HarnessInfo[]>([]);
  const [harnessesLoaded, setHarnessesLoaded] = useState(false);
  const [serverDefaults, setServerDefaults] = useState<AppSettingsDefaults | null>(null);
  const [catalogs, setCatalogs] = useState<Partial<Record<HarnessKind, ModelOption[]>>>({});

  // Load once. A draft already in the store means unsaved edits from an earlier
  // visit, and refetching would silently throw them away — the exact failure
  // hoisting the draft out of this component existed to prevent.
  const hasDraft = draft !== null;
  useEffect(() => {
    if (hasDraft) return;
    let cancelled = false;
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
        setHarnessesLoaded(true);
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

  const data = useMemo<SettingsData>(
    () => ({ harnesses, catalogs, serverDefaults, harnessesLoaded }),
    [harnesses, catalogs, serverDefaults, harnessesLoaded],
  );

  return (
    <SettingsDataProvider value={data}>
      <SettingsPage
        section={section}
        setSection={setSection}
        dirtySections={dirtySections}
        footer={settingsSaveBar({ error, dirty, busy, onDiscard: discard, onSave: () => void save() })}
        loadError={draft ? null : error}
      />
    </SettingsDataProvider>
  );
}

/**
 * The page under the data provider — split out because the registry's
 * visibility predicates read `useSettingsEnv`, which reads that provider.
 */
function SettingsPage({
  section,
  setSection,
  dirtySections,
  footer,
  loadError,
}: {
  section: AppSettingsSection;
  setSection: (s: AppSettingsSection) => void;
  dirtySections: Set<string>;
  footer: ReturnType<typeof settingsSaveBar>;
  loadError: string | null;
}) {
  useLeaveOnEscape(leaveAppSettings);
  const detail = useView((s) => s.settingsDetail);
  const setDetail = useView((s) => s.setSettingsDetail);
  const drill = useMemo(() => ({ detail, setDetail }), [detail, setDetail]);
  const sections = useAppSections();
  const registry = useSettingsRegistry();
  const env = useSettingsEnv();
  // A viewer may browse every section but save none of them — the server
  // refuses `PUT /api/settings` and every other write here (viewer-policy.ts).
  // Except the settings that are theirs (see `viewerEditable`); with no save
  // bar for a viewer, nothing they touch there can reach the server.
  const readOnly = useReadOnly();

  // Visibility is resolved ONCE, here, for both the page and the search — so a
  // section is never listed as a hit only to render nothing under its heading.
  const visible = useMemo(
    () =>
      new Map(
        sections.map((s) => [s.id, visibleGroups(registry.get(s.id)?.groups ?? [], env)] as const),
      ),
    [sections, registry, env],
  );

  // The setting a search hit was opened on: scrolled to and flashed once the
  // section it lives in has rendered.
  const [focus, setFocus] = useState<string | null>(null);
  useEffect(() => {
    if (!focus) return;
    const raf = requestAnimationFrame(() => {
      const el = document.getElementById(settingAnchor(focus));
      if (el) {
        el.scrollIntoView({ block: "center", behavior: "smooth" });
        el.classList.remove("cm-setting-flash");
        void el.offsetWidth; // restart the animation if it's the same row twice
        el.classList.add("cm-setting-flash");
      }
      setFocus(null);
    });
    return () => cancelAnimationFrame(raf);
  }, [focus, section]);

  const select = useCallback(
    (id: AppSettingsSection, settingId?: string) => {
      setSection(id);
      setFocus(settingId ?? null);
    },
    [setSection],
  );

  const sectionById = useMemo(() => new Map(sections.map((s) => [s.id, s])), [sections]);
  const search = useMemo<ShellSearch<AppSettingsSection>>(() => {
    const searchable = sections.map((s) => ({ id: s.id, label: s.label, groups: visible.get(s.id) ?? [] }));
    const run = (q: string) => searchSettings<AppSettingsSection, SettingDef>(searchable, q);
    return {
      hits: (q) => run(q).map((h) => ({ id: h.id, count: h.count, first: h.first.id })),
      render: (q, open) => (
        <SearchResults query={q} hits={run(q)} sectionOf={(id) => sectionById.get(id)} open={open} />
      ),
    };
  }, [sections, visible, sectionById]);

  // An error toast opening its line in the log (stores/logFocus.ts), or a
  // permission card opening its answer (stores/permissions.ts).
  const toLog = useLogFocus((s) => s.reqId !== null) && section === "logs";
  const toPermissions = usePermissions((s) => s.focus !== null) && section === "permissions";
  const landing = toLog || toPermissions;
  const def = sectionById.get(section) ?? APP_SECTIONS[0]!;
  const groups = visible.get(def.id) ?? [];
  const locked = readOnly && groups.some((g) => g.settings.some((s) => !viewerEditable(s)));
  const Icon = def.icon;

  return (
    <SettingsShell<AppSettingsSection>
      icon={<SlidersHorizontal />}
      title="Dispatch settings"
      subtitle="For all of Dispatch, in every project"
      searchLabel="Search settings"
      leave={leaveAppSettings}
      drill={drill}
      sections={sections.map((s) => ({
        id: s.id,
        icon: s.icon,
        label: s.label,
        blurb: s.blurb,
        keywords: s.keywords,
        // Per section, so the dot points at what you actually edited. Sections
        // that save through their own endpoints have nothing in the draft.
        dirty: dirtySections.has(s.id),
      }))}
      active={section}
      onSelect={select}
      search={search}
      landing={landing}
      footer={readOnly ? undefined : footer}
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
        {/* A load failure costs only the settings that live in the draft — they
            say "Loading…" in place of a control — not the page: what lives in
            this browser and what saves through its own endpoint still works. */}
        <InlineError message={loadError} />
        {locked && <ReadOnlyHint className="rounded-md border border-line-soft bg-inset px-3 py-2" />}
        <SettingGroups key={def.id} groups={groups} />
      </div>
    </SettingsShell>
  );
}
