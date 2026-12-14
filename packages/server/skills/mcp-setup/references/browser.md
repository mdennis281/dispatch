# The bundled browser MCPs

Dispatch ships two browser servers. You do **not** add them under `mcpServers`,
and you do not need `npx` — they are dependencies of Dispatch itself, spawned
with `node` off disk.

They exist because `run_subapp` returns a URL and an agent has no way to open
one. Without them, "build this component then validate it visually" ends with
the agent reading its own diff and calling it done.

| Server | Reach for it when | Tools |
| --- | --- | --- |
| `playwright` | "Is it **right**?" — is the element there, does it say the right thing, does the flow work. Its `browser_snapshot` is an accessibility tree, which answers most UI questions for a fraction of a screenshot's context. | 24 |
| `chrome-devtools` | "Then **why** is it wrong?" — console errors, the network waterfall, performance traces, a Lighthouse audit. Things an a11y tree cannot show you. | 29 |

Use the snapshot first and the screenshot when the question is genuinely visual
(spacing, colour, overlap). A screenshot's token cost scales with its
dimensions, so it is the expensive answer, not the default one.

## Turning them on

Nothing, usually. The default is `auto`: **both** servers are injected into any
project that declares a sub-app with a `url` — the signal that there is
something to point a browser at. A backend-only repo gets neither and pays no
context for them.

To override, add a `browser:` block to `.dispatch/project.yaml`:

```yaml
browser: off                  # never inject one
browser: [playwright]         # just this one, gate ignored
browser:                      # long form
  servers: [playwright, chrome-devtools]
  headless: false             # watch it work (default: headless)
  viewport: "1440x900"        # default 1280x800
  engine: chrome              # chrome | chromium | firefox | webkit | msedge
  preview: false              # close the live-preview port (default: on)
```

## Where they run

`browser.location` decides which MACHINE the browser runs on:

```yaml
browser:
  location: terminal      # default: wherever this chat's terminals run
  # location: local       # always on the Dispatch host
  # location: remote-host/cvx-mac   # always on that machine
```

- **`terminal` (the default).** A chat whose terminals run on another machine
  (a terminal backend such as `remote-host/cvx-mac`) gets its browser there
  too. A dev server it started on that machine answers on `localhost` as-is.
  If that backend cannot host processes, the browser stays local.
- **A named machine is never swapped for a local browser.** While it is
  offline, each browser call fails and says why.
- **Per chat:** `PUT /api/chats/:id` with `{ "mcpLocations": { "playwright": "local" } }`.
  This beats the project setting, and it takes effect on the chat's next session.
- **Other stdio servers** under `mcpServers` take the same values as a
  `location:` key. Their default is `local`, because their commands and paths
  are this machine's.

`browser: off` is written as YAML's `off`, which the parser resolves to boolean
`false` before any schema sees it. That spelling is handled deliberately — don't
"fix" it to a string.

## Two defaults that are not the packages' own

**Headless.** Both packages launch *headed*. On a box running several agents in
parallel that means windows stealing focus every time one looks at something,
and on a headless server it means the tool just fails.

**`engine: chrome` — the system Chrome, not Playwright's bundled Chromium.** The
bundled build is version-pinned to the `@playwright/mcp` release and is absent
until someone runs `playwright install`; the first tool call then fails with
`Browser "chrome-for-testing" is not installed`. This was verified on a machine
with five cached Chromium builds that still lacked the pinned one. Since
`chrome-devtools` requires system Chrome anyway, defaulting to it makes the whole
feature work with no download. Set `engine: chromium` (or `firefox`/`webkit`) if
you want a hermetic, version-pinned browser — then run
`pnpm exec playwright install <engine>` once.

## Why these need no port lease

[per-worktree.md](per-worktree.md) warns that a browser-fronting server which
finds a healthy instance on "its" port will **adopt** it, so a second worktree
drives the first one's browser and reports success against the wrong code.

These two escape that without a lease: each session spawns its own stdio
process, and `--isolated` gives each an ephemeral profile with a debugging port
chosen by the launcher. There is no fixed port to collide on. A browser server
you configure *yourself* still needs the lease — this exemption is theirs, not a
general rule.

## Live preview

The human can watch the agent's browser from a Dispatch pane and take control
of it. The agent's server is untouched: it still launches its own Chrome over
its own pipe with the same flags. The shim fronting it adds one extra LOOPBACK
`--remote-debugging-port` at spawn, published in
`<tmp>/dispatch-browser-mcp/<chatId>/preview-<server>.json`. Dispatch attaches a
second CDP client to it only while someone is watching. Chromium-family engines
only (no preview on `firefox`/`webkit`), local placement only, and
`preview: false` closes the port entirely. Protocol:
`packages/shared/src/browser-preview.ts`.

Where to find it: a **Live** badge in the chat header while the chat's browser
is up, and a **Watch live** button on each `playwright`/`chrome-devtools` tool
row. It opens a pane beside the transcript (a full-screen sheet on a phone),
which can be popped out into its own window. Every viewer starts watch-only;
**Take control** in its toolbar forwards clicks and keys to the page, and is
open to any viewer at any time. Holding Esc for 700 ms gives control back.

### Handing the browser to the human: `request_browser_takeover`

When a step needs a person — a login, a captcha, a 2FA prompt, picking
something by eye — the agent calls
`mcp__dispatch-confirm__request_browser_takeover({ reason, server? })`:

- `reason` (≤ 300 chars) is written for the human. It appears on a chat card,
  in the Attention Queue and over the live browser.
- `server` is only needed when both browsers are open.
- The call blocks until the human picks **Done — hand back** or
  **I can't do this**, either with an optional note. It returns
  `{ outcome: "done" | "cant", server, note }`.
- **Open the page first.** The human drives whatever page the browser is on.
- **Re-read the page afterwards.** The human may have navigated, logged in or
  opened tabs, so element refs from before the handover are stale. Take a
  `browser_snapshot` / `take_snapshot` before acting again.

It refuses at once, without showing a card, when there is no local browser to
hand over: nothing opened yet, the browser closed, or a placed (remote)
browser. It is only offered to sessions that have a bundled browser with a
preview, so a project with `browser: off`, `preview: false` or a
`firefox`/`webkit` engine never sees it.

While the card is pending, the header badge becomes an accent **Take over**.
Every viewer of the chat shows the reason, and the viewer's Take-control
button is emphasised. The viewer's strip carries the same two buttons, so a
phone user inside the full-screen sheet can hand back without closing it. The
request grants nothing: control is the human's toggle either way. The card
rides the question channel, so a stopped turn, an ended session or a deleted
chat withdraws it, and the prominence goes with it.

## Overriding one

They are merged *underneath* a project's own `mcpServers`, so declaring a server
with the same name replaces it outright — the way to run one with flags Dispatch
doesn't expose:

```yaml
mcpServers:
  - name: chrome-devtools
    transport:
      type: stdio
      command: npx
      args: ["-y", "chrome-devtools-mcp@latest", "--browserUrl", "http://127.0.0.1:9222"]
```

Note that `chrome-devtools` is opted **out** of Google's usage-statistics
collection by default (it is opt-out, and Dispatch installed it on the user's
behalf). Replacing the server this way opts back in unless you set
`CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS`.
