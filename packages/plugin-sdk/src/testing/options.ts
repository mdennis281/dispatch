/**
 * What a test may set up before `activate` runs.
 */
import type {
  PluginApprovalDecision,
  PluginApprovalRequest,
  PluginApprovalResult,
  PluginCapability,
  PluginChatState,
  PluginChatSummary,
  PluginInstance,
  PluginSshKey,
  PluginProjectSummary,
  PluginCaller,
  PluginDependent,
} from "@dispatch/shared";
import type { TestSharedStore } from "./instances.js";

export interface TestContextOptions {
  id?: string;
  /** The manifest's display name, where the host shows one (a tool's error results). Default: `id`. */
  name?: string;
  version?: string;
  /** Absolute path the plugin believes it lives at. Default `/plugins/<id>`. */
  dir?: string;
  /**
   * Which members to build. Default: every capability, so the fake never
   * hands a plugin less than its manifest will. Pass the manifest's list to
   * test the shape the host will actually deliver.
   */
  capabilities?: readonly PluginCapability[];
  /**
   * The manifest's `optionalCapabilities`, granted the way the host grants
   * them: a name this SDK's host knows is added to `capabilities`; any other
   * is ignored. Only meaningful alongside `capabilities` (the default already
   * grants everything). To test the plugin on a host WITHOUT one of them,
   * leave it out of both.
   */
  optionalCapabilities?: readonly string[];
  /** Initial `ctx.settings.get()`. */
  settings?: Record<string, unknown>;
  /**
   * The parsed `settings.schema.json`. Given, `ctx.settings.set` enforces it
   * exactly as the host does — a key the write changes into something the
   * schema refuses throws; keys it leaves alone are never judged.
   */
  settingsSchema?: unknown;
  /** Initial names → values for `ctx.secrets` — the store as the plugin finds it. */
  secrets?: Record<string, string>;
  /**
   * The manifest's `secrets:` list, `PREFIX*` entries included. Given, the
   * fake enforces it as the host does: an uncovered name reads as undefined,
   * is absent from `list()`, and THROWS on `set`/`delete`. Omitted, every
   * name is covered — convenient, but it cannot catch a key the manifest
   * forgot to declare.
   */
  manifestSecrets?: readonly string[];
  /**
   * `ctx.instance`. Given fields override {@link TEST_INSTANCE}. Pass a
   * `previousId` and `reminted` to test the copied-data-dir path. `null`
   * leaves the member absent, as an older host does.
   */
  instance?: Partial<PluginInstance> | null;
  /**
   * The store behind `ctx.shared`. Pass ONE `createTestSharedStore()` to two
   * contexts with different `instance.id`s to play stable and dev sharing a
   * config root. Default: a fresh store of this context's own.
   */
  sharedStore?: TestSharedStore;
  projects?: PluginProjectSummary[];
  chats?: PluginChatSummary[];
  /** Pre-seeded kv rows. */
  kv?: Record<string, unknown>;
  /** What `chats.ask` answers with. Default: an unanswered timeout, like a chat nobody is watching. */
  answerAsk?: (chatId: string, question: string) => string | undefined;
  /**
   * Play the human answering `ctx.approvals.request`. Return the decision, or
   * a whole result (to set `by`), or a promise of either — a promise that
   * never settles is a card nobody answers, which the request's `signal`
   * withdraws (`cancelled`). Default: `"timeout"`, like a card nobody is
   * watching — the safe answer for a plugin to be tested against.
   */
  approve?: (
    chatId: string,
    req: PluginApprovalRequest,
  ) =>
    | PluginApprovalDecision
    | Pick<PluginApprovalResult, "decision" | "by">
    | Promise<PluginApprovalDecision | Pick<PluginApprovalResult, "decision" | "by">>;
  /** What `chats.read` returns. Default: a one-line stub naming the chat and view. */
  readChat?: (chatId: string, view: string) => string;
  /** What `chats.state` returns. Default: idle, not dormant, nothing pending. */
  stateOf?: (chatId: string) => PluginChatState | null;
  /**
   * The plugins this one uses, as `ctx.dependencies` will find them:
   * `{ "remote-host": { machines: { 1: fakeApi } } }`. Given, the member
   * exists (as it does for a manifest that declares `dependencies`) and every
   * export listed is a declared `uses` — a `get` of anything else THROWS, as
   * on the host. `get` hands the API over through the host's own link
   * (shared `openPluginLink`), so revocation, inert callbacks and error
   * tagging behave as in production. A FUNCTION is the export's factory and
   * is called with the `PluginCaller` the host would pass; `null` declares an
   * export nobody serves (`get` → undefined, `state` → `missing` when nothing
   * of that plugin is served, `not-served` otherwise).
   */
  dependencies?: Record<string, Record<string, Record<number, object | ((caller: PluginCaller) => object) | null>>>;
  /** Which of `dependencies` are optional — only what `ctx.dependencies.state(id).optional` reports. */
  optionalDependencies?: readonly string[];
  /** The manifest's `provides`, `{ machines: [1] }`. Given, `ctx.provides` exists and `serve` is checked against it. */
  provides?: Record<string, readonly number[]>;
  /** What `ctx.provides.dependents()` returns. Default: nobody. */
  dependents?: PluginDependent[];
  /**
   * The keys the owner has granted this plugin, as `ctx.ssh.keys()` finds
   * them. Change them later through the context's `ssh.grant` / `ssh.revoke`
   * to fire `onChange`, as a grant in Settings would.
   */
  sshKeys?: PluginSshKey[];
  /**
   * What `ctx.ssh.agent()` resolves to. Default: a placeholder string — point
   * it at a real agent (an `ssh-agent` you started) to test a connection.
   */
  sshAgent?: string | ((key?: PluginSshKey) => string);
}
