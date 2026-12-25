/**
 * Test-only: a registry holding just a Claude that reports itself installed.
 *
 * Given a scripted SDK `query`, that Claude is the REAL adapter over it: Claude
 * chats run through `ClaudeHarness` like every other provider (#427), so the
 * fake goes where the real SDK goes and every suite exercises the path
 * production takes. Without one it is a stub whose sessions throw, for suites
 * that never run a turn.
 *
 * Either way `runtime()` is pinned to "installed" and usage is never read, so
 * nothing in a test probes for a `claude` binary or calls Anthropic.
 *
 * Claude is a built-in PLUGIN now (#428), so this imports the plugin's BUILT
 * output (`@dispatch/plugin-claude/harness` resolves to `server/`) — build the
 * plugins before running the server suites, as for Codex and goose. It
 * registers the way the plugin does, descriptor and all, which is also what
 * makes `providerFor("claude")` answer "Claude Code" in these suites.
 *
 * A plain module, not an export from a test file — see `store/db.testkit.ts`
 * for why importing one test file from another double-runs it.
 */
import { CLAUDE_CAPABILITIES, ClaudeHarness, type QueryFn } from "@dispatch/plugin-claude/harness";
import { CLAUDE_PROVIDER } from "@dispatch/plugin-claude/descriptor";
import type { ProviderDescriptor } from "@dispatch/shared";
import { HarnessRegistry, type HarnessRegistryOpts } from "./index.js";
import type { Harness } from "./types.js";
import type { Store } from "../store/index.js";

export function claudeOnlyRegistry(query?: QueryFn): HarnessRegistry {
  return new QuietRegistry([{ harness: claudeTestHarness(query), descriptor: CLAUDE_PROVIDER }]);
}

/**
 * For a suite that builds the whole APP. That loads the shipped plugins, whatever
 * provider the suite gave its broker, and the host goes to them for a login, for
 * usage, and for the title of a chat somebody wrote to. So a test ran the
 * developer's own `claude auth status` and `codex app-server`, had the real
 * model name its chats on their account, and left a `.claude.json` in every
 * config folder it made up. Here the plugins register as usual, and what the
 * host asks of them by itself is answered without starting anything.
 *
 * Every app a test builds has one unless it is handed another registry
 * (`real-providers.setup.ts`). `given` are the suite's own and stay as they are.
 */
export class QuietRegistry extends HarnessRegistry {
  constructor(given: NonNullable<HarnessRegistryOpts["providers"]> = []) {
    super();
    for (const { harness, descriptor } of given) super.register(harness, descriptor);
  }

  override register(harness: Harness, descriptor: ProviderDescriptor): void {
    const answers = { listModels: async () => [], contextWindows: async () => ({}), generateText: async () => "" };
    super.register(Object.assign(quiet(harness), answers), descriptor);
  }
}

/** Installed, as far as anyone asks, and never asked for real. */
function quiet<H extends Harness>(harness: H): H {
  const { kind } = harness;
  harness.runtime = () => ({ kind, source: "bundled", available: true });
  harness.readLimits = async () => null;
  // The host probes a registered provider's login in the background now
  // (#428); the real probe would spawn `claude auth status` from a test.
  // "Not checked" is the one answer that neither refuses nor admits a turn.
  harness.probeLogin = async () => ({ checked: false, loggedIn: false, error: "not probed in tests" });
  return harness;
}

/** The Claude {@link claudeOnlyRegistry} holds. */
export function claudeTestHarness(query?: QueryFn): Harness {
  if (query) return quiet(new ClaudeHarness({ query }));
  return {
    kind: "claude",
    capabilities: CLAUDE_CAPABILITIES,
    runtime: () => ({ kind: "claude", source: "bundled", available: true }),
    listModels: async () => [],
    readLimits: async () => null,
    generateText: async () => "",
    createSession: () => {
      throw new Error("this suite runs no turns; pass claudeOnlyRegistry a scripted query");
    },
  } as unknown as Harness;
}

/**
 * Give an install an app-default provider, the way finishing setup does.
 *
 * Suites that create chats through `createChat` without naming a provider got
 * Claude for free when it was the default. There is no default now (#426), so
 * a bare store refuses those chats as "no provider is chosen" — which is the
 * right answer for a real install and the wrong thing for a suite to be about.
 */
export async function seedDefaultProvider(store: Store, provider = "claude"): Promise<void> {
  const current = await store.getSettings();
  await store.saveSettings({
    ...current,
    harness: { ...current.harness, defaults: current.harness?.defaults ?? {}, defaultHarness: provider },
  });
}
