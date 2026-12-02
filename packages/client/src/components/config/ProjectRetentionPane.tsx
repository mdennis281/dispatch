/**
 * Project settings → Retention: this repo's `retention:` block.
 *
 * The three numbers a manifest may override (see `ProjectRetentionSchema` for
 * why the deletion windows are not among them): how many chats load, and this
 * project's share of each browser's artifact cache and preload budget.
 *
 * CONTROLLED, like AgentContextPane: it renders the page's store-held draft and
 * the page's one Save writes it, so leaving the page keeps the edits and the
 * rail carries the unsaved dot. `value` is the draft or else what is on disk,
 * and every edit spreads it, because the save is a whole-block replace and a
 * draft that started empty would drop every override it did not render.
 *
 * Every field is a `LayeredField`: the box shows what this project gets, the
 * line under it whether that is its own pin or the app's value.
 */
import {
  ARTIFACT_CACHE_MB_CEILING,
  ARTIFACT_PRELOAD_MB_CEILING,
  MAX_CHATS_PER_PROJECT_CEILING,
  resolveRetention,
  type Layered,
  type ProjectRetention,
} from "@dispatch/shared";
import { useSettings } from "../../stores/settings.js";
import { LayeredField } from "./LayeredField.js";
import { LayeredNumberInput } from "./LayeredNumberInput.js";

/** Whether a draft breaks a ceiling. The page's Save refuses one that does. */
export function retentionInvalid(draft: ProjectRetention | null): boolean {
  const over = (v: number | undefined, max: number) => v != null && v > max;
  return (
    over(draft?.maxChatsPerProject, MAX_CHATS_PER_PROJECT_CEILING) ||
    over(draft?.artifactCacheMb, ARTIFACT_CACHE_MB_CEILING) ||
    over(draft?.artifactPreloadMb, ARTIFACT_PRELOAD_MB_CEILING)
  );
}

export function ProjectRetentionPane({
  hasConfigDir,
  value,
  onChange,
  disabled,
}: {
  hasConfigDir: boolean;
  /** The draft if there is one, else the `retention:` block in `project.yaml`. */
  value: ProjectRetention | null;
  onChange: (next: ProjectRetention) => void;
  disabled?: boolean;
}) {
  const appLayer = useSettings((s) => s.app.retention);
  const block = value ?? {};
  // What each reset leads to: the app's value, or the shipped one under it.
  const app = resolveRetention(appLayer);
  const set = (p: Partial<ProjectRetention>) => onChange({ ...block, ...p });
  const off = disabled || !hasConfigDir;

  const appCache = app.artifactCacheMb.effective;
  const cacheAboveApp = block.artifactCacheMb != null && appCache > 0 && block.artifactCacheMb > appCache;

  const row = (
    label: string,
    description: string,
    pin: number | undefined,
    beneath: Layered<number>,
    /** How a value reads — `0` means something different on each field. */
    show: (n: number) => string,
    onSet: (n: number | undefined) => void,
  ) => (
    <LayeredField
      label={label}
      description={description}
      pinned={pin !== undefined}
      source={pin !== undefined ? "project" : beneath.source}
      inheritedLabel={show(beneath.effective)}
      inheritedSource={beneath.source}
      onReset={() => onSet(undefined)}
      disabled={off}
    >
      <LayeredNumberInput
        pin={pin}
        inherited={beneath.effective}
        onChange={onSet}
        ariaLabel={label}
        disabled={off}
      />
    </LayeredField>
  );

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-base font-semibold text-primary">Retention</h3>
        <p className="mt-1 text-xs leading-snug text-faint">
          How much of this repo loads, and how much of each browser&apos;s artifact cache it may
          take. Each one inherits your app settings until this project pins it. Nothing here deletes
          anything on the server — how long chats and artifacts are KEPT is a machine-wide setting.
        </p>
      </div>

      {!hasConfigDir && (
        <p className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs leading-snug text-secondary">
          This project has no config dir, so these overrides have nowhere to be written. Create one
          and they&apos;ll land in its <code className="cm-mono !text-2xs">project.yaml</code>.
        </p>
      )}

      <div className="space-y-3">
        {row(
          "Chats loaded",
          "The newest chats by last activity; 0 loads them all. The rest stay on disk and load when you ask.",
          block.maxChatsPerProject,
          app.maxChatsPerProject,
          (n) => (n ? String(n) : "all"),
          (maxChatsPerProject) => set({ maxChatsPerProject }),
        )}
        {row(
          "Cache share, MB",
          "This project's share of each browser's artifact cache; 0 keeps nothing.",
          block.artifactCacheMb,
          app.artifactCacheMb,
          (n) => (n ? `${n} MB` : "off"),
          (artifactCacheMb) => set({ artifactCacheMb }),
        )}
        {row(
          "Preload files up to, MB",
          "The largest artifact asset bundle fetched ahead of time; 0 preloads the page content only.",
          block.artifactPreloadMb,
          app.artifactPreloadMb,
          (n) => (n ? `${n} MB` : "content only"),
          (artifactPreloadMb) => set({ artifactPreloadMb }),
        )}
      </div>

      {retentionInvalid(block) && (
        <p className="text-xs text-danger">
          Limits: {MAX_CHATS_PER_PROJECT_CEILING.toLocaleString()} chats,{" "}
          {ARTIFACT_CACHE_MB_CEILING.toLocaleString()} MB cache, {ARTIFACT_PRELOAD_MB_CEILING} MB
          preload.
        </p>
      )}
      {cacheAboveApp && (
        <p className="text-xs text-warn">
          Above the app&apos;s {appCache} MB total — the total still applies, so this project can
          never hold more than that.
        </p>
      )}
      <p className="text-xs leading-relaxed text-muted">
        A share can only narrow what this project keeps in each browser: the app&apos;s total is
        always enforced too. Useful for a repo whose agents ship large builds you don&apos;t want
        filling a phone. See what each browser holds under Settings → Browser storage.
      </p>
    </div>
  );
}
