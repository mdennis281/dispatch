/**
 * McpCatalogView — the MCP tools page. Visualizes every MCP tool
 * endpoint a project's agents can call: the in-process "manager" server, the
 * BUNDLED servers Dispatch injects on the project's behalf (playwright and
 * chrome-devtools), and any external/passthrough servers on the project's
 * config — each tool shown with its qualified name, description, and
 * input-parameter schema.
 *
 * The bundled pair used to be missing from here entirely, which made this
 * screen quietly dishonest: it claimed to list "every MCP endpoint available"
 * while 53 of the tools an agent actually gets were injected somewhere else and
 * never mentioned. They are ordinary rows now, with a `bundled` group of their
 * own so their provenance is still legible.
 *
 * Every server also carries an on/off SWITCH, resolved across two layers — this
 * install (`App`) and this repo's committed `.dispatch/project.yaml` (`Project`).
 * One scope picker decides which layer a click writes; the switch itself always
 * shows what actually happens, and the detail pane spells out which layer
 * decided that. A server switched off is still listed, because this is also the
 * only place to switch it back on.
 *
 * One of the sidebar's controls (lib/controls). On a phone the two panes are two
 * steps: the server list, then the server. Left pane = server list (grouped Custom / Bundled /
 * External, each with a status dot and a switch); right pane = the selected
 * server's enablement block plus its tools as expandable endpoint cards (params
 * table + raw JSON Schema toggle). For a probed server the pane also shows what
 * the server said about itself — name/version, declared capabilities, the
 * `instructions` it injects into every session, and its resources, resource
 * templates and prompts — because "what does adding this server actually give
 * the agent?" is not answered by its tool list alone. Pure REST via the `useMcp` store — fetched
 * when shown, on project change, on Refresh, and re-returned by every toggle write.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  Blocks,
  Boxes,
  Cpu,
  Globe,
  Puzzle,
  Wrench,
  Copy,
  Check,
  RefreshCw,
  ChevronRight,
  ChevronDown,
  Code2,
  CircleSlash,
  PowerOff,
  RotateCcw,
  FileText,
  MessageSquareText,
  Info,
} from "lucide-react";
import type {
  HarnessKind,
  McpEnablementScope,
  McpServerCatalogEntry,
  McpServerIntrospection,
  McpServerStatus,
  McpToolAnnotations,
  McpToolInfo,
  ModelOption,
} from "@dispatch/shared";
import { api } from "../../lib/api.js";
import { useHarnesses } from "../../stores/harnesses.js";
import { InlineError } from "../sidebar/Modal.js";
import { Button } from "../ui/Button.js";
import { Chip } from "../ui/Chip.js";
import { IconButton } from "../ui/IconButton.js";
import { ScrollArea } from "../ui/ScrollArea.js";
import { Spinner } from "../ui/Spinner.js";
import { StatusDot, type DotTone } from "../ui/StatusDot.js";
import { Switch } from "../ui/Switch.js";
import { Tooltip } from "../ui/Tooltip.js";
import { useProjects } from "../../stores/projects.js";
import { useMcp, useMcpTogglePending, useProjectMcp } from "../../stores/mcp.js";
import { copyToClipboard } from "../../lib/clipboard.js";
import { cn } from "../../lib/cn.js";
import { McpScopePicker } from "./McpScopePicker.js";
import { useLayoutMode } from "../../stores/layout.js";
import { useView } from "../../stores/view.js";

/* --------------------------------------------------------------- status */

const STATUS_META: Record<McpServerStatus, { tone: DotTone; label: string }> = {
  ok: { tone: "success", label: "connected" },
  error: { tone: "danger", label: "error" },
  unconfigured: { tone: "muted", label: "unconfigured" },
  // Not an error and not a failure to connect — a deliberate choice, and the
  // one status where an empty tool list is the correct answer.
  disabled: { tone: "muted", label: "off" },
};

/* ------------------------------------------------------------- enablement */

const SCOPE_LABEL: Record<McpEnablementScope, string> = {
  app: "this install",
  project: "this repo",
  harness: "this provider",
  model: "this model",
};

/** A provider+model pair a runtime-scoped toggle writes against. */
export interface McpRuntimeScope {
  harness?: string;
  model?: string;
}

/** Which of the four pins this scope reads and writes. */
function pinAt(
  scope: McpEnablementScope,
  enablement: McpServerCatalogEntry["enablement"],
): boolean | undefined {
  return scope === "app"
    ? enablement.app
    : scope === "project"
      ? enablement.project
      : scope === "harness"
        ? enablement.harness
        : enablement.model;
}

/** Where a server's resolved state came from, as a sentence fragment. */
function sourceLabel(server: McpServerCatalogEntry): string {
  const { enablement } = server;
  if (enablement.alwaysOn) return "always on";
  if (enablement.source === "default") return enablement.byDefault ? "on" : "off";
  return `${enablement.effective ? "on" : "off"} · ${enablement.source}`;
}

/**
 * One server's switch, writing at the CURRENT scope.
 *
 * The switch shows the EFFECTIVE state, not the current scope's pin — what an
 * agent actually gets is the only thing worth reading at a glance. Flipping it
 * writes an explicit pin at this scope; the ↺ beside it removes that pin so the
 * server inherits again (from the app layer, then from its own default).
 */
function ServerToggle({
  projectId,
  server,
  scope,
  runtime,
  compact,
}: {
  projectId: string;
  server: McpServerCatalogEntry;
  scope: McpEnablementScope;
  runtime?: McpRuntimeScope;
  compact?: boolean;
}) {
  const pending = useMcpTogglePending(projectId, server.name);
  const { enablement } = server;
  const pinned = pinAt(scope, enablement);

  if (enablement.alwaysOn) {
    return (
      <Tooltip
        label={`${server.name} is one of Dispatch's own tool servers — between them they create PRs, record memory and write this very setting, so they can't be switched off.`}
      >
        <Chip tone="muted">always on</Chip>
      </Tooltip>
    );
  }

  const set = (enabled: boolean | null) =>
    void useMcp.getState().setEnabled(projectId, server.name, scope, enabled, runtime);

  return (
    <span
      className="flex shrink-0 items-center gap-1"
      // The row behind this is a select-this-server button; without stopping
      // here, every toggle would also change the selection under the cursor.
      onClick={(e) => e.stopPropagation()}
    >
      {typeof pinned === "boolean" && (
        <IconButton
          onClick={() => set(null)}
          disabled={pending}
          tip={`Pinned ${pinned ? "on" : "off"} for ${SCOPE_LABEL[scope]} — clear to inherit`}
          aria-label={`Clear the ${scope} override for ${server.name}`}
          className="size-5 text-faint [&_svg]:size-3"
        >
          <RotateCcw />
        </IconButton>
      )}
      {pending ? (
        <Spinner size={12} />
      ) : (
        <Switch
          checked={enablement.effective}
          onChange={(v) => set(v)}
          label=""
          ariaLabel={`${enablement.effective ? "Disable" : "Enable"} ${server.name} for ${SCOPE_LABEL[scope]}`}
        />
      )}
      {!compact && (
        <span className="text-2xs text-faint">{enablement.effective ? "on" : "off"}</span>
      )}
    </span>
  );
}

/** The detail pane's "why is it on/off, and what would change it" block. */
function EnablementPanel({
  projectId,
  server,
  scope,
  runtime,
}: {
  projectId: string;
  server: McpServerCatalogEntry;
  scope: McpEnablementScope;
  runtime?: McpRuntimeScope;
}) {
  const { enablement } = server;
  // Most specific FIRST, so the list reads in the order the resolver consults
  // it — the row that won is always the topmost one with a pin.
  const rows: Array<{ label: string; value: string; won: boolean }> = [
    {
      label: runtime?.model ? `Model · ${runtime.model}` : "Model",
      value: pinText(enablement.model),
      won: enablement.source === "model",
    },
    {
      label: runtime?.harness ? `Provider · ${runtime.harness}` : "Provider",
      value: pinText(enablement.harness),
      won: enablement.source === "harness",
    },
    {
      label: "Project",
      value: pinText(enablement.project),
      won: enablement.source === "project",
    },
    { label: "App", value: pinText(enablement.app), won: enablement.source === "app" },
    {
      label: "Default",
      value: enablement.byDefault ? "on" : "off",
      won: enablement.source === "default",
    },
  ];
  return (
    <div className="rounded-md border border-line bg-panel-2/40 px-3 py-2.5">
      <div className="flex items-center gap-2">
        <span className="flex-1 text-xs font-medium text-secondary">
          {enablement.effective
            ? "Running in every session in this project"
            : "Not handed to any session — its tools cost nothing"}
        </span>
        <ServerToggle projectId={projectId} server={server} scope={scope} runtime={runtime} />
      </div>
      {!enablement.alwaysOn && (
        <>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
            {rows.map((r) => (
              <span key={r.label} className="inline-flex items-center gap-1 text-2xs">
                <span className="text-faint">{r.label}</span>
                <span className={r.won ? "font-medium text-accent-hi" : "text-muted"}>
                  {r.value}
                </span>
                {r.won && <span className="text-2xs text-faint">← wins</span>}
              </span>
            ))}
          </div>
          {server.defaultReason && (
            <p className="mt-1.5 text-2xs leading-snug text-faint">{server.defaultReason}</p>
          )}
        </>
      )}
    </div>
  );
}

/** A layer's pin as text — the empty case is "inherit", not "off". */
function pinText(pin: boolean | undefined): string {
  if (pin === undefined) return "—";
  return pin ? "on" : "off";
}

/* ------------------------------------------------------------- copy button */

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      onClick={(e) => {
        e.stopPropagation();
        void copyToClipboard(text).then((ok) => {
          if (!ok) return;
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
      title="Copy qualified name"
      className="shrink-0 text-faint transition-colors hover:text-secondary [&_svg]:size-3"
    >
      {copied ? <Check className="text-success" /> : <Copy />}
    </button>
  );
}

/* ------------------------------------------------------------- params table */

function ParamsTable({ params }: { params: McpToolInfo["params"] }) {
  if (params.length === 0) {
    return <p className="text-xs text-faint">No parameters.</p>;
  }
  return (
    <div className="overflow-hidden rounded-md border border-line-soft">
      <div className="grid grid-cols-[1.2fr_0.9fr_auto] gap-x-3 bg-panel-2/60 px-2.5 py-1 text-2xs font-semibold uppercase tracking-[0.08em] text-faint">
        <span>Name</span>
        <span>Type</span>
        <span>Req</span>
      </div>
      {params.map((p) => (
        <div
          key={p.name}
          className="grid grid-cols-[1.2fr_0.9fr_auto] items-start gap-x-3 border-t border-line-soft px-2.5 py-1.5"
        >
          <span className="min-w-0">
            <span className="block cm-mono !text-xs text-primary">{p.name}</span>
            {p.description && (
              <span className="mt-0.5 block text-2xs leading-snug text-muted">
                {p.description}
              </span>
            )}
          </span>
          <span className="cm-mono !text-2xs text-accent-hi">{p.type}</span>
          <span className="text-2xs">
            {p.required ? (
              <span className="text-danger">yes</span>
            ) : (
              <span className="text-faint">no</span>
            )}
          </span>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------ endpoint card */

function EndpointCard({ tool }: { tool: McpToolInfo }) {
  const [open, setOpen] = useState(false);
  const [showSchema, setShowSchema] = useState(false);

  return (
    <div
      className={cn(
        "rounded-md border border-line bg-panel-2/40 transition-colors hover:border-line-strong",
        !tool.available && "opacity-60",
      )}
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          {open ? (
            <ChevronDown className="size-3.5 shrink-0 text-faint" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0 text-faint" />
          )}
          <Wrench className="size-3.5 shrink-0 text-muted" />
          <span className="min-w-0 flex-1">
            <span className="block truncate cm-mono !text-xs font-medium text-primary">
              {tool.qualifiedName}
            </span>
            {tool.description && !open && (
              <span className="block truncate text-2xs text-faint">{tool.description}</span>
            )}
          </span>
        </button>
        {!tool.available && <Chip tone="muted">unavailable</Chip>}
        <AnnotationChips annotations={tool.annotations} />
        <Chip tone="muted" mono>
          {tool.params.length} param{tool.params.length === 1 ? "" : "s"}
        </Chip>
        <CopyButton text={tool.qualifiedName} />
      </div>

      {open && (
        <div className="space-y-2.5 border-t border-line-soft px-3 py-2.5">
          {tool.title && tool.title !== tool.name && (
            <p className="text-xs font-medium text-primary">{tool.title}</p>
          )}
          {tool.description && (
            <p className="whitespace-pre-wrap text-xs leading-relaxed text-secondary">
              {tool.description}
            </p>
          )}
          <ParamsTable params={tool.params} />
          <div>
            <button
              onClick={() => setShowSchema((v) => !v)}
              className="inline-flex items-center gap-1 text-2xs font-medium text-muted transition-colors hover:text-secondary [&_svg]:size-3"
            >
              <Code2 />
              {showSchema ? "Hide raw schema" : "Raw schema"}
            </button>
            {showSchema && (
              <pre className="mt-1.5 max-h-72 overflow-auto rounded-md border border-line-soft bg-inset px-2.5 py-2 cm-mono !text-2xs leading-relaxed text-secondary">
                {JSON.stringify(
                  tool.outputSchema
                    ? { input: tool.inputSchema, output: tool.outputSchema }
                    : tool.inputSchema,
                  null,
                  2,
                )}
              </pre>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The server's own behaviour hints. Only the ones that change how much you
 * should trust a call are shown: read-only (safe), destructive (not), and
 * open-world (reaches outside this machine). Absent hints say nothing — the
 * spec's defaults are the pessimistic ones, so no chip is not a green light.
 */
function AnnotationChips({ annotations }: { annotations?: McpToolAnnotations }) {
  if (!annotations) return null;
  return (
    <>
      {annotations.readOnlyHint === true && <Chip tone="success">read-only</Chip>}
      {annotations.readOnlyHint !== true && annotations.destructiveHint === true && (
        <Chip tone="danger">destructive</Chip>
      )}
      {annotations.openWorldHint === true && <Chip tone="info">open-world</Chip>}
    </>
  );
}

function SectionHeading({ icon, label, count }: { icon: ReactNode; label: string; count: number }) {
  return (
    <div className="flex items-center gap-1.5 px-0.5 pt-2 text-2xs font-semibold uppercase tracking-[0.09em] text-faint [&_svg]:size-3">
      {icon}
      <span>{label}</span>
      <span className="tabular-nums">· {count}</span>
    </div>
  );
}

/** What the server said about itself in the handshake. */
function ServerIdentityPanel({ intro }: { intro: McpServerIntrospection }) {
  const [showAll, setShowAll] = useState(false);
  const long = (intro.instructions?.length ?? 0) > 400;
  return (
    <div className="space-y-2 rounded-md border border-line bg-panel-2/40 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <Info className="size-3.5 text-muted" />
        {intro.serverInfo ? (
          <span className="cm-mono !text-xs text-primary">
            {intro.serverInfo.title ?? intro.serverInfo.name}
            <span className="text-faint"> v{intro.serverInfo.version}</span>
          </span>
        ) : (
          <span className="text-xs text-faint">Server sent no identity.</span>
        )}
        <span className="flex-1" />
        {intro.capabilities.map((c) => (
          <Chip key={c} tone="muted" mono>
            {c}
          </Chip>
        ))}
      </div>
      {intro.instructions && (
        <div>
          <p className="text-2xs font-semibold uppercase tracking-[0.08em] text-faint">
            Instructions injected into every session
          </p>
          <p
            className={cn(
              "mt-1 whitespace-pre-wrap text-xs leading-relaxed text-secondary",
              long && !showAll && "line-clamp-6",
            )}
          >
            {intro.instructions}
          </p>
          {long && (
            <Button
              variant="link"
              size="sm"
              className="-ml-1 mt-0.5 !text-2xs"
              onClick={() => setShowAll((v) => !v)}
            >
              {showAll ? "Show less" : "Show all"}
            </Button>
          )}
        </div>
      )}
      {intro.warnings?.map((w) => (
        <p key={w} className="break-words text-2xs text-warn">
          {w}
        </p>
      ))}
      {intro.truncated && (
        <p className="text-2xs text-faint">
          Some listings were cut at their first page — the server has more than shown.
        </p>
      )}
    </div>
  );
}

/** Resources, templates and prompts — compact rows, nothing to expand. */
function SurfaceRow({
  icon,
  title,
  subtitle,
  meta,
}: {
  icon: ReactNode;
  title: string;
  subtitle?: string;
  meta?: ReactNode;
}) {
  return (
    <div className="flex items-start gap-2 rounded-md border border-line bg-panel-2/40 px-3 py-2 [&>svg]:mt-0.5 [&>svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:text-muted">
      {icon}
      <span className="min-w-0 flex-1">
        <span className="block break-all cm-mono !text-xs font-medium text-primary">{title}</span>
        {subtitle && <span className="mt-0.5 block text-2xs leading-snug text-faint">{subtitle}</span>}
      </span>
      {meta}
    </div>
  );
}

function ServerSurface({ intro }: { intro: McpServerIntrospection }) {
  return (
    <>
      {intro.resources.length > 0 && (
        <>
          <SectionHeading icon={<FileText />} label="Resources" count={intro.resources.length} />
          {intro.resources.map((r) => (
            <SurfaceRow
              key={r.uri}
              icon={<FileText />}
              title={r.uri}
              subtitle={[r.title ?? r.name, r.description].filter(Boolean).join(" — ")}
              meta={r.mimeType ? <Chip tone="muted" mono>{r.mimeType}</Chip> : undefined}
            />
          ))}
        </>
      )}
      {intro.resourceTemplates.length > 0 && (
        <>
          <SectionHeading
            icon={<FileText />}
            label="Resource templates"
            count={intro.resourceTemplates.length}
          />
          {intro.resourceTemplates.map((r) => (
            <SurfaceRow
              key={r.uriTemplate}
              icon={<FileText />}
              title={r.uriTemplate}
              subtitle={[r.title ?? r.name, r.description].filter(Boolean).join(" — ")}
              meta={r.mimeType ? <Chip tone="muted" mono>{r.mimeType}</Chip> : undefined}
            />
          ))}
        </>
      )}
      {intro.prompts.length > 0 && (
        <>
          <SectionHeading icon={<MessageSquareText />} label="Prompts" count={intro.prompts.length} />
          {intro.prompts.map((p) => (
            <SurfaceRow
              key={p.name}
              icon={<MessageSquareText />}
              title={p.title ?? p.name}
              subtitle={[
                p.description,
                p.arguments.length
                  ? `args: ${p.arguments.map((a) => (a.required ? a.name : `${a.name}?`)).join(", ")}`
                  : undefined,
              ]
                .filter(Boolean)
                .join(" — ")}
            />
          ))}
        </>
      )}
    </>
  );
}

/**
 * A server with no tools but with resources or prompts is a WORKING server —
 * it used to land on "This server exposes no tools.", indistinguishable from
 * one that registered nothing.
 */
function hasNonToolSurface(server: McpServerCatalogEntry): boolean {
  const i = server.introspection;
  return !!i && (i.resources.length + i.resourceTemplates.length + i.prompts.length > 0 || !!i.instructions);
}

/** "3 tools · 2 resources · 1 prompt" — every family that is non-empty. */
function surfaceSummary(server: McpServerCatalogEntry): string {
  const n = (count: number, one: string) => (count ? `${count} ${one}${count === 1 ? "" : "s"}` : "");
  const intro = server.introspection;
  const parts = [
    `${server.tools.length} tool${server.tools.length === 1 ? "" : "s"}`,
    n((intro?.resources.length ?? 0) + (intro?.resourceTemplates.length ?? 0), "resource"),
    n(intro?.prompts.length ?? 0, "prompt"),
  ].filter(Boolean);
  return parts.join(" · ");
}

/* ------------------------------------------------------------- server list */

function ServerButton({
  projectId,
  server,
  active,
  scope,
  runtime,
  onSelect,
}: {
  projectId: string;
  server: McpServerCatalogEntry;
  active: boolean;
  scope: McpEnablementScope;
  runtime?: McpRuntimeScope;
  onSelect: () => void;
}) {
  const meta = STATUS_META[server.status];
  const off = !server.enablement.effective;
  return (
    // A row, not one big button: the switch on the right is itself a control, and
    // a button inside a button is invalid markup that keyboard users can't reach.
    <div
      className={cn(
        "flex w-full items-center gap-2 rounded-md border px-2.5 py-2 transition-colors",
        active ? "border-accent-line bg-accent-ghost" : "border-transparent hover:bg-hover",
      )}
    >
      <button
        onClick={onSelect}
        className={cn("flex min-w-0 flex-1 items-center gap-2 text-left", off && "opacity-60")}
      >
        <StatusDot tone={meta.tone} size={7} />
        <span className="min-w-0 flex-1">
          <span
            className={cn(
              "block truncate cm-mono !text-xs font-medium",
              active ? "text-accent-hi" : "text-primary",
            )}
          >
            {server.name}
          </span>
          <span className="block truncate text-2xs text-faint">
            {server.status === "ok"
              ? surfaceSummary(server)
              : server.status === "disabled"
                ? sourceLabel(server)
                : meta.label}
          </span>
        </span>
      </button>
      <ServerToggle projectId={projectId} server={server} scope={scope} runtime={runtime} compact />
    </div>
  );
}

function ServerGroup({
  projectId,
  label,
  icon,
  servers,
  selected,
  scope,
  runtime,
  onSelect,
}: {
  projectId: string;
  label: string;
  icon: ReactNode;
  servers: McpServerCatalogEntry[];
  selected: string | null;
  scope: McpEnablementScope;
  runtime?: McpRuntimeScope;
  onSelect: (name: string) => void;
}) {
  if (servers.length === 0) return null;
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5 px-1 pt-1 text-2xs font-semibold uppercase tracking-[0.09em] text-faint [&_svg]:size-3">
        {icon}
        {label}
      </div>
      {servers.map((s) => (
        <ServerButton
          key={s.name}
          projectId={projectId}
          server={s}
          active={selected === s.name}
          scope={scope}
          runtime={runtime}
          onSelect={() => onSelect(s.name)}
        />
      ))}
    </div>
  );
}

/* --------------------------------------------------------------------- page */

export function McpCatalogView() {
  const compact = useLayoutMode() === "sm";
  // Consulted only when compact. You arrive on the list, because arriving on
  // the first server hides the fact that there are others.
  const onServer = useView((s) => s.pageDetail);
  const setOnServer = useView((s) => s.setPageDetail);
  const project = useProjects((s) => s.projects.find((p) => p.id === s.activeProjectId) ?? null);
  const projectId = project?.id ?? null;
  const { catalog, loading, error } = useProjectMcp(projectId);

  const [selected, setSelected] = useState<string | null>(null);
  // Project-scoped by default: this page is about one project, and a decision
  // that belongs to the repo should be the one you make without thinking. App
  // scope is the deliberate step, because it silently changes every project.
  const [scope, setScope] = useState<McpEnablementScope>("project");
  // Which runtime the two runtime scopes write against. Held even while another
  // scope is selected, so switching to "Provider" and back does not lose the
  // model you picked.
  const harnesses = useHarnesses((s) => s.harnesses);
  // The first registered provider once the list lands; there is no default
  // provider to start on (#426).
  const [harness, setHarness] = useState<string>("");
  useEffect(() => {
    if (!harness && harnesses[0]) setHarness(harnesses[0].kind);
  }, [harness, harnesses]);
  const [model, setModel] = useState<string>("");
  const [harnessModels, setHarnessModels] = useState<ModelOption[]>([]);

  // Only the runtime scopes carry a runtime; the project and app views ask for
  // the surface with no runtime pin applied, which is what they are about.
  const runtime = useMemo<McpRuntimeScope | undefined>(
    () =>
      scope === "harness"
        ? { harness }
        : scope === "model"
          ? { harness, ...(model ? { model } : {}) }
          : undefined,
    [scope, harness, model],
  );

  // The chosen provider's models, for the model picker. Fetched rather than read
  // from the composer's store because that one only holds the ACTIVE provider's
  // list, and this picker is routinely pointed at a different one.
  useEffect(() => {
    if (scope !== "model") return;
    let live = true;
    void api.models
      .list(harness as HarnessKind)
      .then((m) => {
        if (!live) return;
        setHarnessModels(m);
        // Default to the provider's first model rather than leaving the pin
        // unwritable: a `model` scope with no model is a scope that can only
        // error when you click it.
        setModel((cur) => (cur && m.some((o) => o.value === cur) ? cur : (m[0]?.value ?? "")));
      })
      .catch(() => {
        if (live) setHarnessModels([]);
      });
    return () => {
      live = false;
    };
  }, [scope, harness]);

  const load = useCallback(
    (fresh?: boolean) => {
      if (projectId) void useMcp.getState().load(projectId, { ...(fresh ? { fresh } : {}), ...runtime });
    },
    [projectId, runtime],
  );

  // Fetch when the page is shown, and again when the active project changes under it.
  useEffect(() => {
    load();
  }, [load]);
  // Every reconnect drops the catalogs, and this page can be up when it does.
  // Not after an error, which would ask again for as long as it kept failing.
  const dropped = !catalog && !loading && !error;
  useEffect(() => {
    if (dropped) load();
  }, [dropped, load]);

  const servers = catalog?.servers ?? [];
  const custom = useMemo(() => servers.filter((s) => s.kind === "custom"), [servers]);
  const bundled = useMemo(() => servers.filter((s) => s.kind === "bundled"), [servers]);
  const plugin = useMemo(() => servers.filter((s) => s.kind === "plugin"), [servers]);
  const external = useMemo(() => servers.filter((s) => s.kind === "external"), [servers]);

  // Keep a valid selection: default to the first server; clear if it vanished.
  useEffect(() => {
    if (servers.length === 0) return;
    setSelected((cur) => (cur && servers.some((s) => s.name === cur) ? cur : servers[0]!.name));
  }, [servers]);

  const activeServer = servers.find((s) => s.name === selected) ?? null;
  const toolCount = servers.reduce((n, s) => n + s.tools.length, 0);
  const offCount = servers.filter((s) => !s.enablement.effective).length;
  const select = (name: string) => {
    setSelected(name);
    setOnServer(true);
  };
  const showList = !compact || !onServer;
  // On a phone the list is a screen of its own, and nothing on it is current.
  const shownServer = compact ? null : selected;
  const showServer = !compact || onServer;

  return (
    <div className="flex min-w-0 flex-1 flex-col bg-app">
      {/* toolbar — same 48px band as the Git and Memory views */}
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line bg-surface px-3">
        {showList ? (
          <>
            <Blocks className="size-4 shrink-0 text-accent" />
            <h1 className="shrink-0 text-base font-semibold text-primary">MCP tools</h1>
            <span className="hidden min-w-0 truncate text-xs text-faint md:block">
              {project ? `Every MCP endpoint available in ${project.name}` : "No project selected"}
            </span>
          </>
        ) : (
          <>
            <IconButton tip="All servers" onClick={() => setOnServer(false)}>
              <ArrowLeft />
            </IconButton>
            <h1 className="min-w-0 truncate cm-mono !text-base font-semibold text-primary">
              {activeServer?.name ?? "MCP tools"}
            </h1>
          </>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {showList && (
            <span className="text-xs tabular-nums text-muted">
              {loading && servers.length === 0
                ? "Loading…"
                : `${servers.length} server${servers.length === 1 ? "" : "s"} · ${toolCount} tool${
                    toolCount === 1 ? "" : "s"
                  }${offCount ? ` · ${offCount} off` : ""}`}
            </span>
          )}
          <IconButton tip="Refresh" disabled={loading || !projectId} onClick={() => load(true)}>
            {loading ? <Spinner size={12} /> : <RefreshCw />}
          </IconButton>
        </div>
      </div>
      {error && (
        <div className="shrink-0 px-3 pt-3">
          <InlineError message={error} />
        </div>
      )}

      {!projectId ? (
        <div className="m-3 rounded-md border border-dashed border-line px-3 py-10 text-center">
          <Blocks className="mx-auto mb-1.5 size-5 text-faint" />
          <p className="text-sm text-muted">No active project.</p>
          <p className="mt-0.5 text-xs text-faint">Pick a project to see its MCP tools.</p>
        </div>
      ) : loading && servers.length === 0 ? (
        <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted">
          <Spinner size={14} /> Probing MCP servers…
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          {/* left — server list */}
          {showList && (
          <ScrollArea
            className={cn("space-y-2 p-2", compact ? "min-w-0 flex-1" : "w-64 shrink-0 border-r border-line")}
          >
            <McpScopePicker
              scope={scope}
              onScope={setScope}
              harness={harness}
              onHarness={setHarness}
              model={model}
              onModel={setModel}
              models={harnessModels}
            />
            <ServerGroup
              projectId={projectId}
              label="Custom"
              icon={<Cpu />}
              servers={custom}
              selected={shownServer}
              scope={scope}
              runtime={runtime}
              onSelect={select}
            />
            <ServerGroup
              projectId={projectId}
              label="Bundled"
              icon={<Globe />}
              servers={bundled}
              selected={shownServer}
              scope={scope}
              runtime={runtime}
              onSelect={select}
            />
            {/* Only when a plugin contributes one: most installs have none, and
                an empty "Plugins" heading would read as something missing. */}
            {plugin.length > 0 && (
              <ServerGroup
                projectId={projectId}
                label="Plugins"
                icon={<Puzzle />}
                servers={plugin}
                selected={shownServer}
                scope={scope}
                runtime={runtime}
                onSelect={select}
              />
            )}
            <ServerGroup
              projectId={projectId}
              label="External"
              icon={<Boxes />}
              servers={external}
              selected={shownServer}
              scope={scope}
              runtime={runtime}
              onSelect={select}
            />
            {external.length === 0 && (
              // The catalog is where you come to check whether a server is wired
              // up, so it's also where you find out how to wire one up. Both
              // supported paths write the same `.dispatch/project.yaml`.
              <div className="space-y-1 px-1 pt-1">
                <p className="text-2xs leading-snug text-faint">
                  No external MCP servers configured for this project.
                </p>
                <p className="text-2xs leading-snug text-faint">
                  Add one from a terminal at the repo root:
                </p>
                <code className="block break-all rounded-md border border-line-soft bg-inset px-1.5 py-1 cm-mono !text-2xs leading-snug text-secondary">
                  dispatch mcp add &lt;name&gt; -- &lt;command&gt;
                </code>
                <p className="text-2xs leading-snug text-faint">
                  …or just ask an agent in this project to add it.
                </p>
              </div>
            )}
          </ScrollArea>
          )}

          {/* right — the selected server's enablement, then its tools */}
          {showServer && (
          <ScrollArea className="min-w-0 flex-1 space-y-2 p-3">
            {!activeServer ? (
              <div className="pt-16 text-center text-sm text-muted">Select a server.</div>
            ) : (
              <EnablementPanel
                  projectId={projectId}
                  server={activeServer}
                  scope={scope}
                  runtime={runtime}
                />
            )}
            {!activeServer ? null : activeServer.status === "disabled" ? (
              <div className="rounded-md border border-dashed border-line px-3 py-8 text-center">
                <PowerOff className="mx-auto mb-1.5 size-5 text-faint" />
                <p className="text-sm text-muted">“{activeServer.name}” is switched off.</p>
                <p className="mx-auto mt-1 max-w-md text-xs text-faint">
                  It isn’t started for any session here, so its tools cost no context and
                  weren’t listed. Switch it on to see them.
                </p>
              </div>
            ) : activeServer.status === "error" ? (
              <div className="rounded-md border border-danger/30 bg-danger-ghost px-3 py-8 text-center">
                <CircleSlash className="mx-auto mb-1.5 size-5 text-danger" />
                <p className="text-sm text-danger">Could not connect to “{activeServer.name}”.</p>
                {activeServer.error && (
                  <p className="mx-auto mt-1 max-w-md break-words text-xs text-muted">
                    {activeServer.error}
                  </p>
                )}
              </div>
            ) : activeServer.tools.length === 0 && !hasNonToolSurface(activeServer) ? (
              <div className="pt-16 text-center text-sm text-muted">
                {activeServer.status === "unconfigured"
                  ? "This server has no transport configured."
                  : "This server exposes no tools."}
              </div>
            ) : (
              <div className="space-y-2 pr-0.5">
                {activeServer.transport && (
                  <div className="flex flex-wrap items-center gap-1.5 pb-0.5">
                    <Chip tone="info" mono>
                      {activeServer.transport.type}
                    </Chip>
                    {activeServer.transport.command && (
                      <span className="cm-mono !text-2xs text-faint">
                        {activeServer.transport.command}
                        {activeServer.transport.args?.length
                          ? ` ${activeServer.transport.args.join(" ")}`
                          : ""}
                      </span>
                    )}
                    {activeServer.transport.url && (
                      <span className="cm-mono !text-2xs text-faint">
                        {activeServer.transport.url}
                      </span>
                    )}
                  </div>
                )}
                {activeServer.introspection && (
                  <ServerIdentityPanel intro={activeServer.introspection} />
                )}
                {activeServer.introspection && activeServer.tools.length > 0 && (
                  <SectionHeading icon={<Wrench />} label="Tools" count={activeServer.tools.length} />
                )}
                {activeServer.tools.map((t) => (
                  <EndpointCard key={t.qualifiedName} tool={t} />
                ))}
                {activeServer.introspection && <ServerSurface intro={activeServer.introspection} />}
              </div>
            )}
          </ScrollArea>
          )}
        </div>
      )}
    </div>
  );
}
