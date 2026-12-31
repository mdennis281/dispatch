# Running Dispatch

A local control plane for Claude Code and Codex agents. It runs entirely on your machine
and reuses the provider CLI sessions already authenticated there; no provider key belongs
in this repository. Development state lives in `./.data` (JSON/JSONL, git-ignored), while
release installs keep state under the platform user-data directory.

## Prerequisites
- Node ≥ 24, pnpm, git, `gh` (authenticated), Docker (only for subApps that need it).
- Logged in to Claude Code (`claude`) and/or Codex (`codex`).

## Use it (single port — simplest)
```
pnpm -C dispatch install      # first time only
pnpm -C dispatch build
pnpm -C dispatch start
```
Open **http://127.0.0.1:4319**

## Develop it (hot reload)
```
pnpm -C dispatch dev
```
Open **http://127.0.0.1:4319** — same URL as prod. In dev the server runs Vite in
middleware mode, so the SPA, REST, WebSocket, and HMR are all on one port and one
process. No separate client server, no second port to open.

Dev resolves `@dispatch/shared` and `@dispatch/cli` to their TypeScript **sources**
(`packages/server/tsconfig.dev.json`), not to their compiled `dist/`. So a change in
`packages/shared` hot-reloads like any server change, and `pnpm dev` never runs the
server against whatever `dist/` a stale `pnpm build` left behind — which used to fail
as a runtime `undefined` deep inside a session start, naming neither the stale build
nor the field. The production build is unaffected; it still uses `tsconfig.json`.

## First steps in the UI
1. **Project** — pick one from the selector, or start a new one (⌘K → *New project*, or
   *New project…* in the selector). *Hivebreak is pre-seeded.* See
   [New project](#new-project) below.
2. **New chat** → *(optional)* **Create worktree** — do this **before the first message** so
   the agent is isolated to that worktree (a session started without one runs in the main
   checkout, and can't retro-bind — you'll get a warning if you add a worktree late).
   Rename a chat any time from its title; the usage meter (top bar) tracks tokens/cost.
3. **Message Claude.** Approve/deny tool permissions inline; the **Attention** badge (top bar)
   aggregates "needs input" across every chat. Run 3+ chats at once — it's a workhorse.
4. **Right panel:** worktree diff-vs-main, subApp **Runner** (see below), **Ports & processes**,
   and **PRs + GitHub Actions** (ship / merge / label / rerun / dispatch).
5. **Roll back** any message (hover it) to restore code + conversation to that point.
6. **Source Control** (left sidebar, under **Controls**) — the working copy for the project
   checkout **or any of its worktrees** (pick with the repo selector). See [Source
   control](#source-control) below.

## Workflow profiles

Every managed repo is a multi-agent repo, but they aren't all at the same stage. A
project's **workflow profile** says how change ships there — and, unlike a CLAUDE.md,
Dispatch both injects it into every session and enforces it.

| Profile | What the agent is told | What's enforced |
|---|---|---|
| **`none`** | Work in the checkout. Don't branch, don't open PRs, don't commit unasked — the human batches commits. | nothing |
| **`commit`** | Same checkout, but finish a task by committing it: small conventional commits, no dirty tree at the end. Still no branches or PRs. | memory writes are committed |
| **`pr`** | One task → one worktree → one PR that nobody reviews. Open it with `create_pr`, wait for CI with `watch_pr`, land it with `approve_pr`. A repo with no CI lands without checks; a red or running check still blocks. | same as `review` |
| **`review`** | One task → one worktree → one reviewed PR. Open it with `create_pr`, work the CI + review loop with `watch_pr`, let the merge land it — or land it yourself with `approve_pr` when [auto-merge](#workflow-profiles) is on. | `git commit`/`push` targeting the trunk, `gh pr create` and `gh pr merge` are all **refused**; memory committed; trunk fast-forwarded after every merge |

Pick one in **Project config** (the ⚙ view), or — better, since it's then committable —
author it in the repo's `.dispatch/project.yaml`, where it OVERRIDES the UI choice:

```yaml
workflow:
  profile: review
  # every field below is optional; each defaults from the profile
  worktree: pnpm worktree     # custom worktree command
  ship: pnpm ship             # custom ship command
  guard: deny                 # off | warn | deny
  memory: commit              # ignore | commit
  syncMainAfter: merge        # never | ship | merge
  autoMerge: on-green         # off | on-green  — agents land their own PRs
  mergeMethod: squash         # squash | merge | rebase
  pr:                         # what a PR here must include (see below); `review` only
    # Exact login. Copilot's carries the `[bot]` suffix, and quoting matters:
    # bare `[...]` at the start of a YAML scalar is a flow sequence.
    reviewers:
      - "copilot-pull-request-reviewer[bot]"
      # A row can be kept but switched OFF — never requested, one click from
      # being asked again, and no login to retype exactly right to get it back.
      - { login: dispatch-review, enabled: false }
    requireReview: true       # not "done" until a requested reviewer reports
    requireChecks: true       # on-green REFUSES when zero checks reported
    draft: false              # open PRs as drafts
```

A project with no `workflow:` block keeps behaving exactly as it did before profiles
existed: it resolves to `review` if it has a ship command, else `none`.

### The `pr:` block — declaring what a PR needs

A profile said *how* change ships. `pr:` says what a pull request here has to
**include**, and it exists because declaring `profile: review` + `autoMerge: on-green`
used to buy you nothing enforceable. Every step still depended on the agent choosing
correctly, and on a real run all four of these went wrong at once:

1. The agent ran `gh pr create` by hand. **Nothing requested a reviewer** (Copilot showed
   up only because of a GitHub-side repo setting), and nothing linked the PR to the chat.
2. `watch_pr` is a *pull* api. The agent called it once, got "no CI checks configured",
   concluded there was nothing to wait for, and stopped.
3. So **two rounds of review comments landed into silence** — found by a human opening
   GitHub, despite the Attention Queue being this app's whole answer to "which chat needs you".
4. `autoMerge: on-green` was **vacuous**: zero checks report on that repo, so "green" was
   trivially true and `approve_pr` would have merged on no evidence at all.

| Field | Default (`review`) | What it does |
|---|---|---|
| `reviewers` | `["copilot-pull-request-reviewer[bot]"]` | Logins and/or `org/team` slugs `create_pr` requests on every PR. Nothing else remembers to. Defaults to Copilot so `requireReview` asks for a review someone can actually give; author `reviewers: []` to request nobody. A bare string is asked; `{ login: x, enabled: false }` is kept in the list and never asked — which is how you alternate between reviewers without retyping a login (Config → Reviewer gives each row a switch). |
| `requireReview` | `true` | `approve_pr` refuses while no requested reviewer has **reported** (an outstanding request is the opposite of a review). |
| `requireChecks` | `true` | `approve_pr` refuses when **no check reported at all** — "green" on no evidence is not green. |
| `draft` | `false` | Open PRs as drafts. |

On `pr` only `draft` applies: nobody is asked to review and checks are not required, even
if the block says otherwise. Auto-merge is always on there.

On `none` and `commit` the whole block resolves inert, exactly like `autoMerge` — those
rungs have no PR, so a policy there would be a trap for anything that trusted the field.

**Opening a PR: `mcp__dispatch-github__create_pr`.** A raw `gh pr create` is now **refused** on
any `pr` or `review` project, the same way `gh pr merge` always was. In one call `create_pr`
pushes the branch with an upstream, opens the PR, requests the reviewers above, writes
the PR onto the chat (`Chat.prs` — the ownership record everything downstream reads), and
arms the review watcher. It refuses on the mistakes that produce a useless PR — you're on
the trunk, no commits ahead of base, a dirty tree, an existing PR on `hold` — and **every
refusal names the argument that overrides it** (`allowTrunk`, `allowNoCommits`,
`allowDirty`, `allowHold`). An already-open PR for the branch is handed back rather than
erroring. Enforcement with an escape hatch: a guard with no override is a guard that gets
routed around the first time it's wrong.

**Review activity finds you.** A background watcher polls the PRs recorded on chats and
raises a **`review`** Attention item when a review is submitted, a new unresolved thread
appears, or a check fails — deduped so each round fires exactly once (a badge that
re-fires forever is worse than none). It ranks below `permission`/`question` (nothing is
blocked on it *this second*) and above `idle`/`done`. It also **auto-resumes the owning
chat** — the one whose own `prs` carries that PR, i.e. the one that opened it — and
nobody else; a chat that's already mid-turn gets the badge and no nudge.

**Vacuous auto-merge is caught at config load.** A project resolving to `review` +
`autoMerge: on-green` with **no CI workflows and an explicitly emptied `reviewers`** gets a project-config
warning, because "green" there means nothing was ever run. It's a warning, not a fatal —
a small repo with no CI is legitimate, and `requireChecks` already refuses the merge at
the moment it actually matters.

**Why memory rides its own lane.** Memory is project-scoped, not branch-scoped, so it is
always written to the **primary checkout** — an agent in a worktree can't carry it in a
PR even in principle. Under `commit`/`pr`/`review` the manager therefore commits
`.dispatch/memory/` itself, in its own `chore(memory):` commit (pathspec-limited,
so your staged work is never swept in), and pushes when the trunk has an upstream. It
also sweeps at boot, so memory stranded while the manager was down still lands. If your
repo blocks pushes to the trunk, exempt memory-only pushes in the hook — Hivebreak's
`hooks/pre-push` is a worked example.

**Auto-merge (a `review` sub-setting).** By default a `review` project ships the PR and
waits for a human (or the repo's auto-merge job) to land it. Turn **Auto-merge** on — in
Project config under the profile picker, or `autoMerge: on-green` in the manifest — and
the session gets one extra tool, `mcp__dispatch-github__approve_pr`, plus an instruction to use
it: once CI is green and no review thread is open, the agent approves and merges its own
PR, and the task is done. Everything the agent does gets pushed forward without you in
the loop.

It is not a blank cheque. `approve_pr` re-reads the PR at the moment it's called and
refuses — listing every reason at once — on a failing or still-running check, an
unresolved review thread, a draft, a conflict, or a `changes_requested` review. Under
[`pr.requireChecks` / `pr.requireReview`](#the-pr-block--declaring-what-a-pr-needs) it
also refuses when **no check reported at all** and when **nobody has reviewed yet**,
naming `allowNoChecks: true` / `allowNoReview: true` as the explicit overrides.

**Those two overrides don't grant themselves.** When one of them actually suppresses a
blocker, the merge stops and a permission card goes to you — naming the PR and exactly
what's being waived — and waits for your answer. A no leaves the PR open, and the agent
is told not to re-ask. If there's no live session to ask through, it fails closed. This
is deliberate: an override whose only justification is "the human told me to" was being
self-certified by the one party who can't witness that, and a PR got merged two minutes
before its reviewer reported, on the strength of the human having said "pr it and merge".
An override that suppresses nothing (an `allowNoReview` on an already-reviewed PR) asks
nothing.

Two stop signals are yours specifically:

- **Say so.** If you asked the agent to leave the PR open, to let you look first, or to
  "just open a PR", it's told to stand down and report the PR as ready instead.
- **The `hold` label.** Parks one PR without turning the feature off project-wide; the
  agent is told not to remove it to get around the block.

A raw `gh pr merge` stays refused either way — `approve_pr` is the only sanctioned path,
because it's what runs those checks, records the approval, and fast-forwards the trunk
afterwards. Projects that leave the toggle off are unchanged: the tool isn't merely
discouraged there, it isn't offered.

## New project

**⌘K → New project** (or *New project…* in the project selector) opens a full-page setup
screen: the form on the left, the `.dispatch/project.yaml` it's about to write on the
right, re-rendered as you type. Both halves come from the same function the server writes
the file with, so the preview is the file rather than an impression of it.

- **Name → directory.** Typing a name fills the project directory, under wherever your
  existing projects live. Edit the path and it stops following; every derived field works
  the same way.
- **The line under the path is the disk talking.** An existing checkout, an empty folder
  and a path that doesn't exist yet are three different setups, and it says which one you
  have *before* you press anything. A directory that isn't a repo yet (or isn't there yet)
  gets `git init`-ed on create — `git init` only ever adds `.git/`, never runs against a
  repo that already exists, and never runs against a path *inside* one (a monorepo
  subdirectory is already tracked; a nested repo there would describe an empty tree). The
  path has to be absolute: a relative one would resolve against the server.
- **A repo that already has a `.dispatch/` keeps it.** The committed manifest is the source
  of truth and overrides the stored record on every config load, so when you point at a
  repo that carries one, the fields it owns (name, worktree root, workflow, apps) go
  read-only, the right pane shows *that file* rather than a preview, and the setup agent is
  told to extend it — not to re-derive it and drop your `instructions:` along the way.
- **Worktree root** defaults to `.worktrees` inside the repo — one directory per repo
  holding a subdirectory per branch, which keeps a project one folder you can move or
  delete as a unit. Add it to `.gitignore`. A relative root is resolved against the repo,
  so it stays portable across machines — including one starting with `../`, which is
  what you want on a repo that runs many agents at once. `.gitignore` keeps worktrees out
  of `git status`, but not out of anything that walks the filesystem: at ~100 live
  worktrees, an in-repo root made `grep -rn` from this repo's root take over two minutes,
  because every search re-read 100 copies of the checkout. Dispatch's own manifest
  therefore uses `../.worktrees/dispatch`.
- **Finish with AI** saves exactly what the form has — nothing invented — and opens a chat
  briefed to do the rest: read the repo, register the sub-apps with their real dev/build/
  test commands and ports, and write instructions or skills where the repo earns them. An
  empty directory flips that brief from an audit into a build: it scaffolds the project to
  your description first, then records what it built. **Create without AI** skips the
  hand-off and just saves.

Screenshot it any time with `node tools/verify/shot.mjs --flow newproject` — the flow
never presses either button, so it's safe against a live install.

## Project config

The **Project config** view (⚙) is where a repo's `.dispatch/` lives: a section rail —
Workflow, Instructions, Agents, Skills, Modes, MCP servers, Sub-apps, Memory — and, for
each, what it's for, what this project has, and how to add to it. Every section but
Workflow is file-backed, so items carry their source file: **Edit** opens it in the
editor, **Delete** removes it, and the `.dispatch/` watcher refreshes the view in place.
MCP servers and sub-apps live inside `project.yaml`, so those point at the manifest
instead.

**Two ways to add.** Write the file yourself, or type what you want into **Add a
&lt;thing&gt;** and hit *Have Claude do it*. That spawns a chat in the project, briefed with
the format rules for that section — where the file goes, what frontmatter it needs, the
house conventions — and told to read the repo before writing, so you get something
specific rather than boilerplate. It's an ordinary chat: it follows the project's workflow
profile (on `review`, that means a worktree and a PR), and you can steer or stop it. The
sidebar row wears the section's icon so you can spot what it's working on.

**Saving.** Workflow edits are a draft behind an explicit **Save** — the footer shows
*Unsaved changes*, closing with edits pending asks first, and **Discard** reverts. When
the repo has a `project.yaml`, Save writes `workflow:` into it (comments and key order
preserved) rather than the `.data` record, because the manifest overrides that record on
every config reload — which is what used to make a UI edit look saved and then quietly
revert.

**Guard.** The trunk guard runs as a `PreToolUse` hook rather than through the permission
prompt, so it still fires under **Bypass** — the posture where an unattended agent is
most likely to reach for `git push origin main`. It reads Bash, PowerShell and the
`terminal` tool, and judges the folder each command runs in: `cd X`, `git -C X`, or where
that terminal already is. The branch is read fresh at each tool call, and it only fires
when it can actually tell (a `git commit` on an unknown branch is allowed through; a guard
with false positives gets switched off). It stops accidents, not intent: it does not read
script files, aliases or git hooks.

## Source control

The **Source Control** view is a full git client over one repo directory at a time. Pick
the project checkout or any worktree from the repo selector — everything below re-scopes
to it, so you can review what an agent did in its worktree without leaving the app.

| Tab | What it does |
|---|---|
| **Changes** | Staged / Changes / Untracked groups. Stage, unstage or discard per file (or all); click any row for a Monaco diff of that side of the index. Conflicts get their own group. |
| **History** | Commits newest-first; expand one for its files (+/− counts), click a file to diff it against the commit's parent. |
| **Stashes** | The stash stack with Apply / Pop / Drop, and per-entry file lists you can diff before restoring. |

Also in the toolbar: **branch switcher** (search, switch, create — a branch checked out in
another worktree is disabled, since git refuses a second checkout), **Stash**, and
**Fetch / Pull / Push** with the ahead/behind counts. Pushing a branch with no upstream
publishes it (`--set-upstream`).

**Commit message (AI)** — the ✨ button on the message box drafts one from the *staged*
diff via a one-shot `claude-haiku-4-5` call, matching the style of your recent commits.
It lands in the box for you to edit; ⌘/Ctrl+Enter commits. **Amend** rewrites the tip.

Two actions are irreversible and take a second click to confirm: **discard** (reverts
tracked files, deletes untracked ones) and **drop stash**. Git never prompts for
credentials here — a push that needs auth fails fast with the reason instead of hanging.

## Dev-mode processes (subApps)

A **subApp** is any runnable process in a project's repo — a dev server, a game client,
a docker stack, a tool. Dispatch launches them per branch so you can run the app the
agent is working on, right beside the chat, without leaving the UI.

### Declaring subApps
SubApps come from one of two places:
- A committable **`.dispatch/project.yaml`** manifest at the repo root (the source of
  truth — see `packages/shared/src/project-config.ts` for the full schema), or
- The project record itself (editable in the UI; the pre-seeded Hivebreak project in
  `packages/server/src/seed.ts` is a working example).

Each subApp declares:

| Field | Meaning |
|---|---|
| `id` / `name` | stable id + display name |
| `cwd` (`path`) | dir to run in, relative to the repo root |
| `dev` | the command to spin up the dev process (e.g. `pnpm dev`); `{port}`/`{port2}`… placeholders are substituted from the **allocated** ports |
| `install` / `build` / `test` | optional lifecycle commands |
| `ports` | base port(s) the app wants (e.g. `[5173, 2567]`) |
| `env` | extra env for the dev process; same `{port}` substitution. Use when the port must reach a **nested** child the runner can't pass argv to |
| `docker` (`dockerCompose`) | a docker-compose file — declare this **instead of** `dev` for a pure docker stack (one `compose up`, no double-start) |
| `url` | open-in-browser URL, with `{port}` substituted (e.g. `http://localhost:{port}`) |

**Ports are offset per launch** so the same subApp can run on many worktrees at once without
colliding. The base is just where the allocator starts scanning; what matters is getting the
**allocated** port into the app.

The cheapest way is a `{port}` placeholder in `dev` itself — no changes in the target repo:

```yaml
dev: "npm run dev -w @app/web -- --port {port} --strictPort"
ports: [5173]
url: "http://localhost:{port}"
```

Nearly every dev server takes `--port` (Vite, Next, Astro, Nuxt, SvelteKit, Storybook,
`serve`), so this is usually the whole integration. **Always pair it with the tool's
strict-port flag.** Without it a tool that finds the allocated port busy silently binds a
different one, the recorded URL is a lie until `detectBoundPort` catches up, and repeated
launches ladder upward instead of failing. With it you get the allocated port or a loud error.

Reach for `env` when the port has to cross a process boundary the runner doesn't control —
an orchestrator or Electron shell that spawns its own children, which inherit env but not
argv. That's why Hivebreak's `game` uses `CLIENT_PORT={port}` / `SERVER_PORT={port2}`.

⚠️ The runner also sets `PORT` automatically, but **Vite ignores `PORT`** — it reads only
`server.port` or `--port`. Don't assume a bare `PORT` injection reaches a Vite-based subApp.

**Dispatch's own env does not leak into a subApp.** Every variable in
[Config (env)](#config-env) — `DISPATCH_DATA_DIR`, `DISPATCH_CONFIG_DIR`, `DISPATCH_HOME`,
`DISPATCH_PORT`, `DISPATCH_HOST`, `DISPATCH_MAX_ACTIVE_SESSIONS`, `DISPATCH_IPC`, and each
one's legacy `CM_*` spelling — is stripped from the child's environment. The installed app
runs with those set, so without the strip a subApp that is itself a Dispatch (this repo's
`dev-server`) came up on the *installed* instance's data dir: two processes read-modify-writing
one `runners.json`, silently losing each other's entries. Everything else — `PATH`, your home
dir, git/gh credentials, `DISPATCH_CLAUDE_PATH` — is inherited as usual, and naming any
stripped var in the manifest's `env` block puts it back with the value you give it.

If a service's port is baked into client code (a hardcoded `ws://host:8787`), it can't be
offset at all without touching that code. Leave it off `ports` in the manifest and accept
one instance at a time — see `the-salesman`'s manifest for a worked example.

### Launching one
From the right-panel **Runner** (or **Apps** in the left sidebar):
1. Pick a **launch target** with the branch/worktree picker. Three kinds:
   - 🏠 **primary checkout** — the repo's current branch,
   - 📁 **worktree** — an existing worktree, or
   - 🌿 **branch** — a branch with no worktree yet; one is **created on launch**.
2. **Start** the subApp. Watch **live logs** in the runner log window, open its **URL**, and
   **Stop** it when done. A chat's own worktree is preselected as the default target, so
   "run what this agent is building" is one click.

### Ports & processes (orphan reaper)
The runner tracks the processes *it* spawned, but a dev server is usually a grandchild
(`cmd → pnpm → node → vite`), and a server restart or half-killed tree can leave that
grandchild **orphaned** — still holding the port, invisible to the runner, blocking the next
launch. The **Ports & processes** panel is the escape hatch:
- It runs an on-demand OS scan (`netstat`/`lsof`) of everything LISTENING on the project's
  declared + allocated ports.
- Each row is flagged **tracked** (a live runner owns it) or **orphan** (nothing does).
- **Kill orphans** / **Kill all** tree-kills by pid — use this whenever you hit
  "port already in use" but the UI shows nothing running.

## MCP servers (`dispatch mcp`)

A managed repo's MCP servers live in its committable `.dispatch/project.yaml`.
The manager watches that file, so an edit applies to the next turn — no restart.

Three ways to add one, all writing the same file:

- **Ask an agent.** Sessions get `mcp__dispatch-mcp__mcp_add` / `mcp_list` / `mcp_remove`,
  plus a bundled `mcp-setup` skill that fires whenever the conversation turns to
  installing or debugging an MCP server.
- **The `dispatch` CLI**, from anywhere inside the repo.
- **By hand**, if you prefer — the CLI just validates for you.

```bash
dispatch mcp add ripgrep -- npx -y mcp-ripgrep@latest      # stdio (local subprocess)
dispatch mcp add linear --transport http --url https://mcp.linear.app/mcp
dispatch mcp add-json foo '{"command":"npx","args":["-y","foo-mcp"]}'
dispatch mcp import ./.mcp.json                            # bulk import
dispatch mcp list | get <name> | remove <name>
```

`dispatch` needs `pnpm build` once, then to reach it from a managed repo put it on your
PATH:

```bash
npm i -g ./packages/cli        # from the Dispatch checkout
```

Without installing, run it from the Dispatch checkout with an explicit
target directory:

```bash
pnpm dispatch mcp list -C /path/to/your/repo
```

**Secrets stay out of the committed file.** Values may use `${VAR}` or
`${VAR:-default}`, expanded from the manager process's environment when a session
starts:

```bash
dispatch mcp add linear --transport http --url https://mcp.linear.app/mcp \
  -H "Authorization: Bearer ${LINEAR_API_KEY}"
```

An unset variable expands to an empty string and shows up as a project-config
warning rather than breaking the project.

Open **MCP tools** (left sidebar, under **Controls**, or the command palette) to see every
configured server's live connection status and its tools, command by command,
grouped by server.

## Plugins

Code from outside the repo that registers into Dispatch's seams: a server module that
runs in the server process (routes under `/api/plugins/<id>/`, the event bus, chats,
memory, kv, secrets), a client bundle the SPA loads (composer controls, settings
sections, panel tabs, chat badges, dictation/TTS engines), and/or contributed modes,
skills, instructions, personas, MCP servers and managed processes. The full contract is
[docs/plugins.md](docs/plugins.md); an agent gets the bundled `plugin-authoring` skill.

**Where they live.** `<configDir>/plugins/<id>/` — the directory `config.json` is in
(`DISPATCH_CONFIG_DIR`; Settings → System shows it; a source checkout uses `.data/`).
The config root is shared by the installed app and `pnpm dev` and is never replaced by
an upgrade, so a plugin installed once is seen by both and survives every publish.
Plugins are global; a project opts out of a plugin's MCP server through its ordinary
`mcpEnabled` map.

**Install.**

```bash
pnpm dispatch plugin add <path | git-url | tarball> --config-dir <dir>   # validate, copy in, print what it declares
pnpm dispatch plugin link <path> --config-dir <dir>                      # junction a working directory (development)
pnpm dispatch plugin list | enable <id> | disable <id> | remove <id>
pnpm dispatch plugin init my-plugin --both                                # scaffold one against @dispatch/plugin-sdk
```

The four reference plugins are in `examples/plugins/` (`hello-server`, `hello-slot`,
`event-forwarder`, `contributions`); `pnpm build` at the root builds them, so a built
checkout can `dispatch plugin link` any of them straight away.

**The restart rule.** Plugins are read at boot and nothing hot-reloads: after `add`,
`link`, `enable`, or editing a plugin's files, restart the instance that should see it
(`pnpm app:stop` / Settings → Stop for the installed app, Ctrl-C for `pnpm dev`). The
one live edge is **Settings → Plugins**: switching a plugin **off** deactivates it
immediately (routes 404, listeners dropped, processes stopped); switching it **on** says
"restart to apply". That pane is also where each plugin's status (`active`, `disabled`,
`error` with the message, `invalid`, `incompatible`), declared capabilities and secrets,
settings form, OAuth Connect buttons and "open folder" live.

**Integrations without a plugin.** A bot or script talks to the host directly with an
integration token (Settings → Integrations → Tokens, or `pnpm dispatch token create`), the
REST surface under `/api/integration/`, the external MCP mount
`/api/mcp/integration/<category>`, outbound webhooks, and OAuth for connectors that
expect it. All of it needs authentication enabled. See docs/plugins.md → "Integrations".

## Installed app (stable) vs `pnpm dev` (unstable)

Two instances, on purpose: an **installed PWA** you can trust with long-running agents,
and the **hot-reload dev server** you break things in. They run side by side.

| | Stable | Dev |
|---|---|---|
| Launch | Start-menu shortcut / `pnpm app` | `pnpm dev` |
| Port | **4318** (scans up if taken) | **4319** |
| Code | published payload in `%LOCALAPPDATA%` | this checkout, hot-reloaded |
| Updated by | the *Ship: publish HEAD* VS Code task | saving a file |

### Install
```
pnpm app:migrate -- --dry-run        # preview the data move; then drop --dry-run
pnpm app:migrate-store -- --source "%LOCALAPPDATA%\dispatch\data" --dry-run   # then drop it
pnpm app:publish                     # build + install the payload
pnpm app:shortcut                    # Start-menu entry (add -- --desktop for a Desktop one)
```
Then click the shortcut once. Dispatch notices it's running in a browser tab and offers
**Install Dispatch** in the bottom-right corner — click the card and the browser's real
install flow runs. (Chrome's own **Install** icon in the address bar does the same thing;
the card exists because nobody finds that icon.) Installing is what gives the app its own
window, taskbar identity and icon — pin *that*, not the shortcut.

The card appears only when the browser is actually offering an install, so it goes away
for good once you're installed. **Not now** hides it for a week.

The shortcut resolves the real Start-menu / Desktop folders from Windows rather than
assuming `%USERPROFILE%\Desktop`, which OneDrive redirects. The migration **copies** —
it verifies every file by SHA-256 and never deletes or modifies the source `.data`.
Re-running it refuses a non-empty destination unless `--force`.

`app:migrate-store` moves the state root's JSON maps (`checkpoints.json`, `prs.json`,
`worktrees.json`, `runners.json`, `terminals.json`, `mcp-ports.json`, `terminals/`) into
`state.db`. Same posture: it **copies**, verifies every record by reading it back out of
the database and comparing it against the source, and leaves the JSON exactly where it was
as the rollback path — delete `state.db` and the server boots off the old tree again,
unchanged. Removing it is a separate, opt-in `--prune` that only runs after a verified
pass. It is resumable, so an interrupted run picks up where it stopped.

Two things to know:

- **Stop the instance first** (`pnpm app:stop`). It refuses to migrate a running store in
  place, because the app would keep appending to the JSON that the snapshot has already
  read past. Rehearsing with `--target <scratch dir>` reads only, so that's allowed live.
- **A state root with legacy JSON and no FINISHED migration refuses to boot**, naming this
  script. Nothing auto-migrates: this is a minute of work on data you have no second copy
  of, and a silent pause at startup is the worst possible way to find out it happened.
  "Finished" means a marker the script writes *after* its verify passes — not the mere
  existence of `state.db`, which it creates before copying the first row. Booting off a
  half-copied database while the JSON sat there untouched would hide records with no
  error at all. If you see that message, just re-run the script: it resumes.

```
pnpm app:migrate-store -- --source "%LOCALAPPDATA%\dispatch\data" --dry-run
pnpm app:migrate-store -- --source "%LOCALAPPDATA%\dispatch\data"
```
`--source` defaults to this checkout's `.data`, so a dev-only migration needs no flags.
`--target` writes the database somewhere else, leaving the source untouched — that is how
to rehearse against real data at real scale before committing to it.

### Start at login

The release installer registers Dispatch to come back by itself after a reboot, unless
you pass `--no-autostart`. From a checkout it's `pnpm app:autostart -- --enable`
(`--disable`, `--status`). One entry per platform, all of them per-user:

| Platform | Entry | Turn it off |
|---|---|---|
| Windows | `Startup\Dispatch.lnk` | Task Manager → **Startup apps** |
| macOS | `~/Library/LaunchAgents/com.dispatch.app.plist` | `launchctl bootout gui/$UID/com.dispatch.app` |
| Linux (systemd) | `~/.config/systemd/user/dispatch.service` | `systemctl --user disable --now dispatch` |
| Linux (no systemd) | `~/.config/autostart/dispatch.desktop` | delete it |

All of them run `launch.py --no-window --target <root>`: the **server** starts, no window
opens, and the entry is pinned to the root it was installed into so a `--target` install
never wakes up a different one. Rerunning the installer rewrites the entry;
`--no-autostart` deletes it, so the one-liner is how you turn this off as well as on.

Three things that look like bugs and aren't:

- **Per-user, never a machine service.** Dispatch runs `claude`, `codex` and `gh` with
  *your* credentials, out of *your* home directory. A SYSTEM-scoped service starts before
  any of that is reachable and runs as an account that owns none of it, so it would come
  up looking like a machine with no agents installed.
- **"After a reboot" means "after you log in."** On a headless box that isn't good enough:
  run `loginctl enable-linger $USER` once and systemd starts your user manager — and so
  Dispatch — at boot. Windows has no equivalent short of an elevated Scheduled Task with a
  stored password, which is a worse trade than clicking the shortcut.
- **The entry records an absolute interpreter path**, not `python3`. launchd hands a job
  `/usr/bin:/bin:/usr/sbin:/sbin` and a systemd user manager little more, so a pyenv,
  Homebrew or Windows Store Python is not on the PATH the entry runs under — and that
  failure lands at login, unattended, with nothing on screen to read.

If Dispatch didn't come back, `pnpm app:autostart -- --status` says whether the entry
exists and whether it still matches what this build would write. For what the launcher
itself said: macOS redirects it to `<root>/autostart.log`, and systemd keeps it in
`journalctl --user -u dispatch`.

**Requirements:** Python 3.10+ with `pip install pwa-launcher`, and any Chromium-based
browser (Chrome, Edge, Brave, Vivaldi…).

### Layout
```
%LOCALAPPDATA%\dispatch\
  app\               the payload — a git clone of this repo, built in place
  data\              DISPATCH_DATA_DIR   chats + state.db              (per-instance)
    state.db         checkpoints, PRs, worktrees, runners, terminals, MCP port leases
    chats\           one dir per chat: chat.json, messages.jsonl, assets/
  config\            DISPATCH_CONFIG_DIR settings, projects, agents, modes (SHARED)
  browser-profile\   the PWA's own Chromium profile (window state, mic permission)
  staging\           app:upgrade's build area — the live app never hears about it
  backups\           the previous payload, one generation, put aside by a rename
  failed\            builds that failed their health check, kept for diagnosis
  current.json       published sha + timestamp
  runtime.json       present only while the app is running (the supervisor owns it)
  upgrade.json       app:upgrade's phase — read it with `pnpm app:upgrade -- --status`
  upgrade.log        the detached swap's narration (rotated past 2 MB)
```

An install from before the rename lives in `%LOCALAPPDATA%\claude-manager`, and nothing
looks there any more — the launcher would start a fresh, empty install beside it. Move it
first with `pnpm app:migrate-home` (stop the app first; `-- --dry-run` previews every
step). It renames the root in place — no data is copied — then rebuilds `app\` there,
because pnpm's junctions hold absolute paths into the old location.

**`config/` is shared, `data/` is not.** Projects, agents and modes are written rarely and
are miserable to maintain twice, so both instances read one copy.

The `data/` split used to be a *correctness* requirement: `checkpoints.json` and
`runners.json` were whole-file read-modify-write maps guarded by an *in-process* mutex, so
two processes sharing them would silently drop each other's entries. **SQLite + WAL
retired that** — concurrent writers serialize properly and a reader gets a consistent
snapshot instead of half a rewrite. Keeping the roots apart is now a *policy* choice: a
dev crash still shouldn't cost the instance you trust with long work its rollback points.

One place always crossed the line and is simply better for it — `chat_find` / `chat_read`
from a dev session read the *installed* instance's store directly, which used to mean
reading JSON files caught mid-rename. Want to see stable's chats in the dev UI? Open both
tabs, or `pnpm app:backsync`.

### Why a PWA and not an Electron shell
The old shell did two unrelated jobs, and only one of them needed 270 MB.

As a **window**, Chromium does it better: an installed PWA gets its own taskbar identity
and icon for free. Electron needed a renamed, rcedit-stamped `dispatch.exe` copied per
version just to stop Windows pinning "Electron" — because a pinned taskbar item resolves
to its target executable, not to the shortcut's icon.

It also cost a feature. Electron ships without Chrome's speech service key, so Web Speech
died the moment the mic opened, and dictation needed 114 MB of vendored Whisper weights
to work around it. In a real browser the API is just there.

The one thing lost is drag-and-drop of exact paths: Electron's preload could resolve
*any* dropped file via `webUtils.getPathForFile`. A browser can't. Drags from VS Code,
JetBrains and terminals still carry their path as text and work as before; an Explorer
drag now falls back to matching the basename against the project index.

### Process ownership
`tools/app/launch.py` supervises the server. It spawns it, holds its **stdin**, and
advertises it in `runtime.json`. The server owns every SDK session and subApp below that.

Stopping asks over stdin, because Windows can't deliver `SIGTERM` — `os.kill(pid,
SIGTERM)` maps to `TerminateProcess`, which runs no handler and would orphan every subApp
holding a port. The stdin request runs `services.dispose()` → `runner.stopAll()` first,
then the supervisor waits out the grace window before killing anything.

Closing the PWA window does **not** stop the server, deliberately: a reflex Alt-F4 must
not kill a three-hour run. Agents keep working. Stop it when you mean it — three doors
onto the same teardown:

| | |
|---|---|
| **In the app** | Settings (⚙) → **Stop** → confirm. Also `⌘K` → "Stop Dispatch". |
| **From a terminal** | `pnpm app:stop` (and `pnpm app:status` for what's running) |
| **In a `pnpm dev` window** | Ctrl-C |

`pnpm app:stop` returns when the **supervisor** has exited, not when the port goes quiet.
Those are up to 25 seconds apart: `app.close()` drops the listener first and runs the
teardown after it, so a dead port means the shutdown has *started*. Anything that touches
`app/` next — `app:publish`, the upgrade's swap — has to wait for the later signal, or it
races a process that still holds a working directory inside the payload.

All three run `services.dispose()` → `runner.stopAll()`, so subApps die with the server
instead of orphaning themselves onto the ports they hold. A `taskkill` on the pid does
**not**: on Windows that's `TerminateProcess`, no handler runs, and every dev server it
spawned survives as an orphan for the Ports & processes panel to clean up.

The in-app button names what it's about to kill ("3 agents are working and 2 sub-apps are
running") rather than asking a question nobody can answer. And because a deliberate stop
is otherwise indistinguishable from a crash, the server announces it on the WS first:
every connected client — including the tabs on other devices in [host mode](#host-mode) —
stops reconnecting and shows a **Dispatch has stopped** screen with a Reconnect button,
instead of spinning forever at a port nobody is listening on.

### Updating

Two ways in, and they differ in whether you have to be there for it.

**`pnpm app:publish`** (or the **Ship: publish HEAD** VS Code task) publishes the
**committed** `HEAD` — a dirty working tree is reported loudly and *not* included,
because a "stable" build you can't reproduce from git isn't stable.

It **refuses to run while the app is up**; `pnpm app:stop` first. If the build fails it
rolls the payload back to the previous sha, rebuilds, and re-prints the original error
last, after the rollback's output. It also verifies the built payload (server entry, SPA
shell, manifest, service worker, icon, launcher) before stamping it — a build that exits
0 without emitting `dist` is not a successful publish.

**`pnpm app:upgrade`** does the same job *under a live install*, unattended, with the
downtime cut from "a multi-minute build" to "a directory rename". It builds the target sha
in a separate `staging/` clone the running app has never heard of — so a failed build
costs nothing — and only then stops the app, moves the live payload aside, moves staging
in, restarts on the same port, and polls `/api/health` until the **new** process reports
ready. If that gate fails it puts the old payload back. That rollback is a rename of an
already-built, already-verified directory, so it cannot fail the way the build did.

```
pnpm app:upgrade                  # stage HEAD, then swap it in
pnpm app:upgrade -- --ref v1.2    # some other commit
pnpm app:upgrade -- --dry-run     # say what it would do
pnpm app:upgrade -- --stage-only  # build staging/, don't swap
pnpm app:upgrade -- --status      # where it got to, and what to do about it
pnpm app:upgrade -- --recover     # finish or reverse an interrupted swap
```

The swap half runs **detached**, because stopping Dispatch tree-kills every process the
runner spawned and an upgrade launched from inside Dispatch is one of them. It has no
console, so `upgrade.log` and `upgrade.json` in the deployment root are the progress UI.
`--status` reads the second one and prints a remedy rather than raw JSON.

A swap killed mid-move leaves `app/` absent with the previous payload under `backups/`;
`--recover` puts it back and starts it. **Don't reach for `app:publish` there** — it would
see no payload, clone a fresh one, cold-build for ten minutes and leave the good build
stranded. The launcher says the same thing if you click the shortcut in that state.

`backups/` holds **one** generation, deliberately: the success path recycles the old
payload straight back into `staging/`, which is what keeps the next build incremental.
`--keep-backup` opts out. A build that fails its health check goes to `failed/` instead
and is never deleted — it's the only copy of the thing that broke.

## Config (env)
| Var | Default | Meaning |
|---|---|---|
| `DISPATCH_PORT` | `4319` (installed app: `4318`) | HTTP + WebSocket port |
| `DISPATCH_HOST` | `127.0.0.1` | bind address — see [Host mode](#host-mode) |
| `DISPATCH_DATA_DIR` | `./.data` | state dir — chats, checkpoints, runners |
| `DISPATCH_CONFIG_DIR` | = `DISPATCH_DATA_DIR` | config dir — settings, projects, agents, modes |
| `DISPATCH_MAX_ACTIVE_SESSIONS` | `6` | max concurrently-active chats — the DEFAULT only; **Settings → Context → Max active chats** overrides it and applies without a restart |
| `DISPATCH_TRUST_PROXY` | unset | upstreams allowed to set `X-Forwarded-For` — see [Behind a reverse proxy](#behind-a-reverse-proxy) |
| `DISPATCH_IPC` | unset | `1` makes the server accept `shutdown` on stdin (the launcher sets it) |
| `DISPATCH_HOME` | `%LOCALAPPDATA%\dispatch` | root for the whole installed layout |
| `DISPATCH_LOG_LEVEL` | `info` | server log level spec — `debug`, or `info,exec=debug` — see [Logs](#logs) |
| `DISPATCH_LOG_CONSOLE` | `info` | minimum level echoed to stdout/stderr (the file follows `DISPATCH_LOG_LEVEL`) |

To run the launcher against a checkout instead of the installed payload, pass
`--app-dir` rather than an env var: `python tools/app/launch.py --app-dir .`

Leaving `DISPATCH_CONFIG_DIR` unset gives the original single-root layout, byte for byte.

## Host mode

Dispatch binds to **loopback by default**. To reach the same control plane from a phone or
another laptop while the agents keep running on the box that owns the repos, explicitly
set `DISPATCH_HOST=0.0.0.0`. In that mode boot prints both addresses:

```
10:11:12.345 INFO  dispatch  listening  url=http://127.0.0.1:4318 ms=2140 dataDir=…
10:11:12.346 INFO  dispatch  host mode: also reachable on the LAN (sign-in enabled)  lan=["http://192.168.1.20:4318"]
```

Two things to know:

- **There is no authentication.** Anything that can reach the port can start a chat and
  approve a tool call, which means running commands as you. That's fine behind your own
  NAT and wrong on a network you don't control. Remove the override (or set
  `DISPATCH_HOST=127.0.0.1`) to return to loopback-only.
- **Only `localhost` gets the browser features.** Chromium treats `http://localhost` as a
  secure context and a LAN IP as insecure, so over `http://192.168.x.x` there is no
  service worker, no install prompt and no notifications — the API is withheld entirely.
  The app says so rather than showing dead buttons (Settings → Notifications). If you want
  those on another device, put the LAN origin behind HTTPS.

## Behind a reverse proxy

Putting Dispatch behind HAProxy, nginx, Caddy or a tunnel is the usual answer to the
second bullet above — it's how the LAN origin gets HTTPS, and with it the service worker,
the install prompt and notifications.

The cost is that every request now arrives from the proxy. Dispatch reads the peer address
for two things, and both go wrong quietly:

- **Active sessions** (Settings → Authentication) lists one row per device with where it
  is on the network. Behind a proxy every row shows the proxy's own address — eight
  sessions, all claiming `10.0.0.1`, "Local network". They look like perfectly ordinary
  LAN addresses, which is what makes this worth saying out loud: the panel whose job is to
  show you an unfamiliar device is the panel that stops being able to.
- **The refresh cookie's `Secure` attribute** is set when the request was HTTPS. Terminate
  TLS at the proxy and Dispatch sees plain HTTP on the back end, so it omits `Secure` on a
  cookie that does travel over TLS.

Both are fixed by the same two settings, one on each side.

**1. Make the proxy send the headers.** On pfSense's HAProxy package, that's the backend's
**Use "forwardfor" option** checkbox (`option forwardfor` in a hand-written config). For
HTTPS termination also send the scheme:

```haproxy
backend dispatch
    option forwardfor
    http-request set-header X-Forwarded-Proto https if { ssl_fc }
    server dispatch 10.0.0.50:4318
```

nginx: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` and
`proxy_set_header X-Forwarded-Proto $scheme;`. Caddy's `reverse_proxy` sends both already.

**2. Tell Dispatch which upstream to believe.** Either **Settings → Authentication →
Active sessions → Trusted proxies**, or `DISPATCH_TRUST_PROXY`. The setting wins; leaving
it empty defers to the variable, and `off` countermands one.

```
DISPATCH_TRUST_PROXY=10.0.0.1              # the proxy
DISPATCH_TRUST_PROXY=10.0.0.0/24,loopback  # a range, a list, proxy-addr keywords
DISPATCH_TRUST_PROXY=true                  # trust whatever connects (see below)
```

**It is off by default, and naming an address is the form to use.** `X-Forwarded-For` is
just a header the client sends. With `true`, anyone who can reach the port *directly* —
which in host mode is the whole LAN — can write their own address into your session list
and assert `X-Forwarded-Proto: https`, putting `Secure` on a cookie that then vanishes on
the next plaintext request. Naming the proxy means only the proxy is believed. `true` is
reasonable only where nothing but the proxy can route to the port at all (a container with
no published port, a loopback bind).

Fastify reads this at startup, so **a change needs a restart**; the settings panel says so
rather than pretending otherwise. Existing session rows keep the old address until each
one next refreshes — sign out and back in on a device to see it immediately. A value that
isn't an address is rejected by the panel, and ignored with a warning at boot rather than
crashing the server, so a typo can't leave you with an install that won't start.

When it is on, boot says so:

```
[dispatch] trusting X-Forwarded-For from 10.0.0.1
```

## Notifications

Three independent channels, in order of how far they reach:

| | Where it shows | Needs |
|---|---|---|
| **Attention badge** | top bar, in-app | nothing |
| **Desktop notifications** | your OS notification centre | one click to grant the browser permission |
| **Webhook** (ntfy / Pushover) | your phone, anywhere | a URL in Settings |

**Desktop notifications** fire on the same five Attention events as the webhook —
permission needed, question, waiting for input, task done, PR review activity — and only while the app *isn't*
focused, because with the window in front of you the badge already said it. Clicking one
focuses the app and jumps to the chat, scrolling the pending card into view; answering a
prompt in the app withdraws its toast so the notification centre never fills with
decisions you already made.

Dispatch asks once, from a card in the bottom-right corner — the permission prompt needs a
click, and an origin that asks on page load gets auto-blocked by Firefox. Dismissed it?
Settings (⚙) → Notifications → **Enable**. The same panel has the mute switch, which is
stored per browser rather than server-side, because the underlying permission is granted
per browser and "on" can't honestly mean anything else.

Projects, agents, modes, and settings are plain files under `.data/` and editable in the UI.
SubApp definitions live on the project (or its `.dispatch/project.yaml`) — adjust the run
commands and ports per repo.

## Logs

The server writes one structured log per instance: `<dataDir>/server.log`, one JSON object
per line (`time`, `level`, `scope`, `msg`, `pid`, plus `chatId` / `projectId` / `reqId` and
whatever the call site measured — `ms`, `cmd`, `exitCode`, an `err` with name, message, code
and stack frames). It rotates at 5 MB keeping `server.log.1`–`.3`, so it never takes more
than 20 MB. At the default `info` level a healthy idle server writes a few lines per boot.

Read it with the CLI, which reads the files directly and so works with the server down:

```
pnpm dispatch logs --since 1h --level warn       # last hour of warnings and errors
pnpm dispatch logs --chat <chatId> --since 1d    # everything about one chat
pnpm dispatch logs -f                            # follow live
pnpm dispatch logs --json --scope exec           # NDJSON for jq / agents
pnpm dispatch logs files                         # what exists, sizes, paths
```

It prints which instance it read on stderr. `--instance stable|dev` or `--data-dir` choose;
the default is `DISPATCH_DATA_DIR` (set inside every Dispatch chat, so an agent reads the
instance it runs under), else the installed app, else this checkout's `.data`.

Raise the level of a **running** server without a restart — the server polls the override
file every 5s, and the override always lapses (default 1h, at most 24h):

```
pnpm dispatch logs level exec=debug --for 30m    # every git/gh spawn
pnpm dispatch logs level reset
```

The owner can do the same from the app (`PUT /api/logs/level`), and read the log through
`GET /api/logs` — owner only; viewers, members and integration tokens are refused.

`crash.log`, `perf.log` and `requests.log` are still written beside it exactly as before;
their events are also copied into `server.log` (scopes `crash`, `perf`, `http`), so it is the
one place to look first. `boot-<port>.log` in the install root still holds the console echo
of the current boot only.

## Tests
```
pnpm -C dispatch test
```
