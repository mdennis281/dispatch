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
  type ProjectRetention,
} from "@dispatch/shared";
import { useSettings } from "../../stores/settings.js";
import { LayeredNumberField } from "./LayeredNumberInput.js";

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


  return (
    <div className="space-y-4">
      {!hasConfigDir && (
        <p className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs leading-snug text-secondary">
          This project has no config dir, so these overrides have nowhere to be written. Create one
          and they&apos;ll land in its <code className="cm-mono !text-2xs">project.yaml</code>.
        </p>
      )}

      <div className="space-y-3">
        <LayeredNumberField
          label="Chats loaded"
          description="The newest chats by last activity; 0 loads them all. The rest stay on disk and load when you ask."
          pin={block.maxChatsPerProject}
          beneath={app.maxChatsPerProject}
          show={(n) => (n ? String(n) : "all")}
          onSet={(maxChatsPerProject) => set({ maxChatsPerProject })}
          disabled={off}
        />
        <LayeredNumberField
          label="Cache share, MB"
          description="This project's share of each browser's artifact cache; 0 keeps nothing."
          pin={block.artifactCacheMb}
          beneath={app.artifactCacheMb}
          show={(n) => (n ? `${n} MB` : "off")}
          onSet={(artifactCacheMb) => set({ artifactCacheMb })}
          disabled={off}
        />
        <LayeredNumberField
          label="Preload files up to, MB"
          description="The largest artifact asset bundle fetched ahead of time; 0 preloads the page content only."
          pin={block.artifactPreloadMb}
          beneath={app.artifactPreloadMb}
          show={(n) => (n ? `${n} MB` : "content only")}
          onSet={(artifactPreloadMb) => set({ artifactPreloadMb })}
          disabled={off}
        />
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
      {/* Useful for a repo whose agents ship large builds you don't want filling a phone. */}
      <p className="text-xs leading-relaxed text-muted">
        A share can only narrow the app&apos;s total. Settings → Browser storage shows what each
        browser holds.
      </p>
    </div>
  );
}
