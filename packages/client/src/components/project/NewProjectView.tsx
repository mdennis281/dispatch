/**
 * NewProjectView — the full-bleed "set up a project" page.
 *
 * This replaced a 560px dialog, and the swap was about what the flow is FOR
 * rather than about roominess. A dialog asks you to fill in a record. This asks
 * you to start a project: you name it, you watch the config it implies take
 * shape beside you, and you hand the rest to an agent that can read the repo you
 * pointed at. That's two halves of one job, and the second half only makes sense
 * if you can see the first half's output — hence form left, `project.yaml` right.
 *
 * Three things carry the page:
 *
 *   - **Derivation.** Type a name, get a directory. Every field that can be
 *     inferred from another is, and stops the moment you correct it (see
 *     `newProjectDraft`). The form should be a name and a glance, not a form.
 *   - **A live manifest.** The right pane is `renderManifestYaml` — the exact
 *     function the server writes the file with. What you read is what lands.
 *   - **A hand-off, not a finish line.** "Finish with AI" saves the little the
 *     form knows and opens a chat briefed to do the rest: find the sub-apps,
 *     read the scripts, write the instructions. The form deliberately doesn't
 *     ask for what an agent can read off disk in a minute.
 *
 * The page also has to know things a browser can't: whether the directory
 * exists, whether it's already a repo, whether it has code in it. That's the
 * `/api/fs/probe` call behind the status line under the path field — and it's
 * what turns "create" into either adopting a checkout or `git init`-ing a new
 * one, said out loud before you press anything.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  Check,
  FileCog,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Info,
  Plus,
  Sparkles,
  TriangleAlert,
  Trash2,
} from "lucide-react";
import {
  CONFIG_DIR_NAME,
  MANIFEST_FILE,
  projectToManifest,
  renderManifestYaml,
  type WorkflowConfig,
} from "@dispatch/shared";
import { Field, TextInput, InlineError } from "../sidebar/Modal.js";
import { Button } from "../ui/Button.js";
import { IconButton } from "../ui/IconButton.js";
import { SectionLabel } from "../ui/Panel.js";
import { Spinner } from "../ui/Spinner.js";
import { WorkflowProfilePicker } from "../config/WorkflowProfilePicker.js";
import { TaskLauncher } from "../tasks/TaskLauncher.js";
import { ManifestPreview } from "./ManifestPreview.js";
import { pickOnePath } from "../files/filePicker.js";
import { api, type PathProbe } from "../../lib/api.js";
import { cn } from "../../lib/cn.js";
import { useProjects } from "../../stores/projects.js";
import { selectProject } from "../../stores/navigation.js";
import { useNotices } from "../../stores/notices.js";
import { useView } from "../../stores/view.js";
import {
  DEFAULT_WORKTREE_ROOT,
  draftReady,
  draftToProject,
  emptyDraft,
  emptySubApp,
  resolvedWorktreeRoot,
  withName,
  withPath,
  type NewProjectDraft,
  type SubAppDraft,
} from "./newProjectDraft.js";
import { useRegisteredProviders } from "../../lib/providerAvailability.js";

/* ------------------------------------------------------------------ pieces */

/** A titled block of the form. Sections, not a wall of inputs. */
function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section className="space-y-2.5">
      <div className="flex items-baseline gap-2">
        <SectionLabel className="px-0">{title}</SectionLabel>
        {hint && <span className="min-w-0 text-2xs text-faint">{hint}</span>}
      </div>
      {children}
    </section>
  );
}

/** Tone of the line under the path field. */
type ProbeTone = "info" | "ok" | "warn";

/**
 * What the probe means, in a sentence.
 *
 * Every branch here is a genuinely different setup, and saying which one you're
 * in BEFORE the button is pressed is the whole point: "this directory doesn't
 * exist yet — it'll be created and initialized as a git repo" is information you
 * want while you can still change the path.
 *
 * It reports, it doesn't decide. Whether `git init` actually runs is settled
 * server-side at create time, because this verdict is as old as the last
 * keystroke and the disk can move underneath it.
 */
function describeProbe(probe: PathProbe | null): { tone: ProbeTone; text: string } {
  if (!probe) return { tone: "info", text: "Checking…" };
  // A relative path resolves against the SERVER's working directory, which is
  // never what someone typing a project directory meant — and it would put a new
  // repo inside the Dispatch install. Refused, with the resolution shown so the
  // reason is obvious.
  if (!probe.absolute) {
    return {
      tone: "warn",
      text: `Use an absolute path — this one resolves against the server, to ${probe.path}.`,
    };
  }
  if (!probe.exists) {
    // `repoRoot` is set for a path that doesn't exist yet but sits inside a repo:
    // creating it would nest a second repo inside the first.
    if (probe.repoRoot) {
      return {
        tone: "ok",
        text: `Inside the existing repo at ${probe.repoRoot} — that repo is used as-is; no new one is created here.`,
      };
    }
    return {
      tone: "info",
      text:
        "Doesn't exist yet — it'll be created here and initialized as a git repo" +
        // `parentExists` is the honest signal: `existingParent` is non-null
        // whenever ANY ancestor exists, which is nearly always.
        (probe.parentExists
          ? "."
          : probe.existingParent
            ? `, along with the folders under ${probe.existingParent}.`
            : ". Its parent folders don't exist and can't be created — check the drive."),
    };
  }
  if (!probe.isDirectory) {
    return { tone: "warn", text: "That's a file, not a directory. Pick a folder." };
  }
  if (probe.dispatchConfig) {
    return {
      tone: "ok",
      text: "This repo already carries a Dispatch config — it wins over this form, so the fields it owns are read from the file instead.",
    };
  }
  if (probe.isGit) {
    const nested = probe.repoRoot && probe.repoRoot !== probe.path;
    if (nested) {
      return {
        tone: "ok",
        text: `Inside the existing repo at ${probe.repoRoot} — that repo is used as-is; no new one is created here.`,
      };
    }
    return {
      tone: "ok",
      text: probe.empty
        ? "An empty git repo — the agent will set it up from scratch."
        : "An existing git repo. Nothing here gets restructured; the agent reads it.",
    };
  }
  return {
    tone: "info",
    text: probe.empty
      ? "An empty folder — `git init` will run here, since worktrees and diffs need a repo."
      : "A folder with files but no git repo. `git init` will run here (it only adds `.git/`); nothing else is touched.",
  };
}

const TONE_CLS: Record<ProbeTone, string> = {
  info: "text-faint",
  ok: "text-success",
  warn: "text-warn",
};

const TONE_ICON: Record<ProbeTone, typeof Info> = {
  info: Info,
  ok: Check,
  warn: TriangleAlert,
};

/* -------------------------------------------------------------------- page */

export interface NewProjectViewProps {
  /**
   * Rendered as the last step of first-run setup rather than as a view of a
   * running app (see `setup/SetupWizard.tsx`).
   *
   * It changes what the page CLAIMS, not what it does: the same form, the same
   * manifest preview, the same two ways to finish. What differs is that there is
   * no app behind it yet — so "New project" is the wrong title, and the back
   * arrow has to go to the previous STEP instead of to a chat list that would be
   * empty.
   */
  setup?: boolean;
  /** Where the back arrow goes. Defaults to closing the view. */
  onBack?: () => void;
  /**
   * What "finished" means. Defaults to returning to the chat view.
   *
   * Awaited, and allowed to throw: in setup it marks the install configured
   * server-side, and a failure there must keep the wizard up rather than drop
   * someone into an app that will ask them to set it up again next load.
   */
  onDone?: () => void | Promise<void>;
}

export function NewProjectView({ setup = false, onBack, onDone }: NewProjectViewProps = {}) {
  const setView = useView((s) => s.setView);
  const pushToast = useNotices((s) => s.push);

  const [draft, setDraft] = useState<NewProjectDraft>(emptyDraft);
  const [projectsRoot, setProjectsRoot] = useState("");
  const [home, setHome] = useState<string | null>(null);
  const [probe, setProbe] = useState<PathProbe | null>(null);
  const [probing, setProbing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Where this human keeps projects, learned from the ones they already have.
  // Until it arrives the name→path derivation has no root to hang off, so the
  // path field simply stays empty rather than suggesting something wrong.
  useEffect(() => {
    let live = true;
    void api.fs
      .roots({ quick: true })
      .then((r) => {
        if (!live) return;
        setProjectsRoot(r.projectsRoot);
        setHome(r.home);
        // A name typed before the roots landed still gets its path.
        setDraft((d) => (d.name && !d.repoPath ? withName(d, d.name, r.projectsRoot) : d));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  // Probe the path, debounced. Every keystroke in a path field is a different
  // question for the disk, but only the one you stop typing on matters.
  const probeSeq = useRef(0);
  useEffect(() => {
    const path = draft.repoPath.trim();
    if (!path) {
      setProbe(null);
      setProbing(false);
      return;
    }
    setProbing(true);
    const seq = ++probeSeq.current;
    const t = setTimeout(() => {
      void api.fs
        .probe(path)
        .then((p) => {
          // Out-of-order responses would flash the wrong verdict; only the
          // newest request is allowed to write.
          if (seq !== probeSeq.current) return;
          setProbe(p);
          setProbing(false);
        })
        .catch(() => {
          if (seq !== probeSeq.current) return;
          setProbe(null);
          setProbing(false);
        });
    }, 220);
    return () => clearTimeout(t);
  }, [draft.repoPath]);

  // Adopting a repo that already has a manifest: show ITS values, because those
  // are the ones the project will have — the loader merges the manifest over the
  // stored record, so a disabled field still holding whatever was typed before
  // would describe a project that isn't about to exist.
  const adoptedName = probe?.dispatchName ?? null;
  const adoptedWorktreeRoot = probe?.dispatchWorktreeRoot ?? null;
  useEffect(() => {
    if (!adoptedName && !adoptedWorktreeRoot) return;
    setDraft((d) => {
      const next = {
        ...d,
        ...(adoptedName ? { name: adoptedName } : {}),
        ...(adoptedWorktreeRoot ? { worktreeRoot: adoptedWorktreeRoot } : {}),
      };
      return next.name === d.name && next.worktreeRoot === d.worktreeRoot ? d : next;
    });
    // `probe` too: a path edit renames the draft, and probing the same repo again
    // finds the same manifest, so the two values alone would never re-apply it.
  }, [probe, adoptedName, adoptedWorktreeRoot]);

  const patch = (p: Partial<NewProjectDraft>) => setDraft((d) => ({ ...d, ...p }));
  const patchRow = (key: string, p: Partial<SubAppDraft>) =>
    setDraft((d) => ({
      ...d,
      subApps: d.subApps.map((r) => (r.key === key ? { ...r, ...p } : r)),
    }));

  const ready = draftReady(draft);
  const verdict = describeProbe(probe);
  // Only a SETTLED verdict blocks. Mid-probe the verdict still describes the
  // previous path, and a button that disables itself on a stale answer is worse
  // than one that lets the server say no.
  const blocked = !probing && verdict.tone === "warn";
  // "Finish with AI" opens a chat, and a chat needs a provider that can run.
  // Only judged once the list has loaded — an unasked list is not an empty one.
  const providers = useRegisteredProviders();
  const noProvider = providers.loaded && !providers.harnesses.some((h) => h.runtime.available);
  const VerdictIcon = TONE_ICON[verdict.tone];

  /**
   * The repo brought its own committed `.dispatch/project.yaml`.
   *
   * That file is the source of truth: the loader merges it OVER the stored
   * record on every config load, so `name`, `worktreeRoot`, `workflow` and
   * `subApps` come from it no matter what this form sends. Collecting those
   * answers anyway and dropping them on save is the worst version of this — so
   * the controls it owns go read-only and the preview shows the real file.
   */
  const adoptedConfig = !probing ? (probe?.dispatchConfig ?? null) : null;
  /** Marks the fields the repo's own manifest owns, wherever one is in force. */
  const ownedHint = adoptedConfig ? "from project.yaml" : undefined;

  // The live manifest — the same two functions the server writes the file with.
  // An empty name renders as an empty name (`name: ""`) rather than a stand-in:
  // this pane's whole claim is that it shows the file, and a made-up default
  // would be the one line on it that isn't true. When the repo already has a
  // manifest, the file it shows is that one, verbatim.
  const draftYaml = useMemo(
    () => renderManifestYaml(projectToManifest(draftToProject(draft))),
    [draft],
  );
  const yaml = adoptedConfig ?? draftYaml;

  // Where task worktrees actually land, and whether that's inside the checkout —
  // which is what decides whether the warning below applies at all.
  const resolvedWorktree = resolvedWorktreeRoot(draft.repoPath, draft.worktreeRoot);
  const repoPrefix = draft.repoPath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const worktreeInsideRepo = !!repoPrefix && resolvedWorktree.startsWith(`${repoPrefix}/`);
  // The layout the warning points at: a sibling named after the repo, which is
  // what this project itself uses. Offered as a concrete value rather than
  // "put it somewhere else" so fixing it is a paste, not a decision.
  const siblingWorktreeRoot = `../${repoPrefix.split("/").pop() || "repo"}-worktrees`;

  const configRoot = (probe?.repoRoot ?? draft.repoPath.trim()).replace(/\/+$/, "");
  const manifestPath = configRoot
    ? `${configRoot}/${CONFIG_DIR_NAME}/${MANIFEST_FILE}`
    : `${CONFIG_DIR_NAME}/${MANIFEST_FILE}`;

  /**
   * Save the project exactly as the form has it — no more. Shared by both exits:
   * the AI hand-off calls it to get a project id to launch into, and "Create
   * without AI" calls it on its own. Either way what gets stored is the draft,
   * so the manifest on disk matches the preview that was on screen.
   *
   * Exactly one project, always carrying the CURRENT draft. Both of those need
   * saying, because "Finish with AI" is two steps and only the second one can
   * fail on its own:
   *
   *   - A second call while the first POST is still in flight (the other button
   *     is still live at that moment) awaits the same promise instead of
   *     creating a twin at the same path.
   *   - A call after one already succeeded — the retry after a failed launch —
   *     UPDATES that project rather than skipping the write. Skipping was the
   *     tempting version and it's wrong: you fix the thing the error was about,
   *     press the button again, and the fix never reaches the server while the
   *     preview beside you keeps showing it.
   */
  const createdRef = useRef<string | null>(null);
  const inFlightRef = useRef<Promise<string> | null>(null);
  const createProject = useCallback(async (): Promise<string> => {
    if (inFlightRef.current) return inFlightRef.current;
    const body = draftToProject(draft);
    const run = (async () => {
      const existing = createdRef.current;
      const saved = existing
        ? await api.projects.update(existing, body)
        : await api.projects.create({
            ...body,
            // Always asked for; the server only acts when the path isn't inside
            // a repo yet, so this can't disturb a checkout you're adopting.
            initRepo: true,
          });
      createdRef.current = saved.id;
      useProjects.getState().upsertProject(saved);
      selectProject(saved.id);
      return saved.id;
    })();
    inFlightRef.current = run;
    setCreating(true);
    try {
      return await run;
    } finally {
      inFlightRef.current = null;
      setCreating(false);
    }
  }, [draft]);

  /**
   * Where both exits land. Awaited rather than fired-and-forgotten, so a setup
   * host whose "mark this install configured" write fails reports it here — in
   * the error slot under the buttons — instead of navigating away from the only
   * screen that could have said so.
   */
  const finish = useCallback(async () => {
    if (onDone) await onDone();
    else setView("chat");
  }, [onDone, setView]);

  const createOnly = useCallback(async () => {
    if (!ready || creating || blocked) return;
    setError(null);
    try {
      await createProject();
      pushToast({ level: "info", text: `Created ${draft.name.trim()}` });
      await finish();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [ready, creating, blocked, createProject, draft.name, pushToast, finish]);

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-app">
      {/* page header — the only chrome on this screen besides the top bar */}
      <div className="flex h-12 shrink-0 items-center gap-3 border-b border-line bg-surface px-4">
        <IconButton tip="Back" onClick={() => (onBack ? onBack() : setView("chat"))}>
          <ArrowLeft />
        </IconButton>
        <span className="flex size-6 shrink-0 items-center justify-center rounded-md text-accent [&_svg]:size-3.5">
          <FolderPlus />
        </span>
        <div className="min-w-0">
          <h1 className="truncate text-base font-semibold text-primary">
            {setup ? "Your first project" : "New project"}
          </h1>
          <p className="mt-px truncate text-xs text-muted">
            {setup
              ? "Point Dispatch at a repository you already have, or a directory to create."
              : "Name it and point it at a directory — an agent finishes the rest."}
          </p>
        </div>
      </div>

      <div className="flex min-h-0 flex-1">
        {/* ------------------------------------------------------------ form */}
        <div className="flex min-w-0 flex-1 flex-col border-r border-line">
          <div className="cm-scroll min-h-0 flex-1 overflow-y-auto px-5 py-5">
            {/* The controls stop at a readable measure even when the column
                doesn't — a 900px-wide text input is worse, not better. */}
            <div className="mx-auto max-w-[640px] space-y-6">
              <Section title="Identity" hint="fill in either one and the other follows">
                <Field label="Name" required={!adoptedConfig} hint={ownedHint}>
                  <TextInput
                    autoFocus
                    value={draft.name}
                    disabled={!!adoptedConfig}
                    onChange={(e) =>
                      setDraft((d) => withName(d, e.target.value, projectsRoot))
                    }
                    placeholder="Acme Billing"
                  />
                </Field>

                <Field
                  label="Project directory"
                  required
                  hint={draft.touched.repoPath ? "edited" : "auto"}
                >
                  {/* Typing an absolute path from memory is the one step of this
                      form with no feedback until you get it wrong, and the OS
                      file dialog can't help — it hands a web page a basename,
                      never a path. Browse is the server-side picker. */}
                  <div className="flex gap-1.5">
                    <TextInput
                      mono
                      className="min-w-0 flex-1"
                      value={draft.repoPath}
                      onChange={(e) => setDraft((d) => withPath(d, e.target.value, home))}
                      placeholder={projectsRoot ? `${projectsRoot}/acme-billing` : "…/acme-billing"}
                    />
                    <Button
                      size="md"
                      leftIcon={<FolderOpen />}
                      onClick={async () => {
                        const picked = await pickOnePath({
                          select: "directory",
                          title: "Choose the project directory",
                          // Open where the path already points, else where this
                          // human keeps their projects.
                          initialPath: draft.repoPath.trim() || projectsRoot || undefined,
                        });
                        if (picked) setDraft((d) => withPath(d, picked, home));
                      }}
                    >
                      Browse
                    </Button>
                  </div>
                </Field>

                {draft.repoPath.trim() && (
                  <div
                    className={cn(
                      "flex items-start gap-1.5 text-xs leading-snug [&_svg]:mt-px [&_svg]:size-3.5 [&_svg]:shrink-0",
                      TONE_CLS[probing ? "info" : verdict.tone],
                    )}
                  >
                    {probing ? <Spinner size={12} /> : <VerdictIcon />}
                    <span className="min-w-0">{probing ? "Checking…" : verdict.text}</span>
                  </div>
                )}

                {/* The repo's committed manifest overrides the stored record on
                    every config load, so the fields it owns can't be answered
                    here — and a form that took the answers anyway and dropped
                    them on save would be the worst version of this. They go
                    read-only, and the pane on the right shows the real file. */}
                {adoptedConfig && (
                  <div className="flex items-start gap-1.5 rounded-md border border-accent-line bg-accent-ghost px-2.5 py-2 text-xs leading-snug text-secondary [&_svg]:mt-px [&_svg]:size-3.5 [&_svg]:shrink-0">
                    <FileCog className="text-accent" />
                    <span className="min-w-0">
                      Name, worktree root, workflow and apps come from this repo&rsquo;s committed{" "}
                      <span className="cm-mono">project.yaml</span> — shown on the right, and left
                      exactly as it is. Change them there (or in Project config) once the project
                      exists.
                    </span>
                  </div>
                )}
              </Section>

              <Section title="Git">
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Default branch" hint="diff / PR base">
                    <TextInput
                      mono
                      value={draft.defaultBranch}
                      onChange={(e) =>
                        patch({
                          defaultBranch: e.target.value,
                          touched: { ...draft.touched, defaultBranch: true },
                        })
                      }
                      placeholder="main"
                    />
                  </Field>
                  <Field
                    label="Worktree root"
                    required={!adoptedConfig}
                    hint={ownedHint ?? "relative to the repo"}
                  >
                    <TextInput
                      mono
                      value={draft.worktreeRoot}
                      disabled={!!adoptedConfig}
                      onChange={(e) =>
                        patch({
                          worktreeRoot: e.target.value,
                          touched: { ...draft.touched, worktreeRoot: true },
                        })
                      }
                      placeholder={DEFAULT_WORKTREE_ROOT}
                    />
                  </Field>
                </div>
                <p className="text-2xs leading-snug text-faint">
                  One directory per repo holding a subdirectory per branch — the convention
                  worktree tooling has settled on.
                  {draft.repoPath.trim() && (
                    <>
                      {" "}
                      Task worktrees land in{" "}
                      <span className="cm-mono text-muted">{resolvedWorktree}</span>
                      {worktreeInsideRepo ? "." : " — outside the repo, so git never sees it."}
                    </>
                  )}
                </p>
                {/* A root inside the checkout puts a full copy of the tree under
                    the tree, once per open task. Every recursive search then
                    walks all of them and reports each hit N times, and anything
                    that indexes or watches the repo pays the same. `.gitignore`
                    only quiets the tools that read it (git, ripgrep) — plain
                    grep, find, IDE indexers and glob-based tool configs don't.
                    A warning rather than a refusal because the layout is fine
                    for a small repo; it just has to be chosen knowing the cost,
                    which the old "one folder you can move as a unit" copy sold
                    as a feature. */}
                {worktreeInsideRepo && (
                  <div
                    className="flex items-start gap-1.5 text-xs leading-snug text-warn [&_svg]:mt-px [&_svg]:size-3.5 [&_svg]:shrink-0"
                    data-testid="worktree-inside-repo-warning"
                  >
                    <TriangleAlert />
                    <span className="min-w-0">
                      Inside the checkout. Each task worktree is a complete copy of the repo, so
                      grep, find and IDE search walk every copy and return each hit once per
                      worktree; indexers and file watchers pay the same. Listing{" "}
                      <span className="cm-mono">{draft.worktreeRoot || DEFAULT_WORKTREE_ROOT}</span>{" "}
                      in <span className="cm-mono">.gitignore</span> only helps the tools that
                      read it. A sibling directory such as{" "}
                      <span className="cm-mono">{siblingWorktreeRoot}</span> avoids all of it.
                    </span>
                  </div>
                )}
              </Section>

              <Section title="Workflow" hint="how change ships here">
                {/* `fromManifest` off: its footnote is about editing a file
                    that already exists ("your comments and key order are
                    preserved"), and here the file doesn't exist yet — the
                    preview beside it says where this lands far better. */}
                <WorkflowProfilePicker
                  value={draft.workflow}
                  onChange={(w: WorkflowConfig) => patch({ workflow: w })}
                  fromManifest={false}
                  disabled={creating || !!adoptedConfig}
                />
              </Section>

              <Section
                title="Apps"
                hint={ownedHint ?? "optional — the agent finds these by reading the repo"}
              >
                <div className={cn("space-y-1.5", adoptedConfig && "pointer-events-none opacity-50")}>
                  {draft.subApps.map((r) => (
                    <div
                      key={r.key}
                      className="grid grid-cols-[1fr_1.3fr_1.2fr_0.7fr_auto] items-center gap-1.5"
                    >
                      <TextInput
                        value={r.name}
                        onChange={(e) => patchRow(r.key, { name: e.target.value })}
                        placeholder="web"
                      />
                      <TextInput
                        mono
                        value={r.path}
                        onChange={(e) => patchRow(r.key, { path: e.target.value })}
                        placeholder="apps/web"
                      />
                      <TextInput
                        mono
                        value={r.dev}
                        onChange={(e) => patchRow(r.key, { dev: e.target.value })}
                        placeholder="pnpm dev"
                      />
                      <TextInput
                        mono
                        value={r.ports}
                        onChange={(e) => patchRow(r.key, { ports: e.target.value })}
                        placeholder="5173"
                      />
                      <IconButton
                        size="sm"
                        tip="Remove"
                        onClick={() =>
                          setDraft((d) => ({
                            ...d,
                            subApps:
                              d.subApps.length > 1
                                ? d.subApps.filter((x) => x.key !== r.key)
                                : [emptySubApp()],
                          }))
                        }
                      >
                        <Trash2 />
                      </IconButton>
                    </div>
                  ))}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    variant="subtle"
                    leftIcon={<Plus />}
                    disabled={!!adoptedConfig}
                    onClick={() =>
                      setDraft((d) => ({ ...d, subApps: [...d.subApps, emptySubApp()] }))
                    }
                  >
                    Add app
                  </Button>
                  <span className="text-2xs text-faint">
                    Name + path are required per row; empty rows are ignored.
                  </span>
                </div>
              </Section>
            </div>
          </div>

          {/* ------------------------------------------------------- hand-off */}
          <div className="shrink-0 border-t border-line bg-surface px-5 py-3.5 [&>*]:mx-auto [&>*]:max-w-[640px]">
            <div className="mb-2 flex items-center gap-2 [&_svg]:size-3.5">
              <Sparkles className="shrink-0 text-accent" />
              <span className="text-sm font-semibold text-primary">Finish with AI</span>
              <span className="ml-auto min-w-0 truncate text-2xs text-faint">
                saves this config, then opens a chat that completes it
              </span>
            </div>
            {error && (
              <div className="mb-2">
                <InlineError message={error} />
              </div>
            )}
            <TaskLauncher
              taskId="project:setup"
              projectId={null}
              resolveProjectId={createProject}
              submitLabel="Finish with AI"
              bare
              dense
              disabled={creating}
              blockedReason={
                !ready
                  ? "Give the project a name and a directory to enable this."
                  : blocked
                    ? verdict.text
                    : noProvider
                      ? "No agent runtime is available, so there's nothing to finish it with. Enable a provider plugin in Settings → Plugins, or create the project without AI."
                      : undefined
              }
              secondary={
                <Button
                  variant="default"
                  leftIcon={creating ? <Spinner size={12} /> : <FolderGit2 />}
                  disabled={!ready || creating || blocked}
                  onClick={() => void createOnly()}
                >
                  Create without AI
                </Button>
              }
              onLaunched={() => {
                void finish().catch((e: unknown) =>
                  setError(e instanceof Error ? e.message : String(e)),
                );
              }}
            />
          </div>
        </div>

        {/* ------------------------------------------------------------- yaml */}
        {/* Sized as a companion, not a co-equal: the file is short, and giving
            it more than half the window just makes it look mostly empty.

            And GONE below `lg`, because `min-w-[340px]` beats `w-[44%]` the
            moment the window is narrower than ~773px: at a 390px phone the
            preview claimed 340 of 390 and left the form — every field, Browse,
            and both finish actions — about 50px. The form is the load-bearing
            half; the preview is a reassurance you can do without. This screen
            was survivable that way while it was opt-in from the project menu,
            but it is now also the mandatory, deliberately non-dismissible last
            step of first run, so a new install first opened on a phone could
            not get through setup at all. */}
        <ManifestPreview
          yaml={yaml}
          path={manifestPath}
          existing={!!adoptedConfig}
          className="hidden w-[44%] min-w-[340px] max-w-[760px] shrink-0 lg:flex"
        />
      </div>
    </div>
  );
}
