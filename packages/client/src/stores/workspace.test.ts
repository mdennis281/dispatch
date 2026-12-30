/**
 * What the Workspace page actually ASKS the server.
 *
 * The whole point of putting the sort and the facets in `RegistryQuery` is that
 * the controls describe one question the server answers — so the thing worth
 * testing here is the translation, not the rendering. Two rules in particular
 * are easy to break and quiet when broken:
 *
 *   - a tab must not send the OTHER tab's facets. The server returns nothing for
 *     a facet a catalog can't answer (deliberately — see registry.ts), so a
 *     leaked `unmerged` would empty the Terminals list with no error anywhere.
 *   - `archived: false` must survive as a value. It reads as falsy, and any
 *     `if (flag)` on the way out drops a filter the human switched on.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const worktreesList = vi.fn();
const terminalsList = vi.fn();
const killAll = vi.fn();
const prsList = vi.fn();
vi.mock("../lib/api.js", () => ({
  api: {
    worktrees: { list: (q: unknown) => worktreesList(q) },
    terminals: { list: (q: unknown) => terminalsList(q), killAll: (q: unknown) => killAll(q) },
    prs: { list: () => prsList() },
  },
}));

/** In-memory Storage stand-in — the node test env has no localStorage. */
function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
  } as Storage;
}

globalThis.localStorage = memoryStorage();
const { useWorkspace } = await import("./workspace.js");
const { usePrs } = await import("./prs.js");

const IDS = { projectId: "p1", chatId: "c1" };

beforeEach(() => {
  worktreesList.mockReset().mockResolvedValue([]);
  terminalsList.mockReset().mockResolvedValue([]);
  killAll.mockReset().mockResolvedValue({ killed: 0, ids: [] });
  prsList.mockReset().mockResolvedValue([]);
  usePrs.getState().hydrate([]);
  localStorage.clear();
  useWorkspace.setState({
    kind: "worktrees",
    scope: "chat",
    sort: "recent",
    filters: { active: false, hideArchived: false, unmerged: false, unattributed: false },
    q: "",
    worktrees: [],
    terminals: [],
    loading: false,
    killing: false,
    error: undefined,
  });
});

describe("workspace store — the query it sends", () => {
  it("sends the scope, the ids and the sort", async () => {
    useWorkspace.getState().setSort("name");
    await useWorkspace.getState().load(IDS);
    expect(worktreesList).toHaveBeenCalledWith({
      scope: "chat",
      projectId: "p1",
      chatId: "c1",
      sort: "name",
    });
  });

  it("sends only the visible tab's facets", async () => {
    useWorkspace.getState().toggleFilter("unmerged");
    useWorkspace.getState().toggleFilter("active");

    await useWorkspace.getState().load(IDS);
    expect(worktreesList.mock.calls[0]![0]).toMatchObject({ unmerged: true });
    expect(worktreesList.mock.calls[0]![0]).not.toHaveProperty("active");

    useWorkspace.getState().setKind("terminals");
    await useWorkspace.getState().load(IDS);
    expect(terminalsList.mock.calls[0]![0]).toMatchObject({ active: true });
    // The leak that would silently empty the list.
    expect(terminalsList.mock.calls[0]![0]).not.toHaveProperty("unmerged");
  });

  it("sends `archived: false` for 'hide archived' — a value, not an absence", async () => {
    useWorkspace.getState().setKind("terminals");
    useWorkspace.getState().toggleFilter("hideArchived");
    await useWorkspace.getState().load(IDS);
    expect(terminalsList.mock.calls[0]![0]).toMatchObject({ archived: false });
  });

  it("omits a facet that is off, rather than sending `false`", async () => {
    await useWorkspace.getState().load(IDS);
    expect(worktreesList.mock.calls[0]![0]).not.toHaveProperty("unmerged");
  });

  it("keeps `q` out of the FETCH — typing must not cost a request per keystroke", async () => {
    useWorkspace.getState().setQ("build");
    await useWorkspace.getState().load(IDS);
    expect(worktreesList.mock.calls[0]![0]).not.toHaveProperty("q");
  });

  it("reads the PRs a connect left out once, and again after a reconnect or when asked to", async () => {
    const { setKind, load } = useWorkspace.getState();
    setKind("prs");
    await load(IDS);
    // A change of scope or sort asks for a load too, and every PR is here by then.
    await load(IDS);
    expect(prsList).toHaveBeenCalledTimes(1);
    await load(IDS, { again: true });
    expect(prsList).toHaveBeenCalledTimes(2);
    usePrs.getState().hydrate([]);
    await load(IDS);
    expect(prsList).toHaveBeenCalledTimes(3);
    expect(worktreesList).not.toHaveBeenCalled();
    expect(terminalsList).not.toHaveBeenCalled();
  });
});

describe("workspace store — kill all", () => {
  it("kills with the SAME question the list is SHOWING, including the text box", async () => {
    useWorkspace.getState().setKind("terminals");
    useWorkspace.getState().toggleFilter("active");
    // `q` is applied client-side, so the visible list is narrower than the
    // fetched one — and the button counts what's VISIBLE. Killing without it
    // would stop shells the human had filtered out of sight.
    useWorkspace.getState().setQ("  build  ");
    killAll.mockResolvedValue({ killed: 2, ids: ["c1::a", "c1::b"] });

    const killed = await useWorkspace.getState().killAll(IDS);

    expect(killed).toBe(2);
    expect(killAll).toHaveBeenCalledWith({
      scope: "chat",
      projectId: "p1",
      chatId: "c1",
      sort: "recent",
      active: true,
      q: "build",
    });
    // A list left showing shells that no longer exist is worse than a spinner.
    expect(terminalsList).toHaveBeenCalledTimes(1);
    expect(useWorkspace.getState().killing).toBe(false);
  });

  it("reports a failure and clears `killing` rather than wedging the button", async () => {
    useWorkspace.getState().setKind("terminals");
    killAll.mockRejectedValue(new Error("nope"));

    expect(await useWorkspace.getState().killAll(IDS)).toBe(0);
    expect(useWorkspace.getState().killing).toBe(false);
    expect(useWorkspace.getState().error).toBe("nope");
  });
});

describe("workspace store — the project changing under it", () => {
  const shell = (id: string) => ({ id, name: id }) as never;

  it("drops the last project's rows at once, and its answer if that comes late", async () => {
    useWorkspace.setState({ kind: "terminals", scope: "project" });
    terminalsList.mockResolvedValueOnce([shell("a1")]);
    await useWorkspace.getState().load({ projectId: "a" });
    expect(useWorkspace.getState().terminals).toHaveLength(1);

    let late!: (rows: never[]) => void;
    terminalsList.mockReturnValueOnce(new Promise((done) => (late = done)));
    const again = useWorkspace.getState().load({ projectId: "a" });
    expect(useWorkspace.getState().terminals).toHaveLength(1);

    terminalsList.mockResolvedValueOnce([shell("b1"), shell("b2")]);
    const other = useWorkspace.getState().load({ projectId: "b" });
    expect(useWorkspace.getState().terminals).toEqual([]);
    await other;
    late([shell("a1")]);
    await again;
    expect(useWorkspace.getState().terminals.map((t) => t.id)).toEqual(["b1", "b2"]);
    expect(useWorkspace.getState().loading).toBe(false);
  });

  it("drops them on the PRs tab too, which has nothing to fetch", async () => {
    useWorkspace.setState({ kind: "terminals", scope: "project" });
    terminalsList.mockResolvedValueOnce([shell("a1")]);
    await useWorkspace.getState().load({ projectId: "a" });
    useWorkspace.getState().setKind("prs");
    await useWorkspace.getState().load({ projectId: "a" });
    expect(usePrs.getState().complete).toBe(true);
    expect(useWorkspace.getState().terminals).toHaveLength(1);

    await useWorkspace.getState().load({ projectId: "b" });
    expect(useWorkspace.getState().terminals).toEqual([]);
    expect(prsList).toHaveBeenCalledTimes(1);
  });

  it("reloads the project on screen when a kill for the last one finishes", async () => {
    useWorkspace.setState({ kind: "terminals", scope: "project" });
    terminalsList.mockImplementation(async (q: { projectId: string }) => [shell(`${q.projectId}1`)]);
    await useWorkspace.getState().load({ projectId: "a" });

    let done!: (r: { killed: number; ids: string[] }) => void;
    killAll.mockReturnValueOnce(new Promise((resolve) => (done = resolve)));
    const kill = useWorkspace.getState().killAll({ projectId: "a" });
    await useWorkspace.getState().load({ projectId: "b" });
    done({ killed: 1, ids: ["a1"] });
    await kill;
    expect(killAll.mock.calls[0]![0]).toMatchObject({ projectId: "a" });
    expect(useWorkspace.getState().terminals.map((t) => t.id)).toEqual(["b1"]);
  });
});

describe("workspace store — persistence", () => {
  const reload = async (saved?: object) => {
    localStorage.clear();
    if (saved) localStorage.setItem("dispatch:workspace.view", JSON.stringify(saved));
    vi.resetModules();
    return (await import("./workspace.js")).useWorkspace;
  };

  it("starts on the project", async () => {
    expect((await reload()).getState().scope).toBe("project");
  });

  // Every save wrote every field, so an old "chat" is the old default far more
  // often than a choice, and somebody who had only changed the tab kept it.
  it("moves an older save off the old default, and keeps a scope somebody chose", async () => {
    const old = { kind: "prs", scope: "chat", sort: "name", filters: {} };
    expect((await reload(old)).getState()).toMatchObject({ kind: "prs", scope: "project", sort: "name" });
    expect((await reload({ ...old, scope: "all" })).getState().scope).toBe("all");
  });

  it("keeps This chat once it has been picked", async () => {
    (await reload()).getState().setScope("chat");
    const saved = JSON.parse(localStorage.getItem("dispatch:workspace.view")!) as object;
    expect((await reload(saved)).getState().scope).toBe("chat");
  });

  it("restores kind, scope, sort and filters, and ignores junk from an older build", async () => {
    useWorkspace.getState().setKind("terminals");
    useWorkspace.getState().setScope("all");
    useWorkspace.getState().setSort("created");
    useWorkspace.getState().toggleFilter("active");

    const saved = JSON.parse(localStorage.getItem("dispatch:workspace.view")!);
    expect(saved).toMatchObject({ kind: "terminals", scope: "all", sort: "created" });
    expect(saved.filters.active).toBe(true);

    // A filter name this build has never heard of must not ride along into the
    // query string, where the server would 400 on it.
    localStorage.setItem(
      "dispatch:workspace.view",
      JSON.stringify({ kind: "terminals", scope: "all", sort: "nonsense", filters: { bogus: true } }),
    );
    vi.resetModules();
    const { useWorkspace: reloaded } = await import("./workspace.js");
    expect(reloaded.getState().sort).toBe("recent");
    expect(reloaded.getState().filters).toEqual({
      active: false,
      hideArchived: false,
      unmerged: false,
      unattributed: false,
    });
  });
});
