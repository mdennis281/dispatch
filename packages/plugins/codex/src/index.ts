/**
 * The Codex harness.
 *
 * Owns everything runtime-specific about driving `codex app-server`: finding
 * the binary, the shared connection, the model catalogue, account rate limits,
 * and session creation. The broker sees only {@link Harness}.
 *
 * MODELS AND LIMITS ARE FIRST-CLASS HERE, not bolted on. Codex reports both
 * over the same connection that runs sessions, which is strictly better than
 * the Claude side: the model list is auth-aware with per-model effort support,
 * and rate limits arrive as live percentages with exact reset timestamps rather
 * than an English sentence at the moment of failure.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  limitWindowTitle,
  ResetSpendOutcomeSchema,
  type ResetSpendOutcome,
  type Effort,
  type ModelOption,
  type RuntimeLoginStatus,
} from "@dispatch/shared";
import type {
  Harness,
  HarnessAccount,
  HarnessCapabilities,
  HarnessLimits,
  HarnessLimitReadOpts,
  HarnessLoginFlow,
  HarnessRuntimeInfo,
  HarnessSession,
  HarnessSessionSpec,
  HarnessTextRequest,
} from "@dispatch/shared";
import { codexHome, codexRuntime } from "./runtime.js";
import { acquireCodexConnection, disposeSharedCodexConnection, type CodexConnection } from "./rpc.js";

// What `CodexHarnessOpts.acquire` replaces, for a caller that only wants another process under it.
export { acquireCodexConnection, type CodexProcess } from "./rpc.js";
import { CodexSession } from "./session.js";
import { startCodexLogin } from "./login-flow.js";
import { CODEX_PROVIDER } from "./descriptor.js";
import { probeCodexLogin } from "./login.js";

const CACHE_TTL_MS = 5 * 60 * 1000;
/** Cap on catalogue/limit probes so a wedged app server can't pin a request. */
const PROBE_TIMEOUT_MS = 25_000;

/** Codex's capability profile. See {@link HarnessCapabilities} for each field. */
export const CODEX_CAPABILITIES: HarnessCapabilities = {
  // Codex asks about commands, file changes and permission escalations — not
  // about every individual tool the way `canUseTool` does.
  toolPermissions: false,
  questions: true,
  // Codex has multi-agent collaboration, but not Dispatch-authored agent
  // definitions with their own prompt/model/effort.
  subagents: false,
  skills: true,
  compaction: true,
  fork: true,
  usageLimits: true,
  liveModelSwitch: true,
  // Its own trigger reads contextTokenLimit, fixed at spawn.
  nativeContextLimit: true,
  livePermissionSwitch: true,
  efforts: ["low", "medium", "high", "xhigh", "max"],
  // No host-side pre-tool callback; see CodexSession's module header for what
  // the workflow guard degrades to.
  preToolGuard: false,
  // `codexToolCall` builds the qualified name for every mapped item, so a
  // denylist entry matches — the weakness here is WHEN (on sighting, see
  // `preToolGuard`), not what the tool is called.
  guardsMcpToolNames: true,
  // Codex only reaches MCP servers over stdio or streamable HTTP, so Dispatch's
  // own tools are served from services/mcp/manager-http.ts rather than passed
  // in-process the way the Agent SDK accepts them.
  managerTransport: "http",
};

export interface CodexHarnessOpts {
  /** Injectable runtime resolution (tests). */
  runtime?: HarnessRuntimeInfo;
  /** Injectable connection factory (tests). */
  acquire?: typeof acquireCodexConnection;
  genId?: () => string;
  now?: () => number;
  /** Extra thread config merged into every `thread/start`. */
  threadConfig?: Record<string, unknown>;
  onStderr?: (line: string) => void;
}

export class CodexHarness implements Harness {
  readonly kind = "codex" as const;
  readonly capabilities = CODEX_CAPABILITIES;

  private readonly opts: CodexHarnessOpts;
  private readonly acquire: typeof acquireCodexConnection;
  private readonly genId: () => string;
  private readonly now: () => number;

  /** Keyed by account (see `accountKey`) — a plan decides which models a login gets. */
  private modelCache = new Map<string, { at: number; models: ModelOption[] }>();
  private modelProbe = new Map<string, Promise<ModelOption[] | null>>();
  /** Per account: every window `models_cache.json` has ever shown us. */
  private windowCache = new Map<string, Record<string, number>>();
  /** Per-model effort support, learned from the catalogue. */
  private efforts = new Map<string, string[]>();
  /** Keyed by account: limits belong to a login, not to the provider. */
  private limitsCache = new Map<string, HarnessLimits | null>();
  /** Who wants pushed limit snapshots (the limit history's sampler). */
  private limitListeners = new Set<
    (subscriptionId: string | undefined, limits: HarnessLimits) => void
  >();

  constructor(opts: CodexHarnessOpts = {}) {
    this.opts = opts;
    this.acquire = opts.acquire ?? acquireCodexConnection;
    this.genId = opts.genId ?? (() => Math.random().toString(36).slice(2, 11));
    this.now = opts.now ?? (() => Date.now());
  }

  probeLogin(exe: string, env: Readonly<Record<string, string | undefined>>): Promise<RuntimeLoginStatus> {
    return probeCodexLogin(exe, env);
  }

  startLogin(exe: string, env: Readonly<Record<string, string | undefined>>): HarnessLoginFlow {
    return startCodexLogin(exe, env);
  }

  /**
   * Release every account's app-server. The host's registry used to reach in
   * and do this by name; now it only knows to call `dispose` on whatever
   * harness is going away — a shutdown, or this plugin switched off.
   */
  async dispose(): Promise<void> {
    disposeSharedCodexConnection();
  }

  runtime(): HarnessRuntimeInfo {
    return this.opts.runtime ?? codexRuntime();
  }

  /** Borrow the shared connection for an account, or throw when Codex isn't installed. */
  private connect(account?: HarnessAccount): { conn: CodexConnection; release: () => void } {
    const rt = this.runtime();
    if (!rt.available || !rt.path) {
      throw new Error(
        "Codex is not installed. Install the Codex CLI, or set DISPATCH_CODEX_PATH to its binary.",
      );
    }
    return this.acquire({
      exePath: rt.path,
      onStderr: this.opts.onStderr,
      ...(account && Object.keys(account.env).length ? { env: account.env } : {}),
    });
  }

  /** Reject once `ms` elapses so an unresponsive runtime can't pin a request. */
  private withTimeout<T>(p: Promise<T>, ms = PROBE_TIMEOUT_MS): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("codex probe timed out")), ms);
      (timer as unknown as { unref?: () => void }).unref?.();
      p.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }

  async listModels(
    opts: { refresh?: boolean; account?: HarnessAccount } = {},
  ): Promise<ModelOption[]> {
    const key = accountKey(opts.account);
    const hit = this.modelCache.get(key);
    if (!opts.refresh && hit && this.now() - hit.at < CACHE_TTL_MS) return hit.models;
    let probe = this.modelProbe.get(key);
    if (!probe) {
      probe = this.probeModels(opts.account).finally(() => this.modelProbe.delete(key));
      this.modelProbe.set(key, probe);
    }
    const models = await probe;
    // Never throw: a picker with a stale list beats a picker that errored.
    if (!models) return this.modelCache.get(key)?.models ?? CODEX_PROVIDER.fallbackModels;
    this.modelCache.set(key, { at: this.now(), models });
    return models;
  }

  private async probeModels(account?: HarnessAccount): Promise<ModelOption[] | null> {
    let held: { conn: CodexConnection; release: () => void } | undefined;
    try {
      held = this.connect(account);
      const res = await this.withTimeout(
        held.conn.call<{ data?: CodexModel[] }>("model/list", { limit: 100 }),
      );
      const data = res.data ?? [];
      if (!data.length) return null;
      this.efforts = new Map(
        data.map((m) => [
          m.id,
          (m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort).filter(Boolean),
        ]),
      );
      return data.filter((m) => !m.hidden).map((m) => toModelOption(m));
    } catch {
      return null;
    } finally {
      held?.release();
    }
  }

  /**
   * Codex's `model/list` has no window field (checked against the 0.162
   * protocol), but the runtime writes the full catalogue it fetched — windows
   * included — to `$CODEX_HOME/models_cache.json`. That file is the runtime's
   * own answer, per account, so read it rather than keep a table here.
   * `context_window` is what a thread is actually given; `max_context_window`
   * is only the ceiling a `model_context_window` config override may raise it to.
   */
  async contextWindows(
    opts: { account?: HarnessAccount; refresh?: boolean } = {},
  ): Promise<Record<string, number>> {
    // `model/list` is what makes the runtime re-fetch and rewrite that file.
    await this.listModels({ account: opts.account, refresh: true });
    const key = accountKey(opts.account);
    const known = this.windowCache.get(key) ?? {};
    try {
      const file = join(codexHome({ ...process.env, ...opts.account?.env }), "models_cache.json");
      const cache = JSON.parse(await readFile(file, "utf8")) as {
        models?: { slug?: unknown; context_window?: unknown }[];
      };
      for (const m of cache.models ?? []) {
        if (typeof m.slug === "string" && typeof m.context_window === "number" && m.context_window > 0)
          known[m.slug] = m.context_window;
      }
    } catch {
      // No cache yet (the runtime hasn't fetched one) — unknown, not a guess.
    }
    // Merged, never replaced: every Codex on the box (the VS Code extension's,
    // the stable instance's) shares this one file and rewrites it with the
    // catalogue ITS version sees. A 0.153 writer dropped GPT-6.1-Sol three
    // minutes after 0.162 wrote it. A slug's window doesn't depend on which
    // client asked, so anything any read has seen stays known.
    this.windowCache.set(key, known);
    return { ...known };
  }

  /** Efforts a model accepts, for clamping at turn start. */
  supportedEfforts(model: string | undefined): string[] {
    if (!model) return [];
    return this.efforts.get(model) ?? [];
  }

  async readLimits(account?: HarnessAccount, opts?: HarnessLimitReadOpts): Promise<HarnessLimits | null> {
    const key = accountKey(account);
    let held: { conn: CodexConnection; release: () => void } | undefined;
    try {
      held = this.connect(account);
      const res = await this.withTimeout(
        held.conn.call<CodexRateLimitsResponse>("account/rateLimits/read", undefined),
      );
      const limits = res.rateLimits ? toHarnessLimits(res.rateLimits, res) : null;
      this.limitsCache.set(key, limits);
      return limits;
    } catch (err) {
      if (opts?.fresh) throw err;
      return this.limitsCache.get(key) ?? null;
    } finally {
      held?.release();
    }
  }

  /**
   * `account/rateLimitResetCredit/consume` (codex-cli 0.167+). No `creditId`:
   * the card's grant is a synthetic aggregate of the count, so the backend
   * picks the next credit. The key is fresh per click; a retry of the SAME
   * attempt would reuse it, but a click is never retried behind the user's back.
   */
  async spendReset(account?: HarnessAccount): Promise<ResetSpendOutcome> {
    const held = this.connect(account);
    try {
      const res = await this.withTimeout(
        held.conn.call<{ outcome?: string }>("account/rateLimitResetCredit/consume", {
          idempotencyKey: randomUUID(),
        }),
      );
      const parsed = ResetSpendOutcomeSchema.safeParse(res?.outcome);
      if (!parsed.success) throw new Error(`codex answered an unknown reset outcome: ${String(res?.outcome)}`);
      // The cached read still says "capped, N credits" — the next card read
      // must not paint that back over the reset that just happened.
      this.limitsCache.delete(accountKey(account));
      return parsed.data;
    } finally {
      held.release();
    }
  }

  async generateText(request: HarnessTextRequest): Promise<string> {
    // Provider-owned model choice is the point of this seam: TitleService does
    // not need to know that Codex has concrete ids while Claude has aliases.
    const models = await this.listModels({ account: request.account });
    const model = models.find((m) => m.hint === "fast")?.value;
    const held = this.connect(request.account);
    let threadId: string | undefined;
    let off: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const opened = await held.conn.call<{ thread?: { id?: string } }>("thread/start", {
        model,
        approvalPolicy: "never",
        sandbox: "read-only",
        // A title must not appear in the user's Codex history or inherit a
        // project's agent instructions. It is a completion, not a chat.
        ephemeral: true,
        environments: [],
        dynamicTools: [],
        // Without this every title started the user's whole set of MCP servers,
        // for no chat, and left them running after the thread was let go. Codex
        // takes it only with both instructions given, if empty.
        isolatedDynamicTools: true,
        developerInstructions: "",
        baseInstructions:
          "Return only the requested text. Do not use tools, inspect files, or explain your answer.",
      });
      threadId = opened.thread?.id;
      if (!threadId) throw new Error("codex returned a title thread with no id");

      let text = "";
      const completed = new Promise<string>((resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${Math.round((request.timeoutMs ?? 60_000) / 1000)}s`)),
          request.timeoutMs ?? 60_000,
        );
        off = held.conn.onThread(threadId!, (frame) => {
          const params = (frame.params ?? {}) as Record<string, unknown>;
          if (frame.method === "item/completed") {
            const item = params.item as Record<string, unknown> | undefined;
            if (item?.type === "agentMessage" && typeof item.text === "string") text += item.text;
          } else if (frame.method === "turn/completed") {
            const turn = params.turn as Record<string, unknown> | undefined;
            const status = String(turn?.status ?? "completed");
            if (status === "completed") resolve(text.trim());
            else {
              const error = turn?.error as { message?: unknown } | undefined;
              reject(new Error(typeof error?.message === "string" ? error.message : status));
            }
          } else if (frame.method === "error" && !params.willRetry) {
            const error = params.error as { message?: unknown } | undefined;
            reject(new Error(typeof error?.message === "string" ? error.message : "Codex error"));
          }
        });
      });

      await held.conn.call("turn/start", {
        threadId,
        input: [{ type: "text", text: request.prompt, text_elements: [] }],
        model,
        effort: "low",
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly" },
        environments: [],
      });
      return await completed;
    } finally {
      if (timer) clearTimeout(timer);
      off?.();
      if (threadId) {
        await held.conn.call("thread/unsubscribe", { threadId }).catch(() => {});
      }
      held.release();
    }
  }

  onLimits(
    listener: (subscriptionId: string | undefined, limits: HarnessLimits) => void,
  ): () => void {
    this.limitListeners.add(listener);
    return () => this.limitListeners.delete(listener);
  }

  createSession(spec: HarnessSessionSpec): HarnessSession {
    const key = accountKey(spec.account);
    const held = this.connect(spec.account);
    // Keep the account snapshot warm so a usage-limit turn end can carry an
    // exact reset time without a blocking round trip at the worst moment.
    held.conn.onGlobal((frame) => {
      if (frame.method !== "account/rateLimits/updated") return;
      const snap = (frame.params as { rateLimits?: CodexRateLimitSnapshot } | undefined)?.rateLimits;
      if (!snap) return;
      const limits = toHarnessLimits(snap);
      this.limitsCache.set(key, limits);
      for (const fn of this.limitListeners) fn(spec.account?.subscriptionId, limits);
    });
    return new CodexSession({
      spec,
      conn: held.conn,
      release: held.release,
      genId: this.genId,
      supportedEfforts: (m) => this.supportedEfforts(m),
      limitsSnapshot: () => this.limitsCache.get(key) ?? null,
      threadConfig: this.opts.threadConfig,
    });
  }
}

/** The cache key for an account: "" for the default, so both spellings share. */
function accountKey(account: HarnessAccount | undefined): string {
  return account?.env.CODEX_HOME ?? "";
}

/* ------------------------------------------------------------ projections */

interface CodexModel {
  id: string;
  model?: string;
  displayName?: string;
  description?: string;
  hidden?: boolean;
  isDefault?: boolean;
  supportedReasoningEfforts?: { reasoningEffort: string }[];
}

interface CodexRateLimitWindow {
  usedPercent?: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

interface CodexRateLimitSnapshot {
  limitId?: string | null;
  limitName?: string | null;
  primary?: CodexRateLimitWindow | null;
  secondary?: CodexRateLimitWindow | null;
  planType?: string | null;
  rateLimitReachedType?: string | null;
  spendControlReached?: boolean | null;
}

/** `account/rateLimits/read`, as far as Dispatch reads it. */
interface CodexRateLimitsResponse {
  /** The legacy single-bucket view. */
  rateLimits?: CodexRateLimitSnapshot;
  /** Every metered bucket by limit id (`codex`, `premium`, …). */
  rateLimitsByLimitId?: Record<string, CodexRateLimitSnapshot> | null;
  rateLimitResetCredits?: { availableCount?: number | null } | null;
}

/**
 * Codex `Model` → the picker's row.
 *
 * Codex has no "default" alias the way Claude Code does — it flags one row
 * `isDefault` instead — so the hint is synthesized rather than special-cased on
 * a magic id.
 */
export function toModelOption(m: CodexModel): ModelOption {
  return {
    value: m.id,
    label: m.displayName || m.id,
    hint: m.isDefault ? "recommended" : undefined,
    resolvedModel: m.model && m.model !== m.id ? m.model : undefined,
    description: m.description || undefined,
  };
}

/**
 * Every window across every bucket, ids stable for the account.
 *
 * Keyed by bucket and LENGTH (`codex:10080m`), not by slot: a `prolite` plan
 * reports its weekly window as `primary`, and a plan change that put a 5-hour
 * window in that slot would otherwise splice two different windows into one
 * history line.
 */
export function trackedWindows(
  buckets: CodexRateLimitSnapshot[],
): NonNullable<HarnessLimits["tracked"]> {
  const out: NonNullable<HarnessLimits["tracked"]> = [];
  const seen = new Set<string>();
  for (const b of buckets) {
    const limitId = b.limitId || "codex";
    for (const [slot, w] of [
      ["primary", b.primary],
      ["secondary", b.secondary],
    ] as const) {
      if (!w || typeof w.usedPercent !== "number") continue;
      const minutes = typeof w.windowDurationMins === "number" ? w.windowDurationMins : undefined;
      const id = `${limitId}:${minutes ? `${minutes}m` : slot}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const base = limitWindowTitle(minutes, slot === "primary" ? "Primary window" : "Secondary window");
      // The main bucket goes unqualified; a side bucket is named by the
      // backend's label, or its id when it gave none.
      const qualifier = limitId === "codex" ? undefined : b.limitName || limitId;
      out.push({
        id,
        title: qualifier ? `${base} · ${qualifier}` : base,
        usedPercent: w.usedPercent,
        windowMinutes: minutes,
        resetsAt: typeof w.resetsAt === "number" ? w.resetsAt * 1000 : undefined,
      });
    }
  }
  return out;
}

/** Codex `RateLimitSnapshot` → the neutral shape. */
export function toHarnessLimits(
  s: CodexRateLimitSnapshot,
  extra?: Omit<CodexRateLimitsResponse, "rateLimits">,
): HarnessLimits {
  // The multi-bucket map when the runtime sends one; the legacy snapshot is a
  // copy of one of its entries, so it is only a bucket of its own without it.
  const buckets = extra?.rateLimitsByLimitId
    ? Object.entries(extra.rateLimitsByLimitId).map(([id, b]) => ({ ...b, limitId: b.limitId ?? id }))
    : [s];
  const credits = extra?.rateLimitResetCredits?.availableCount;
  const win = (w: CodexRateLimitWindow | null | undefined) =>
    w
      ? {
          usedPercent: typeof w.usedPercent === "number" ? w.usedPercent : undefined,
          windowMinutes: typeof w.windowDurationMins === "number" ? w.windowDurationMins : undefined,
          // Codex reports seconds; the rest of Dispatch works in epoch ms.
          resetsAt: typeof w.resetsAt === "number" ? w.resetsAt * 1000 : undefined,
        }
      : undefined;
  return {
    primary: win(s.primary),
    secondary: win(s.secondary),
    planType: s.planType ?? undefined,
    reached: Boolean(s.rateLimitReachedType) || Boolean(s.spendControlReached),
    reachedType: s.rateLimitReachedType ?? undefined,
    tracked: trackedWindows(buckets),
    ...(typeof credits === "number"
      ? {
          resetCredits: credits,
          // Codex gives a bare count: no name, no expiry. One grant carries it
          // so the card draws Codex and Claude resets the same way.
          resetGrants: [
            { id: "codex-reset-credits", label: "Reset credits", left: credits, spendable: true },
          ],
          resetHint: "Spend one here once a limit is hit.",
        }
      : {}),
  };
}

/** The effort ladder Codex accepts, for the composer. */
export const CODEX_EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];
