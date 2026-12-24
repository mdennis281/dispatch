/**
 * Settings → Server log. The same `<dataDir>/server.log` that `dispatch logs`
 * reads, with the same filters, a live tail and the runtime level, for the
 * person who isn't at a terminal (or is on a phone).
 *
 * Newest FIRST, unlike the CLI. A terminal reads top to bottom and keeps the
 * prompt at the bottom; this page scrolls with the rest of Settings, so a
 * tail that appended at the bottom would put every new line one long scroll
 * away, which is the opposite of live.
 *
 * Owner only, like the route: the log holds every chat's and project's ids
 * and paths on the owner's disk.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { SlidersHorizontal } from "lucide-react";
import { LOG_LEVELS, type LogFileInfo, type LogLevel, type LogLevelState, type LogRecord } from "@dispatch/shared";
import { Button } from "../../ui/Button.js";
import { Chip } from "../../ui/Chip.js";
import { SegmentedControl } from "../../ui/SegmentedControl.js";
import { Select } from "../../ui/Select.js";
import { Spinner } from "../../ui/Spinner.js";
import { Switch } from "../../ui/Switch.js";
import { InlineError, TextInput } from "../../sidebar/Modal.js";
import { useAuth } from "../../../stores/auth.js";
import { useLogFocus } from "../../../stores/logFocus.js";
import { logsApi, type LogQuery } from "../../../lib/logsApi.js";
import {
  DEFAULT_FILTERS,
  LEVEL_TONE,
  MAX_LIMIT,
  PAGE_LIMIT,
  RAISE_FOR_OPTIONS,
  SINCE_OPTIONS,
  TAIL_MS,
  canReadLogs,
  describeLevel,
  errorSummary,
  fieldsOf,
  formatBytes,
  formatLogTime,
  mergeTail,
  rowsFromPage,
  toQuery,
  type LogFilters,
  type LogRow,
} from "./logsModel.js";

function useCanRead(): boolean {
  const enabled = useAuth((s) => s.status?.enabled === true);
  const owner = useAuth((s) => s.user?.owner === true);
  return canReadLogs(enabled, owner);
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

const LEVEL_SEGMENTS = LOG_LEVELS.map((l) => ({ value: l, label: l[0]!.toUpperCase() + l.slice(1) }));

export function LogsSection() {
  const canRead = useCanRead();
  if (!canRead) {
    return <p className="text-xs text-muted">Only the owner can read the server log.</p>;
  }
  return (
    <div className="space-y-3">
      <LevelPanel />
      <LogViewer />
    </div>
  );
}

/* ------------------------------------------------------------------ level */

function LevelPanel() {
  const [state, setState] = useState<LogLevelState | null>(null);
  const [spec, setSpec] = useState("debug");
  const [forMs, setForMs] = useState(RAISE_FOR_OPTIONS[1]!.value);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(() => {
    logsApi.level().then(
      (s) => {
        setState(s);
        setNow(Date.now());
        // A read that failed during a restart must not leave its error over fresh state.
        setError(null);
      },
      (e) => setError(message(e)),
    );
  }, []);

  // Re-read now and then: an override lapses on its own, and the CLI can raise
  // or reset it from a terminal while this page is open.
  useEffect(() => {
    load();
    const t = setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, 30_000);
    return () => clearInterval(t);
  }, [load]);

  const apply = async (body: { spec: string | null; forMs?: number }) => {
    setBusy(true);
    setError(null);
    try {
      setState(await logsApi.setLevel(body));
      setNow(Date.now());
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  const raise = (e: FormEvent) => {
    e.preventDefault();
    if (spec.trim()) void apply({ spec: spec.trim(), forMs: Number(forMs) });
  };

  const d = state ? describeLevel(state, now) : null;
  return (
    <div className="space-y-2 rounded-lg border border-line p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-medium text-secondary">Level</div>
          <div className="text-2xs leading-snug text-faint">
            {!d ? (
              "Reading…"
            ) : d.override ? (
              <>
                Raised to <span className="cm-mono">{d.override.spec}</span> for {d.override.minutesLeft} more
                min, then back to <span className="cm-mono">{d.base}</span>.
              </>
            ) : (
              <>
                Recording <span className="cm-mono">{d.effective}</span> and up. Raise it while you chase
                something; it drops back on its own, with no restart either way.
              </>
            )}
          </div>
        </div>
        {d?.override && (
          <Button size="md" disabled={busy} onClick={() => void apply({ spec: null })}>
            Back to {d.base}
          </Button>
        )}
      </div>
      <form className="flex flex-wrap items-center gap-2" onSubmit={raise}>
        <TextInput
          mono
          value={spec}
          onChange={(e) => setSpec(e.target.value)}
          placeholder="debug, or info,exec=debug"
          aria-label="Level to raise to"
          className="min-w-0 flex-1 basis-40"
        />
        <Select options={RAISE_FOR_OPTIONS} value={forMs} onChange={setForMs} width={150} />
        <Button type="submit" variant="primary" size="md" disabled={busy || !spec.trim()}>
          Raise
        </Button>
      </form>
      <p className="text-2xs leading-snug text-faint">
        A scope takes its own level: <span className="cm-mono">exec</span> is every git and gh spawn,{" "}
        <span className="cm-mono">broker</span> chat sessions, <span className="cm-mono">services</span> boot and
        shutdown, <span className="cm-mono">http</span> failed requests.
      </p>
      <InlineError message={error} />
    </div>
  );
}

/* ----------------------------------------------------------------- viewer */

function LogViewer() {
  // Opened on one request (an error toast): that filter alone, from the first
  // read, so the whole log doesn't flash past before the one line asked for.
  const focus = useLogFocus((s) => s.reqId);
  const [filters, setFilters] = useState<LogFilters>({ ...DEFAULT_FILTERS, req: focus ?? "" });
  /** Opened on one request, and its line not brought into view yet. */
  const landing = useRef(false);
  const topRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focus) return;
    setFilters({ ...DEFAULT_FILTERS, req: focus });
    landing.current = true;
    useLogFocus.getState().taken();
  }, [focus]);
  const [more, setMore] = useState(false);
  const [limit, setLimit] = useState(PAGE_LIMIT);
  const [live, setLive] = useState(true);
  const [rows, setRows] = useState<LogRow[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [dataDir, setDataDir] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** Bumped by every first page, so the tail restarts from THAT page's cursor. */
  const [epoch, setEpoch] = useState(0);
  // On a phone the level panel and the filters fill the screen, so the line a
  // tap asked for was below the fold. Once it is loaded, and not before: until
  // then the page is too short to scroll that far.
  useEffect(() => {
    if (epoch === 0 || !landing.current) return;
    landing.current = false;
    topRef.current?.scrollIntoView({ block: "start" });
  }, [epoch]);

  const idRef = useRef(0);
  const nextId = useCallback(() => ++idRef.current, []);
  // Refs, not state: the tail advances the cursor every tick, and a state
  // change there would restart the very effect that is polling.
  const cursorRef = useRef<string | null>(null);
  const queryRef = useRef<LogQuery>({});

  // Typing in a text filter waits for a pause; a level or time click is
  // immediate. Debounced as ONE string: an object built per render would be a
  // new value every render, re-arm the timer forever and refetch every 300ms.
  const typed = useDebounced(JSON.stringify([filters.q, filters.scope, filters.chat, filters.project, filters.req]), 300);
  const { level, since } = filters;
  const query = useMemo(() => {
    const [q = "", scope = "", chat = "", project = "", req = ""] = JSON.parse(typed) as string[];
    return toQuery({ level, since, q, scope, chat, project, req }, limit);
  }, [level, since, typed, limit]);

  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    logsApi.page(query, ac.signal).then(
      (page) => {
        if (ac.signal.aborted) return;
        setRows(rowsFromPage(page.records, nextId));
        setTruncated(page.truncated);
        setDataDir(page.dataDir);
        setError(null);
        cursorRef.current = page.cursor;
        queryRef.current = query;
        setEpoch((n) => n + 1);
        setLoading(false);
      },
      (e) => {
        if (ac.signal.aborted) return;
        setError(message(e));
        setLoading(false);
      },
    );
    return () => ac.abort();
  }, [query, nextId]);

  useEffect(() => {
    if (!live || epoch === 0) return;
    const ac = new AbortController();
    let inflight = false;
    const tick = async () => {
      // A hidden tab polls nothing; the cursor holds its place, so the next
      // visible tick catches up on everything appended meanwhile.
      const at = cursorRef.current;
      if (inflight || !at || document.visibilityState !== "visible") return;
      inflight = true;
      try {
        const tail = await logsApi.tail(at, queryRef.current, ac.signal);
        if (ac.signal.aborted) return;
        cursorRef.current = tail.cursor;
        if (tail.records.length) setRows((r) => mergeTail(r, tail.records, nextId));
        setError(null);
      } catch (e) {
        if (!ac.signal.aborted) setError(message(e));
      } finally {
        inflight = false;
      }
    };
    const t = setInterval(() => void tick(), TAIL_MS);
    return () => {
      ac.abort();
      clearInterval(t);
    };
  }, [live, epoch, nextId]);

  const set = <K extends keyof LogFilters>(k: K, v: LogFilters[K]) => setFilters((f) => ({ ...f, [k]: v }));
  const narrowed = filters.scope || filters.chat || filters.project || filters.req;

  return (
    <div ref={topRef} className="space-y-2">
      {/* Sticky so the filters stay in reach on a long list; the page scrolls, not the list. */}
      <div className="sticky top-0 z-10 -mx-1 space-y-2 bg-app px-1 py-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl<LogLevel>
            segments={LEVEL_SEGMENTS}
            value={filters.level}
            onChange={(v) => set("level", v)}
          />
          <Select options={SINCE_OPTIONS} value={filters.since} onChange={(v) => set("since", v)} width={150} />
          <Button
            variant="toggle"
            size="md"
            aria-pressed={more || Boolean(narrowed)}
            leftIcon={<SlidersHorizontal />}
            onClick={() => setMore((m) => !m)}
          >
            Filters
          </Button>
          <div className="ml-auto">
            <Switch checked={live} onChange={setLive} label="Live" />
          </div>
        </div>
        <TextInput
          type="search"
          value={filters.q}
          onChange={(e) => set("q", e.target.value)}
          placeholder="Search messages, fields, errors…"
          aria-label="Search the log"
        />
        {(more || narrowed) && (
          <div className="flex flex-wrap gap-2">
            <TextInput
              mono
              value={filters.scope}
              onChange={(e) => set("scope", e.target.value)}
              placeholder="scope, e.g. exec,broker"
              aria-label="Scopes"
              className="min-w-0 flex-1 basis-full sm:basis-40"
            />
            <TextInput
              mono
              value={filters.chat}
              onChange={(e) => set("chat", e.target.value)}
              placeholder="chat id"
              aria-label="Chat id"
              className="min-w-0 flex-1 basis-full sm:basis-40"
            />
            <TextInput
              mono
              value={filters.project}
              onChange={(e) => set("project", e.target.value)}
              placeholder="project id"
              aria-label="Project id"
              className="min-w-0 flex-1 basis-full sm:basis-40"
            />
            <TextInput
              mono
              value={filters.req}
              onChange={(e) => set("req", e.target.value)}
              placeholder="request id, from an error"
              aria-label="Request id"
              className="min-w-0 flex-1 basis-full sm:basis-40"
            />
          </div>
        )}
      </div>

      <InlineError message={error} />

      {loading && rows.length === 0 ? (
        <div className="flex items-center gap-2 py-6 text-xs text-muted">
          <Spinner /> Reading the log…
        </div>
      ) : rows.length === 0 ? (
        <p className="rounded-lg border border-line px-3 py-6 text-center text-xs text-muted">
          Nothing in the log matches{live ? " yet. New records appear here as they are written." : "."}
        </p>
      ) : (
        <ol className="divide-y divide-line-soft overflow-hidden rounded-lg border border-line">
          {rows.map((row) => (
            <LogRowView key={row.id} record={row.record} />
          ))}
        </ol>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-faint">
        <span>
          {rows.length.toLocaleString()} record{rows.length === 1 ? "" : "s"}
          {truncated ? `, the newest of more matches` : ""}
          {live ? ", live" : ""}
        </span>
        {truncated && limit < MAX_LIMIT && (
          <Button size="sm" variant="subtle" onClick={() => setLimit(MAX_LIMIT)}>
            Show up to {MAX_LIMIT.toLocaleString()}
          </Button>
        )}
      </div>
      <LogFiles dataDir={dataDir} />
    </div>
  );
}

/** One record: the line, then the whole thing on a tap. `<details>` because it needs no state per row. */
export function LogRowView({ record, now = new Date() }: { record: LogRecord; now?: Date }) {
  const fields = fieldsOf(record);
  const err = errorSummary(record.err);
  const { err: rawErr, ...rest } = record;
  const stack = rawErr?.stack;
  return (
    <li>
      <details>
        <summary className="flex cursor-pointer list-none flex-wrap items-baseline gap-x-2 gap-y-0.5 px-2.5 py-1.5 hover:bg-hover [&::-webkit-details-marker]:hidden">
          <span className="cm-mono shrink-0 text-faint">{formatLogTime(record.time, now)}</span>
          <Chip tone={LEVEL_TONE[record.level] ?? "neutral"} mono className="shrink-0 uppercase">
            {record.level}
          </Chip>
          <span className="cm-mono shrink-0 text-muted">{record.scope}</span>
          <span className="min-w-0 basis-full break-words text-xs text-primary sm:flex-1 sm:basis-auto">
            {record.msg}
          </span>
          {err && <span className="cm-mono min-w-0 basis-full break-words text-danger">{err}</span>}
          {fields.length > 0 && (
            <span className="cm-mono min-w-0 basis-full break-all text-faint">
              {fields.map(([k, v]) => `${k}=${v}`).join("  ")}
            </span>
          )}
        </summary>
        <div className="space-y-1.5 border-t border-line-soft bg-inset/40 px-2.5 py-2">
          <pre className="cm-mono whitespace-pre-wrap break-all text-secondary">
            {JSON.stringify(rawErr ? { ...rest, err: { ...rawErr, stack: undefined } } : rest, null, 2)}
          </pre>
          {stack && <pre className="cm-mono whitespace-pre-wrap break-all text-muted">{stack}</pre>}
        </div>
      </details>
    </li>
  );
}

/** Where this came from, so "which instance am I looking at" has an answer on the page itself. */
function LogFiles({ dataDir }: { dataDir?: string }) {
  const [files, setFiles] = useState<LogFileInfo[] | null>(null);
  useEffect(() => {
    logsApi.files().then(setFiles, () => setFiles(null));
  }, []);
  if (!dataDir) return null;
  return (
    <p className="text-2xs leading-snug text-faint">
      From <span className="cm-mono break-all">{dataDir}</span>
      {files?.length ? (
        <>
          {": "}
          {files.map((f) => `${f.name} ${formatBytes(f.bytes)}`).join(" · ")}
        </>
      ) : null}
      . From a shell, <span className="cm-mono">dispatch logs --help</span> reads the same files, server up or down.
    </p>
  );
}
