/**
 * Sessions (section id `context`): how many chats run at once, when idle ones
 * stop, and what happens as their context windows fill.
 */
import { useEffect, useState } from "react";
import {
  COMPACT_FOCUS_MAX,
  DEFAULT_IDLE_SESSION_MINUTES,
  DEFAULT_MAX_ACTIVE_SESSIONS,
  listProviders,
} from "@dispatch/shared";
import { TextInput } from "../../sidebar/Modal.js";
import { api, type AppSettings } from "../../../lib/api.js";
import { positiveTokenLimit } from "../../../lib/harness.js";
import { compactTokens, numberField } from "../../../lib/format.js";
import { useRealProjects } from "../../../stores/projects.js";
import { Switch } from "../../ui/Switch.js";
import { useDraft, useDraftField, useSettingsData } from "../schema/context.js";
import { boolean, custom, group, number, textarea, type SectionSettings } from "../schema/types.js";

const compactionOn = (s: AppSettings) => s.autoCompact?.enabled ?? true;

/** Dims a row while auto-compaction is off — it says what it would do once on. */
function useCompactionOff(): boolean {
  const d = useDraft();
  return !!d && !compactionOn(d.draft);
}

const patchLimits =
  (p: { perChatTokens?: number; overallTokens?: number }) =>
  (l: AppSettings): Partial<AppSettings> => ({
    harness: { ...l.harness, contextLimits: { ...l.harness?.contextLimits, ...p } },
  });

export function sessionsSettings(): SectionSettings {
  return {
    section: "context",
    groups: [
      group("Concurrency", [
        number({
          id: "context.maxActiveSessions",
          label: "Max active chats",
          // A chat holds a slot while generating, running a tool or a shell
          // command, and gives it back while blocked — on CI, a peer chat, a
          // sleep, or on you. Subagents count against their parent. Raising the
          // cap drains the queue at once; lowering it never interrupts a chat.
          description: "Chats that can be working at once. Extras queue.",
          keywords: "concurrency cap limit queue parallel sessions",
          useControl: () => {
            const field = useDraftField(
              (s) => s.maxActiveSessions,
              (maxActiveSessions) => ({ maxActiveSessions }),
            );
            const { serverDefaults } = useSettingsData();
            if (!field) return null;
            // What a blank box actually means on THIS server —
            // `DISPATCH_MAX_ACTIVE_SESSIONS` moves it, so printing the shared
            // constant would misreport the cap on any install that sets it.
            const cap = serverDefaults?.maxActiveSessions ?? DEFAULT_MAX_ACTIVE_SESSIONS;
            return { ...field, placeholder: String(cap), hint: `blank = ${cap}` };
          },
        }),
        // A PR can't land until its review runs, so a busy install shouldn't make
        // it wait. Exempt reviewers still show in the scheduler, marked.
        boolean({
          id: "context.reviewersSkipCap",
          label: "Reviewers skip the cap",
          description: "PR reviewer chats don't count against the cap and never queue.",
          keywords: "review reviewer concurrency exempt queue",
          useControl: () =>
            useDraftField(
              (s) => s.reviewersSkipCap === true,
              (v) => ({ reviewersSkipCap: v || undefined }),
            ),
        }),
        // For projects that put no real load on the machine (chat-only ones, say).
        // They skip the slot cap only: a pause and the token budget below still
        // hold them.
        custom({
          id: "context.uncappedProjects",
          label: "Projects that skip the cap",
          description: "Chats in these projects don't count against the cap and never wait for a slot.",
          keywords: "project bypass queue concurrency exempt skip unlimited",
          Component: UncappedProjects,
        }),
        // An idle chat keeps its runtime and every MCP server under it alive —
        // ~1.3 GB each, and nothing used to take it back. Retiring the tree loses
        // nothing: the next message resumes the session, just a little slower.
        // Background shells are left alone.
        number({
          id: "context.idleSessionMinutes",
          label: "Stop idle runtimes after",
          description: "Frees an idle chat's memory. The chat and its context stay; the next message restarts it.",
          keywords: "idle retire timeout memory runtime minutes",
          useControl: () => {
            const field = useDraftField(
              (s) => s.idleSessionMinutes,
              (idleSessionMinutes) => ({ idleSessionMinutes }),
            );
            const { serverDefaults } = useSettingsData();
            if (!field) return null;
            const idle = serverDefaults?.idleSessionMinutes ?? DEFAULT_IDLE_SESSION_MINUTES;
            return { ...field, placeholder: String(idle), hint: `minutes; blank = ${idle}, 0 = never` };
          },
        }),
      ]),
      group("Compaction", [
        boolean({
          id: "context.autoCompact",
          label: "Auto-compaction",
          description: "Summarize and continue when a chat's context fills, instead of erroring.",
          keywords: "compact compaction summarize context window full",
          useControl: () =>
            useDraftField(compactionOn, (enabled, l) => ({ autoCompact: { ...l.autoCompact, enabled } })),
        }),
        number({
          id: "context.perChatTokens",
          label: "Per-chat limit",
          description: "Compact a chat once it passes this many tokens.",
          keywords: "token limit context window per chat",
          useControl: () => {
            const d = useDraft();
            if (!d) return null;
            return {
              value: d.draft.harness?.contextLimits?.perChatTokens,
              set: (perChatTokens) => d.update(patchLimits({ perChatTokens })),
              placeholder: "e.g. 180000",
              hint: "tokens; blank = model limit",
            };
          },
        }),
        number({
          id: "context.overallTokens",
          label: "Overall limit",
          description: "Tokens across every active chat combined.",
          keywords: "token limit total overall budget",
          useControl: () => {
            const d = useDraft();
            if (!d) return null;
            return {
              value: d.draft.harness?.contextLimits?.overallTokens,
              set: (overallTokens) => d.update(patchLimits({ overallTokens })),
              placeholder: "e.g. 600000",
              hint: "tokens",
            };
          },
        }),
        // This is Claude Code's `autoCompactWindow` — the window SIZE it compacts
        // ~33k short of, 100k–1M — not a reserve. Shown only while the Claude
        // provider is registered (#428): no other runtime reads it. A value
        // already saved is kept either way.
        number({
          id: "context.claudeWindow",
          label: "Claude compaction window",
          description: "The window size Claude Code compacts just short of.",
          keywords: "claude autoCompactWindow compaction window tokens",
          visible: (env) => env.providerRegistered("claude"),
          useControl: () => {
            const field = useDraftField(
              (s) => s.autoCompact?.window,
              (window, l) => ({ autoCompact: { ...l.autoCompact, window } }),
            );
            const off = useCompactionOff();
            if (!field) return null;
            return { ...field, disabled: off, placeholder: "e.g. 400000", hint: "tokens, 100k–1M; blank = from thresholds" };
          },
        }),
        // All the way right stores nothing, so the runtime compacts when the
        // window actually fills. A value here beats the per-chat limit above for
        // that model, on every provider.
        custom({
          id: "context.perModelThreshold",
          label: "Compact threshold by model",
          description: "Compact once a chat on this model passes this many tokens. Far right is the model's maximum.",
          keywords: "per model threshold slider compaction tokens window",
          Component: PerModelThresholds,
          useAnnotations: () => ({ disabled: useCompactionOff() }),
        }),
        // Used by every compaction without a more specific focus — the meter's
        // Compact button, an agent's compact_context, the thresholds above — and
        // handed to Claude Code as its "Compact Instructions". A focus typed on
        // the button or passed by the agent replaces this for that compaction.
        textarea({
          id: "context.compactInstructions",
          label: "What every compaction should keep",
          description: "What the summary must keep. A one-off focus replaces it for that compaction.",
          keywords: "compact instructions focus summary prompt",
          rows: 3,
          maxLength: COMPACT_FOCUS_MAX,
          useControl: () => {
            const field = useDraftField(
              (s) => s.autoCompact?.instructions ?? "",
              (instructions, l) => ({ autoCompact: { ...l.autoCompact, instructions } }),
            );
            if (!field) return null;
            return {
              ...field,
              hint: "optional",
              placeholder:
                "e.g. The task and its acceptance criteria, decisions already made, the PR number and branch, file paths still being edited.",
            };
          },
        }),
      ]),
    ],
  };
}

/** Normalize the limits the same way the old modal's `save()` did — kept beside
 *  the fields that produce them so the two can't drift. */
export function normalizeContextLimits(limits: {
  perChatTokens?: number;
  overallTokens?: number;
}): { perChatTokens?: number; overallTokens?: number } {
  return {
    perChatTokens: positiveTokenLimit(limits.perChatTokens),
    overallTokens: positiveTokenLimit(limits.overallTokens),
  };
}

/* ------------------------------------------------------ per-model sliders */

/**
 * Each provider's per-model windows, as its runtime reports them. Claude's
 * answer is a cold probe of tens of seconds (a `setModel` + `getContextUsage`
 * per model) before the server caches it, so rows render as number boxes until
 * it lands rather than holding the whole pane on a spinner.
 */
function useContextWindows(): Partial<Record<string, Record<string, number>>> {
  const [windows, setWindows] = useState<Partial<Record<string, Record<string, number>>>>({});
  useEffect(() => {
    let live = true;
    for (const { id } of listProviders()) {
      api.models
        .contextWindows(id)
        .then((w) => live && setWindows((prev) => ({ ...prev, [id]: w })))
        .catch(() => {
          /* unknown windows just keep the number box */
        });
    }
    return () => {
      live = false;
    };
  }, []);
  return windows;
}

function PerModelThresholds() {
  const d = useDraft();
  const { catalogs } = useSettingsData();
  const windows = useContextWindows();
  if (!d) return null;
  const perModel = d.draft.autoCompact?.perModel ?? {};
  const patchPerModel = (id: string, tokens: number | undefined) =>
    d.update((l) => {
      // Delete rather than store `undefined`: an absent key is what "compact at
      // this model's max" means on the server, and a `null`-ish value would
      // fail the positive-integer schema on save.
      const next = { ...l.autoCompact?.perModel };
      if (tokens) next[id] = tokens;
      else delete next[id];
      return { autoCompact: { ...l.autoCompact, perModel: next } };
    });
  // Every catalog row except the `default` alias (it resolves to one of the
  // others, and the broker matches on the resolved id), plus any id that only
  // survives in settings — a model the catalog no longer lists would otherwise
  // keep firing with no field left to clear it from.
  const listedIds = new Set(
    Object.values(catalogs)
      .flat()
      .map((m) => m?.value),
  );
  const orphans = Object.keys(perModel).filter((id) => !listedIds.has(id));

  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {listProviders().map(({ id: kind, label }, index) => {
        const rows = [
          ...(catalogs[kind] ?? [])
            .filter((m) => m.value !== "default")
            .map((m) => ({ id: m.value, label: m.label, window: windows[kind]?.[m.value] })),
          // An orphan's provider is unknown, so so is its window — it gets the
          // number box, which is also the only way to clear it.
          ...(index === 0 ? orphans.map((id) => ({ id, label: id, window: undefined })) : []),
        ];
        return (
          <div key={kind} className="rounded-md border border-line bg-inset/40 p-2.5">
            <div className="mb-2 text-xs font-medium text-secondary">{label}</div>
            {rows.length === 0 ? (
              <p className="text-xs text-faint">No models listed yet.</p>
            ) : (
              <div className="space-y-1.5">
                {rows.map((m) =>
                  m.window ? (
                    <ThresholdSlider
                      key={m.id}
                      id={m.id}
                      label={m.label}
                      window={m.window}
                      value={perModel[m.id]}
                      onChange={(v) => patchPerModel(m.id, v)}
                    />
                  ) : (
                    <div key={m.id} className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-xs text-secondary" title={m.id}>
                        {m.label}
                      </span>
                      {/* Fixed slot: the shared input is w-full and would
                          otherwise squeeze the label to nothing. */}
                      <div className="w-[7.5rem] shrink-0">
                        <TextInput
                          mono
                          inputMode="numeric"
                          value={perModel[m.id] != null ? String(perModel[m.id]) : ""}
                          onChange={(e) => patchPerModel(m.id, numberField(e.target.value))}
                          placeholder="max"
                        />
                      </div>
                    </div>
                  ),
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * One model's compact threshold as a slider over its context window. The far
 * right end IS "max" — it stores nothing, which is what lets the runtime compact
 * on its own when the window fills — so there's no separate clear control.
 */
function ThresholdSlider({
  id,
  label,
  window,
  value,
  onChange,
}: {
  id: string;
  label: string;
  window: number;
  value: number | undefined;
  onChange: (tokens: number | undefined) => void;
}) {
  // 1k steps on a 200k window, 5k on 1M: fine enough to land on a round number,
  // coarse enough that a drag doesn't write a save-worthy patch per pixel.
  const step = window >= 500_000 ? 5_000 : 1_000;
  // Below a tenth of the window a chat would compact every few turns and spend
  // more on summaries than on work.
  const min = Math.round(window / 10 / step) * step;
  // A stored value past the window (typed in the old box, or set before the
  // account lost 1M context) pins to the right end but reads true.
  const pos = value == null ? window : Math.min(Math.max(value, min), window);
  const pct = Math.round((pos / window) * 100);
  return (
    <label className="block space-y-1" title={id}>
      <span className="flex items-baseline justify-between gap-2 text-xs">
        <span className="min-w-0 truncate text-secondary">{label}</span>
        <span className="cm-mono shrink-0 text-2xs text-faint">
          {value == null ? (
            `max · ${compactTokens(window)}`
          ) : (
            <>
              <span className="text-secondary">{compactTokens(value)}</span> · {pct}%
            </>
          )}
        </span>
      </span>
      <input
        type="range"
        min={min}
        max={window}
        step={step}
        value={pos}
        aria-label={`${label} compact threshold`}
        onChange={(e) => {
          const n = Number(e.target.value);
          onChange(n >= window ? undefined : n);
        }}
        className="h-1 w-full accent-[var(--p-accent)]"
      />
    </label>
  );
}

function UncappedProjects() {
  const projects = useRealProjects();
  const field = useDraftField(
    (s) => s.uncappedProjects ?? [],
    (ids: string[]) => ({ uncappedProjects: ids.length ? ids : undefined }),
  );
  if (!field) return null;
  if (projects.length === 0) return <p className="text-xs text-muted">No projects yet.</p>;
  // Sorted, so switching one on and back off leaves the draft clean.
  const toggle = (id: string, on: boolean) =>
    field.set([...field.value.filter((p) => p !== id), ...(on ? [id] : [])].sort());
  return (
    <ul className="overflow-hidden rounded-md border border-line bg-inset/45">
      {projects.map((p) => (
        <li
          key={p.id}
          className="flex items-center justify-between gap-3 border-b border-line-soft px-2.5 py-2 last:border-b-0"
        >
          <span className="min-w-0 truncate text-sm text-secondary">{p.name}</span>
          <Switch
            label=""
            ariaLabel={`${p.name} skips the cap`}
            checked={field.value.includes(p.id)}
            onChange={(on) => toggle(p.id, on)}
          />
        </li>
      ))}
    </ul>
  );
}
