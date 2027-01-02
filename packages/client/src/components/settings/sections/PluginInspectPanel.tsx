import { useState, type FormEvent, type ReactNode } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  GitCommitHorizontal,
  ScanSearch,
} from "lucide-react";
import {
  isPluginCollection,
  type PluginCollectionEntry,
  type PluginCollectionInspection,
  type PluginHook,
  type PluginInspectResult,
  type PluginInfo,
  type PluginInspection,
} from "@dispatch/shared";
import { InlineError, TextInput } from "../../sidebar/Modal.js";
import { Button } from "../../ui/Button.js";
import { IconButton } from "../../ui/IconButton.js";
import { Chip } from "../../ui/Chip.js";
import { Spinner } from "../../ui/Spinner.js";
import { StatusDot } from "../../ui/StatusDot.js";
import { api } from "../../../lib/api.js";
import { fieldsFromSchema } from "./pluginSettingsForm.js";
import { BreakingConfirm, ReportDependencies } from "./PluginDependencies.js";
import { afterInstall } from "./pluginStatus.js";
import { breakingPicks, collectionPicks, skippedFor, type CollectionPick } from "./pluginDependencyPlan.js";

/**
 * Settings → Plugins → Inspect from URL (#399).
 *
 * The report is laid out for SCANNING, top to bottom in the order the owner
 * should care: what it is and whether it can run here, then what is wrong
 * (mismatches first — a plugin using `chats:write` it never declared is the
 * single most useful thing this card can say), then what it asked for, what it
 * contributes, and what the code was seen doing. Install sits UNDER all of
 * that on purpose.
 *
 * Nothing here is generated: every line is a field of `PluginInspection`,
 * which the server built from the manifest, the README and a token scan.
 *
 * A URL holding several plugins (a repository with `dispatch-plugins.yaml`, or
 * a directory of plugin directories) answers with a collection instead, and
 * renders as a pick list over those same reports — see CollectionReport.
 */
export function PluginInspectPanel({ onInstalled }: { onInstalled: () => void }) {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<PluginInspectResult | null>(null);

  const inspect = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!url.trim()) return;
    setBusy(true);
    setError(null);
    setReport(null);
    try {
      setReport(await api.plugins.inspect(url.trim()));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2.5 rounded-md border border-line-soft px-3 py-2.5" data-testid="plugin-inspect">
      <div>
        <div className="flex items-center gap-1.5 text-sm font-semibold text-primary [&_svg]:size-4 [&_svg]:text-muted">
          <ScanSearch />
          Inspect from URL
        </div>
        <p className="mt-0.5 text-xs leading-relaxed text-muted">
          {/* Dispatch reads the files at one commit and reports what each plugin
              hooks into; nothing is run or built. */}
          Paste a git URL for a plugin or a repo of plugins. Nothing runs until you press Install.
        </p>
      </div>
      <form className="flex flex-wrap items-center gap-1.5" onSubmit={(e) => void inspect(e)}>
        <TextInput
          mono
          className="min-w-0 flex-1 basis-56"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://github.com/owner/repo/tree/main/path"
          aria-label="Plugin URL"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
        />
        <Button
          type="submit"
          variant="primary"
          size="sm"
          leftIcon={busy ? <Spinner size={12} /> : <ScanSearch />}
          disabled={busy || !url.trim()}
        >
          {busy ? "Inspecting…" : "Inspect"}
        </Button>
      </form>
      <InlineError message={error} />
      {report &&
        (isPluginCollection(report) ? (
          <CollectionReport key={report.source.sha + report.source.url} report={report} onInstalled={onInstalled} />
        ) : (
          <InspectionReport report={report} onInstalled={onInstalled} />
        ))}
    </div>
  );
}

/* ---------------------------------------------------------------- report */

function Heading({ children, count }: { children: ReactNode; count?: number }) {
  return (
    <div className="mb-1 flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-[0.08em] text-faint">
      {children}
      {count !== undefined && <span className="font-normal normal-case tracking-normal">· {count}</span>}
    </div>
  );
}

function Section({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section className="border-t border-line-soft pt-2">
      <Heading count={count}>{title}</Heading>
      {children}
    </section>
  );
}

/** A two-part row: a mono key and its explanation; wraps under itself at phone width. */
function Row({ name, children, tone }: { name: ReactNode; children?: ReactNode; tone?: "warn" | "danger" }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 py-0.5 text-xs">
      <span
        className={
          tone === "danger" ? "cm-mono !text-2xs text-danger" : tone === "warn" ? "cm-mono !text-2xs text-warn" : "cm-mono !text-2xs text-secondary"
        }
      >
        {name}
      </span>
      {children && <span className="min-w-0 text-2xs leading-relaxed text-muted">{children}</span>}
    </div>
  );
}

const HOOK_GROUPS: Array<{ kind: PluginHook["kind"]; title: string }> = [
  { kind: "event", title: "Events" },
  { kind: "route", title: "Routes" },
  { kind: "slot", title: "UI slots" },
  { kind: "engine", title: "Engines" },
  { kind: "chat", title: "Per-chat" },
  { kind: "api", title: "Host APIs" },
  { kind: "io", title: "Outside Dispatch" },
];

function verdict(r: PluginInspection): { tone: "success" | "warn" | "danger"; label: string } {
  if (!r.valid) return { tone: "danger", label: "Invalid manifest" };
  if (!r.compatibility.compatible) return { tone: "warn", label: `Incompatible (needs ${r.compatibility.range ?? "?"})` };
  return { tone: "success", label: `Compatible · API ${r.compatibility.hostApi}` };
}

export function InspectionReport({
  report: r,
  onInstalled,
  siblings,
}: {
  report: PluginInspection;
  onInstalled: () => void;
  /** The other members of its collection, when it was opened from one — their reports say what installing them would break. */
  siblings?: readonly PluginCollectionEntry[];
}) {
  const v = verdict(r);
  const c = r.contributions;
  const contributionCount =
    c.modes.length + c.skills.length + c.instructions.length + c.personas.length + c.mcpServers.length + c.processes.length;
  const { fields, unsupported } = fieldsFromSchema(r.settingsSchema);
  const problems = r.mismatches.undeclared.length + r.mismatches.unused.length + r.warnings.length;

  return (
    <div className="space-y-2 rounded-md bg-inset/40 px-2.5 py-2" data-testid="plugin-inspection">
      {/* -- header ------------------------------------------------------ */}
      <div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-sm font-semibold text-primary">{r.name ?? r.id ?? "Unnamed plugin"}</span>
          {r.version && <Chip mono>v{r.version}</Chip>}
          <span className="inline-flex items-center gap-1.5 text-xs text-secondary">
            <StatusDot tone={v.tone} />
            {v.label}
          </span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1">
          {r.id && (
            <Chip mono tone="muted">
              {r.id}
            </Chip>
          )}
          <Chip mono tone="info" title={`ref ${r.source.ref}`}>
            {r.source.ref.length === 40 ? r.source.ref.slice(0, 7) : r.source.ref}
          </Chip>
          <Chip mono tone="info" icon={<GitCommitHorizontal />} title={r.source.sha}>
            {r.source.sha.slice(0, 7)}
          </Chip>
          <span className="min-w-0 truncate cm-mono text-2xs text-faint" title={`${r.source.repo}/${r.source.subdir}`}>
            {r.source.repo}
            {r.source.subdir ? `/${r.source.subdir}` : ""}
          </span>
          {r.source.browseUrl && (
            <a
              href={r.source.browseUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-0.5 text-2xs text-muted hover:text-primary [&_svg]:size-3"
            >
              view at this commit <ExternalLink />
            </a>
          )}
        </div>
        {r.description && <p className="mt-1.5 text-xs leading-relaxed text-secondary">{r.description}</p>}
        {r.readme && (
          <p className="mt-1 line-clamp-6 whitespace-pre-line text-2xs leading-relaxed text-muted" title={r.readme.file}>
            {r.readme.excerpt}
          </p>
        )}
      </div>

      {r.errors.length > 0 && (
        <div className="space-y-1">
          {r.errors.map((e) => (
            <InlineError key={e} message={e} />
          ))}
        </div>
      )}

      {/* -- warnings, mismatches first ------------------------------------ */}
      {problems > 0 && (
        <Section title="Warnings" count={problems}>
          {r.mismatches.undeclared.map((u) => (
            <Row key={`u-${u.capability}`} name={`uses ${u.capability}`} tone="danger">
              not declared — seen: {u.because.join(", ")}
            </Row>
          ))}
          {r.mismatches.unused.map((cap) => (
            <Row key={`n-${cap}`} name={`declares ${cap}`} tone="warn">
              nothing in the scanned code uses it
            </Row>
          ))}
          {r.warnings.map((w) => (
            <div key={w} className="flex items-start gap-1.5 py-0.5 text-2xs leading-relaxed text-warn [&_svg]:mt-0.5 [&_svg]:size-3 [&_svg]:shrink-0">
              <AlertTriangle />
              <span className="min-w-0">{w}</span>
            </div>
          ))}
        </Section>
      )}

      {/* -- other plugins: a grant like a capability, so it reads before them */}
      <ReportDependencies report={r} />

      {/* -- capabilities -------------------------------------------------- */}
      <Section title="Capabilities" count={r.capabilities.length}>
        {r.capabilities.length === 0 ? (
          <p className="text-2xs text-faint">Declares none — it can use no gated part of the host API.</p>
        ) : (
          <div className="space-y-1">
            {r.capabilities.map((cap) => (
              <div key={cap.name} className="flex items-start gap-2">
                <Chip tone="accent" className="shrink-0">
                  {cap.name}
                </Chip>
                <span className="min-w-0 text-2xs leading-relaxed text-muted">
                  {cap.optional && <span className="text-faint">Optional — used where this Dispatch has it. </span>}
                  {cap.line}
                  {cap.used === false && <span className="text-warn"> Not seen in the code.</span>}
                </span>
              </div>
            ))}
          </div>
        )}
        <div className="mt-1.5 flex flex-wrap gap-1">
          {r.entries.server && <EntryChip side="server" entry={r.entries.server} />}
          {r.entries.client && <EntryChip side="client" entry={r.entries.client} />}
          {!r.entries.server && !r.entries.client && <span className="text-2xs text-faint">No server or browser module — contributions only.</span>}
        </div>
      </Section>

      {/* -- contributions ------------------------------------------------- */}
      {contributionCount > 0 && (
        <Section title="Contributions" count={contributionCount}>
          {c.modes.length > 0 && <Row name="modes">{c.modes.join(", ")}</Row>}
          {c.skills.length > 0 && <Row name="skills">{c.skills.join(", ")}</Row>}
          {c.instructions.length > 0 && <Row name="instructions">{c.instructions.join(", ")} — injected into every session</Row>}
          {c.personas.length > 0 && <Row name="personas">{c.personas.join(", ")}</Row>}
          {c.mcpServers.map((s) => (
            <Row key={`mcp-${s.name}`} name={`mcp:${s.name}`}>
              <code className="cm-mono !text-2xs break-all">{s.command ? [s.command, ...(s.args ?? [])].join(" ") : (s.url ?? s.transport)}</code>
              {s.env?.length ? ` · sets ${s.env.join(", ")}` : ""}
            </Row>
          ))}
          {c.processes.map((p) => (
            <Row key={`proc-${p.id}`} name={`process:${p.id}`}>
              <code className="cm-mono !text-2xs break-all">{[p.command, ...(p.args ?? [])].join(" ")}</code>
              {p.ports?.length ? ` · port ${p.ports.join(", ")}` : ""}
              {p.autostart ? " · starts with the plugin" : " · on demand"}
              {p.singleton ? " · one per machine" : ""}
            </Row>
          ))}
        </Section>
      )}

      {/* -- secrets, oauth, settings -------------------------------------- */}
      {(r.secrets.length > 0 || r.oauth.length > 0 || fields.length > 0 || unsupported.length > 0) && (
        <Section title="Secrets, OAuth & settings">
          {r.secrets.length > 0 && (
            <div className="flex flex-wrap gap-1 py-0.5">
              {r.secrets.map((s) => (
                <Chip key={s} tone="warn" mono>
                  secret:{s}
                </Chip>
              ))}
            </div>
          )}
          {r.oauth.map((o) => (
            <Row key={`oauth-${o.name}`} name={`oauth:${o.name}`}>
              signs in to {o.provider}
              {o.scopes.length ? ` · scopes ${o.scopes.join(" ")}` : ""}
            </Row>
          ))}
          {fields.length > 0 && (
            <Row name="settings">
              {fields.map((f) => `${f.label} (${f.kind})`).join(", ")}
              {unsupported.length ? ` · not editable in the form: ${unsupported.join(", ")}` : ""}
            </Row>
          )}
        </Section>
      )}

      {/* -- hooks --------------------------------------------------------- */}
      <Section title="Hooks used" count={r.hooks.length}>
        {r.hooks.length === 0 && <p className="text-2xs text-faint">The scan found no host API use.</p>}
        <div className="space-y-1.5">
          {HOOK_GROUPS.map(({ kind, title }) => {
            const hooks = r.hooks.filter((h) => h.kind === kind);
            if (!hooks.length) return null;
            return (
              <div key={kind}>
                <div className="text-2xs font-medium text-secondary">{title}</div>
                {hooks.map((h) => (
                  <div key={h.label} className="flex flex-wrap items-baseline gap-x-2 pl-2 text-2xs leading-relaxed">
                    <span className={kind === "io" ? "cm-mono !text-2xs text-warn" : "cm-mono !text-2xs text-secondary"}>{h.label}</span>
                    <span className="cm-mono !text-2xs text-faint">
                      {h.file}:{h.line}
                      {h.count > 1 ? ` ×${h.count}` : ""}
                    </span>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
        <p className="mt-1.5 text-2xs leading-relaxed text-faint">
          {r.scan.note}
          {r.scan.files.length ? ` Scanned: ${r.scan.files.join(", ")}.` : " No source files were found to scan."}
        </p>
      </Section>

      <InstallBar report={r} onInstalled={onInstalled} siblings={siblings} />
    </div>
  );
}

function EntryChip({ side, entry }: { side: "server" | "client"; entry: { path: string; present: boolean } }) {
  return (
    <Chip mono tone={entry.present ? "neutral" : "warn"} title={entry.present ? undefined : "not in the repository at this commit"}>
      {side === "server" ? "server (in-process)" : "client (in your browser)"}: {entry.path}
      {entry.present ? "" : " — missing"}
    </Chip>
  );
}

/* --------------------------------------------------------------- install */

function InstallBar({
  report: r,
  onInstalled,
  siblings,
}: {
  report: PluginInspection;
  onInstalled: () => void;
  siblings?: readonly PluginCollectionEntry[];
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // Which typed confirm is open: this plugin's own breaking replace ("self"),
  // or a provider's (its subdir) that has to be replaced first.
  const [confirming, setConfirming] = useState<string | null>(null);
  const [allowed, setAllowed] = useState<ReadonlySet<string>>(new Set());
  const [intent, setIntent] = useState(false);
  const inst = r.installed;
  const short = r.source.sha.slice(0, 7);
  const breaks = r.breaks ?? [];
  // What this report needs from its own collection: installed with it, first —
  // the server judges each install against what is installed at that moment,
  // so the consumer posted alone would be refused.
  const withIt = (r.dependencies ?? []).filter((d) => d.from === "collection" && d.subdir !== undefined && !d.optional);
  const withNames = withIt.map((d) => d.name ?? d.id).join(" and ");
  // A provider installed first may itself be a breaking replace. Its report —
  // a sibling's — says so; the server refuses it without the owner's typed
  // confirmation, which only this bar can ask for.
  const providerBreaks = withIt.flatMap((d) => {
    const sib = siblings?.find((s) => s.subdir === d.subdir)?.report;
    return sib?.breaks?.length ? [{ key: d.subdir!, id: sib.id ?? d.id, name: d.name ?? d.id, breaks: sib.breaks }] : [];
  });

  /** Walk the confirms this install needs, one at a time, then install. */
  const proceed = (replace: boolean, allowedNow: ReadonlySet<string>, selfOk: boolean) => {
    setIntent(replace);
    const next = providerBreaks.find((p) => !allowedNow.has(p.key));
    if (next) return setConfirming(next.key);
    if (replace && breaks.length && !selfOk) return setConfirming("self");
    setConfirming(null);
    void install(replace, selfOk, allowedNow);
  };

  const install = async (replace: boolean, allowBreaking: boolean, allowedProviders: ReadonlySet<string>) => {
    if (replace && !allowBreaking && !confirm(`Replace the installed ${r.name ?? r.id} (v${inst?.version ?? "?"}) with v${r.version} at ${short}?`)) return;
    setBusy(true);
    setError(null);
    try {
      const also: string[] = [];
      const rows: Array<PluginInfo | undefined> = [];
      for (const d of withIt) {
        // replace: the report already said when this replaces an older copy.
        try {
          const dep = await api.plugins.install(r.source.url, r.source.sha, true, d.subdir, allowedProviders.has(d.subdir!));
          also.push(dep.id);
          rows.push(dep.plugin);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Opened without its siblings (a catalog member): the break was not
          // known up front, and this bar cannot confirm another plugin's replace.
          throw new Error(
            /\bbreaks\b/.test(msg)
              ? `${d.name ?? d.id} has to be installed first, and replacing the installed copy ${msg.replace(/^.*?breaks/, "breaks")}. Install ${d.name ?? d.id} from its own report, where you can confirm that — then install this.`
              : `${d.name ?? d.id} (installed first): ${msg}`,
          );
        }
      }
      // `subdir` always: for a collection member the URL names the collection,
      // and only this says which of its plugins was being read.
      const res = await api.plugins.install(r.source.url, r.source.sha, replace, r.source.subdir, allowBreaking);
      setDone(
        `${res.outcome === "replaced" ? "Updated" : "Installed"} ${[...also, res.id].join(" and ")} at ${short}. ${afterInstall([...rows, res.plugin])}`.trim(),
      );
      setConfirming(null);
      onInstalled();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  let action: ReactNode;
  if (done) {
    action = null;
  } else if (!r.installable) {
    action = (
      <Button variant="primary" size="sm" leftIcon={<Download />} disabled>
        Install
      </Button>
    );
  } else if (!inst) {
    action = (
      <Button
        variant="primary"
        size="sm"
        leftIcon={busy ? <Spinner size={12} /> : <Download />}
        disabled={busy || !!confirming}
        onClick={() => proceed(false, allowed, false)}
      >
        {busy ? "Installing…" : withIt.length ? `Install with ${withNames}` : "Install"}
      </Button>
    );
  } else if (inst.comparison === "same") {
    action = (
      <span className="inline-flex items-center gap-1.5 text-xs text-success [&_svg]:size-3.5">
        <CheckCircle2 /> Installed
      </span>
    );
  } else {
    const label = inst.comparison === "newer" ? `Update to ${r.version}` : `Replace with ${r.version}`;
    action = (
      <Button
        variant={inst.comparison === "newer" ? "primary" : "default"}
        size="sm"
        leftIcon={busy ? <Spinner size={12} /> : <Download />}
        disabled={busy || !!confirming}
        onClick={() => proceed(true, allowed, false)}
      >
        {busy ? "Installing…" : label}
      </Button>
    );
  }

  return (
    <div className="space-y-1.5 border-t border-line-soft pt-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-1 basis-48 text-2xs leading-relaxed text-muted">
          {!r.installable
            ? `Cannot install: ${r.refusal}.`
            : inst
              ? `Installed: v${inst.version ?? "?"}${inst.needsRestart ? " — the version before it is still running" : inst.status ? ` (${inst.status})` : ""}.`
              : withIt.length
                ? `Installs ${withNames} first, then this — exactly commit ${short}.`
                : `Installs exactly commit ${short} — a later push to ${r.source.ref} is not picked up.`}
        </p>
        {action}
      </div>
      {confirming === "self" && !done && r.id && (
        <BreakingConfirm
          id={r.id}
          breaks={breaks}
          action={inst?.comparison === "newer" ? "Update" : "Replace"}
          busy={busy}
          onConfirm={() => proceed(true, allowed, true)}
          onCancel={() => setConfirming(null)}
        />
      )}
      {!done &&
        providerBreaks
          .filter((p) => p.key === confirming)
          .map((p) => (
            <BreakingConfirm
              key={p.key}
              id={p.id}
              breaks={p.breaks}
              lead={`${p.name} is installed first, replacing the installed copy — and that replace breaks a plugin using it.`}
              action={`Replace ${p.name}`}
              busy={busy}
              onConfirm={() => {
                const next = new Set(allowed).add(p.key);
                setAllowed(next);
                proceed(intent, next, false);
              }}
              onCancel={() => setConfirming(null)}
            />
          ))}
      <InlineError message={error} />
      {done && (
        <p className="flex items-start gap-1.5 text-xs text-success [&_svg]:mt-0.5 [&_svg]:size-3.5 [&_svg]:shrink-0">
          <CheckCircle2 />
          <span className="min-w-0">{done}</span>
        </p>
      )}
    </div>
  );
}

/* ------------------------------------------------------------ collection */

type RowState = { phase: "installing" } | { phase: "done"; message: string; plugin?: PluginInfo } | { phase: "failed"; message: string };

/**
 * A URL holding several plugins: one row per plugin to tick, each row's FULL
 * report a click away. The rows carry what matters for the decision — the
 * verdict, the capabilities, the warning count — so a quick read of the list
 * is enough, and nothing is selected for you: installing code you never
 * ticked is not something this card does.
 *
 * The one exception says so on the row: ticking a plugin ticks what it NEEDS
 * from this collection (locked — it cannot run without it) and what it can
 * use (recommended — untick it freely). That is still the owner's tick,
 * spelled out, not a guess.
 *
 * Install selected runs the single-plugin install once per row, provider
 * first, so each re-runs the server's checks on its own — a consumer is
 * judged with its provider already in. A provider that fails takes what
 * requires it out of the run; anything else leaves the others standing.
 */
function CollectionReport({ report: c, onInstalled }: { report: PluginCollectionInspection; onInstalled: () => void }) {
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [declined, setDeclined] = useState<Set<string>>(new Set());
  const [allowed, setAllowed] = useState<ReadonlySet<string>>(new Set());
  const [open, setOpen] = useState<string | null>(null);
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [busy, setBusy] = useState(false);
  const short = c.source.sha.slice(0, 7);
  const where = c.source.subdir ? `${c.source.repo}/${c.source.subdir}` : c.source.repo;

  const selectable = (e: PluginCollectionEntry) => !!e.report?.installable && !e.report.installed && rows[e.subdir]?.phase !== "done";
  const plan = collectionPicks(
    c.plugins.filter((e) => rows[e.subdir]?.phase !== "done"),
    new Set(c.plugins.filter((e) => picked.has(e.subdir) && selectable(e)).map((e) => e.subdir)),
    declined,
  );
  const planned = new Map(plan.map((p) => [p.entry.subdir, p]));
  // A provider replaced for a ticked plugin, whose replace breaks an installed
  // user: typed through here, since the server refuses it otherwise.
  const breaking = breakingPicks(plan);
  const unconfirmed = breaking.filter((p) => !allowed.has(p.entry.subdir));
  const chosen = plan.map((p) => p.entry);
  const grants = [...new Set(chosen.flatMap((e) => e.report?.capabilities.map((cap) => cap.name) ?? []))].sort();

  const toggle = (subdir: string) => {
    const p = planned.get(subdir);
    // A recommended row unticks by declining it; ticking it back un-declines.
    if (p?.why === "recommended" || declined.has(subdir)) {
      setDeclined((prev) => {
        const next = new Set(prev);
        if (next.has(subdir)) next.delete(subdir);
        else next.add(subdir);
        return next;
      });
      return;
    }
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(subdir)) next.delete(subdir);
      else next.add(subdir);
      return next;
    });
  };

  const installSelected = async () => {
    setBusy(true);
    let any = false;
    const failed = new Set<string>();
    for (const p of plan) {
      const e = p.entry;
      const missing = skippedFor(p, failed, plan);
      if (missing) {
        failed.add(e.subdir);
        setRows((r) => ({ ...r, [e.subdir]: { phase: "failed", message: `Not attempted: it needs ${missing}, which did not install.` } }));
        continue;
      }
      setRows((r) => ({ ...r, [e.subdir]: { phase: "installing" } }));
      try {
        const res = await api.plugins.install(c.source.url, c.source.sha, p.replace, e.subdir, allowed.has(e.subdir));
        any = true;
        setRows((r) => ({ ...r, [e.subdir]: { phase: "done", message: `${res.outcome === "replaced" ? "Replaced" : "Installed"} ${res.id}`, plugin: res.plugin } }));
      } catch (err) {
        failed.add(e.subdir);
        setRows((r) => ({ ...r, [e.subdir]: { phase: "failed", message: err instanceof Error ? err.message : String(err) } }));
      }
    }
    setPicked(new Set());
    setDeclined(new Set());
    setAllowed(new Set());
    setBusy(false);
    if (any) onInstalled();
  };

  const installed = Object.values(rows).filter((r) => r.phase === "done");

  return (
    <div className="space-y-2 rounded-md bg-inset/40 px-2.5 py-2" data-testid="plugin-collection">
      <div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-sm font-semibold text-primary">{c.name ?? where}</span>
          <Chip tone="muted">
            {c.plugins.length} plugin{c.plugins.length === 1 ? "" : "s"}
          </Chip>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1">
          <Chip mono tone="info" title={`ref ${c.source.ref}`}>
            {c.source.ref.length === 40 ? c.source.ref.slice(0, 7) : c.source.ref}
          </Chip>
          <Chip mono tone="info" icon={<GitCommitHorizontal />} title={c.source.sha}>
            {short}
          </Chip>
          <span className="min-w-0 truncate cm-mono text-2xs text-faint" title={where}>
            {where}
          </span>
          {c.source.browseUrl && (
            <a
              href={c.source.browseUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-0.5 text-2xs text-muted hover:text-primary [&_svg]:size-3"
            >
              view at this commit <ExternalLink />
            </a>
          )}
        </div>
        {c.description && <p className="mt-1.5 text-xs leading-relaxed text-secondary">{c.description}</p>}
        <p className="mt-1 text-2xs leading-relaxed text-faint">
          {c.listedBy === "manifest"
            ? "Listed by the repository's dispatch-plugins.yaml."
            : "Every directory below this URL that holds a plugin.yaml."}{" "}
          Each one installs on its own and updates from {c.source.ref} on its own.
        </p>
        {c.manifestErrors.map((e) => (
          <div key={e} className="mt-1 flex items-start gap-1.5 text-2xs leading-relaxed text-warn [&_svg]:mt-0.5 [&_svg]:size-3 [&_svg]:shrink-0">
            <AlertTriangle />
            <span className="min-w-0">{e}</span>
          </div>
        ))}
      </div>

      <ul className="divide-y divide-line-soft border-y border-line-soft">
        {c.plugins.map((e) => (
          <CollectionRow
            key={e.subdir}
            entry={e}
            selectable={!busy && (selectable(e) || planned.get(e.subdir)?.why === "recommended" || (declined.has(e.subdir) && rows[e.subdir]?.phase !== "done"))}
            picked={planned.has(e.subdir)}
            pick={planned.get(e.subdir)}
            onToggle={() => toggle(e.subdir)}
            open={open === e.subdir}
            onOpen={() => setOpen((o) => (o === e.subdir ? null : e.subdir))}
            state={rows[e.subdir]}
            onInstalled={onInstalled}
            siblings={c.plugins}
          />
        ))}
      </ul>

      {unconfirmed[0] && !busy && (
        <BreakingConfirm
          key={unconfirmed[0].entry.subdir}
          id={unconfirmed[0].entry.report!.id ?? unconfirmed[0].entry.subdir}
          breaks={unconfirmed[0].entry.report!.breaks!}
          lead={`${unconfirmed[0].entry.report!.name ?? unconfirmed[0].entry.subdir} is replaced for ${unconfirmed[0].neededBy.join(" and ")} — and that replace breaks a plugin using it. Confirm it, or untick what needs it.`}
          action="Allow"
          onConfirm={() => setAllowed((prev) => new Set(prev).add(unconfirmed[0]!.entry.subdir))}
        />
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-1 basis-48 text-2xs leading-relaxed text-muted">
          {chosen.length
            ? grants.length
              ? `Grants ${grants.join(", ")} across ${chosen.length} plugin${chosen.length === 1 ? "" : "s"} — open a row to read what each asks for.`
              : `${chosen.length} plugin${chosen.length === 1 ? "" : "s"}, declaring no capabilities.`
            : installed.length
              ? `Installed ${installed.length}. ${afterInstall(installed.map((r) => r.plugin))}`.trim()
              : `Tick the plugins to install. Each installs exactly commit ${short}.`}
        </p>
        <Button
          variant="primary"
          size="sm"
          leftIcon={busy ? <Spinner size={12} /> : <Download />}
          disabled={busy || !chosen.length || unconfirmed.length > 0}
          onClick={() => void installSelected()}
        >
          {busy ? "Installing…" : chosen.length ? `Install ${chosen.length}` : "Install"}
        </Button>
      </div>
    </div>
  );
}

function CollectionRow({
  entry: e,
  selectable,
  picked,
  pick,
  onToggle,
  open,
  onOpen,
  state,
  onInstalled,
  siblings,
}: {
  entry: PluginCollectionEntry;
  selectable: boolean;
  picked: boolean;
  /** Why it is in the install plan, when it is. */
  pick?: CollectionPick;
  onToggle: () => void;
  open: boolean;
  onOpen: () => void;
  state?: RowState;
  onInstalled: () => void;
  siblings: readonly PluginCollectionEntry[];
}) {
  const r = e.report;
  const rel = e.subdir.split("/").pop() || "(root)";
  if (!r) {
    return (
      <li className="flex flex-wrap items-baseline gap-x-2 py-1.5 pl-6 text-xs">
        <span className="cm-mono !text-2xs text-secondary">{e.subdir || "(root)"}</span>
        <span className="min-w-0 text-2xs text-danger">{e.error}</span>
      </li>
    );
  }
  const v = verdict(r);
  const problems = r.mismatches.undeclared.length + r.mismatches.unused.length + r.warnings.length;
  // Ticked FOR a plugin the owner ticked: say for whom, and why it is locked.
  const forWhom = pick && pick.why !== "picked" ? pick.neededBy.join(" and ") : undefined;
  const status =
    state?.phase === "installing"
      ? "Installing…"
      : state?.phase === "done"
        ? state.message
        : pick?.why === "required"
          ? `Needed by ${forWhom} — installed with it${pick.replace ? `, replacing v${r.installed?.version ?? "?"}` : ""}.`
          : pick?.why === "recommended"
            ? `Recommended: ${forWhom} can use it. Untick to leave it out.`
            : r.installed
          ? r.installed.comparison === "newer"
            ? `Installed v${r.installed.version ?? "?"} — open to update`
            : `Installed v${r.installed.version ?? "?"}`
          : !r.installable
            ? r.refusal
            : undefined;

  return (
    <li className="py-1.5" data-testid="plugin-collection-row">
      <div className="flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-0.5 shrink-0"
          checked={picked && (selectable || pick?.why === "required")}
          disabled={!selectable || pick?.why === "required"}
          onChange={onToggle}
          aria-label={`Select ${r.name ?? r.id ?? rel}`}
          title={pick?.why === "required" ? `${forWhom} cannot run without it` : undefined}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <Button
              variant="link"
              className="!h-auto !px-0 text-xs font-semibold !text-primary hover:underline"
              onClick={onOpen}
              aria-expanded={open}
            >
              {r.name ?? r.id ?? rel}
            </Button>
            {r.version && <Chip mono>v{r.version}</Chip>}
            <span className="inline-flex items-center gap-1 text-2xs text-secondary">
              <StatusDot tone={v.tone} />
              {v.label}
            </span>
            {problems > 0 && (
              <span className="inline-flex items-center gap-0.5 text-2xs text-warn [&_svg]:size-3">
                <AlertTriangle /> {problems}
              </span>
            )}
          </div>
          {r.description && <p className="mt-0.5 line-clamp-2 text-2xs leading-relaxed text-muted">{r.description}</p>}
          <div className="mt-1 flex flex-wrap items-center gap-1">
            {r.capabilities.map((cap) => (
              <Chip key={cap.name} tone="accent" title={cap.optional ? `Optional. ${cap.line}` : cap.line}>
                {cap.name}
                {cap.optional && " (optional)"}
              </Chip>
            ))}
            {r.secrets.length > 0 && <Chip tone="warn">{r.secrets.length} secret{r.secrets.length === 1 ? "" : "s"}</Chip>}
            <span className="cm-mono !text-2xs text-faint">{e.subdir || "(root)"}</span>
          </div>
          {status && (
            <p
              className={
                state?.phase === "failed"
                  ? "mt-1 text-2xs text-danger"
                  : pick && pick.why !== "picked" && !state
                    ? "mt-1 text-2xs text-info"
                    : state?.phase === "done" || r.installed
                    ? "mt-1 inline-flex items-center gap-1 text-2xs text-success [&_svg]:size-3"
                    : "mt-1 text-2xs text-muted"
              }
            >
              {(state?.phase === "done" || (r.installed && !state && !(pick && pick.why !== "picked"))) && <CheckCircle2 />}
              {status}
            </p>
          )}
          {state?.phase === "failed" && <p className="mt-1 text-2xs text-danger">{state.message}</p>}
        </div>
        <IconButton className="shrink-0" onClick={onOpen} tip={open ? "Hide report" : "Show report"} aria-expanded={open}>
          {open ? <ChevronDown /> : <ChevronRight />}
        </IconButton>
      </div>
      {open && (
        <div className="mt-1.5 pl-6">
          {/* The report predates the batch install; without this its own bar
              would still offer Install, which the server then 409s. */}
          <InspectionReport
            report={
              state?.phase === "done"
                ? { ...r, installed: { ...(r.version ? { version: r.version } : {}), comparison: "same", status: state.plugin?.status, needsRestart: state.plugin?.needsRestart } }
                : r
            }
            onInstalled={onInstalled}
            siblings={siblings}
          />
        </div>
      )}
    </li>
  );
}
