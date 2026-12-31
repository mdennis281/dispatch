/** Files on the server's disk: the path picker and the explorer. */
import type {
  FsEntry,
  FsListing,
  FsDetails,
  FsRoot,
  FsPlatform,
  FsSelectKind,
  FsMutation,
  FsMutationResult,
} from "@dispatch/shared";
import { FsDetailsSchema, FsListingSchema, FsMutationResultSchema } from "@dispatch/shared";
import { get, post, qs, request } from "./http.js";

/** One candidate from the file-path picker (mirrors the server IndexedFile). */
export interface IndexedFile {
  /** Repo-relative, forward-slashed — what the picker SHOWS. */
  rel: string;
  /** Absolute, server-native separators — what gets inserted. */
  abs: string;
}

/** Response of the file-path search (mirrors the server /api/files payload). */
export interface FileSearchResult {
  /** The chat's working directory the paths are rooted at. */
  root: string;
  files: IndexedFile[];
}

/**
 * What's at a filesystem path right now (mirrors the server /api/fs/probe
 * payload). The new-project form asks before it lets you create anything: an
 * existing checkout, an empty directory and a path that doesn't exist yet are
 * three different setups, and only the server can tell them apart.
 */
export interface PathProbe {
  /** The path as resolved by the server (absolute, forward-slashed). */
  path: string;
  /** The text sent was already absolute; a relative one resolves against the server. */
  absolute: boolean;
  exists: boolean;
  isDirectory: boolean;
  /** Inside a git repo — resolved by walking up, so a nested path counts. */
  isGit: boolean;
  /** The enclosing repo's top level, when `isGit`. */
  repoRoot: string | null;
  /** No code here yet: empty, or holding only `.git`/`.dispatch`. */
  empty: boolean;
  /** The immediate parent exists — i.e. only this directory has to be created. */
  parentExists: boolean;
  /** Nearest existing ancestor — null when even the drive/root is missing. */
  existingParent: string | null;
  /** The repo's already-committed `.dispatch/project.yaml`, verbatim, if it has one. */
  dispatchConfig: string | null;
  /** That manifest's `name:` / `worktreeRoot:` — what the project will actually have. */
  dispatchName: string | null;
  dispatchWorktreeRoot: string | null;
}

/* file-path picker (the browser can't see the filesystem; the server can) */
export const files = {
  /**
   * Files in the chat's working directory matching `q`, ranked. `root` is that
   * directory, echoed back so a caller can tell repo-relative from absolute.
   */
  search: (chatId: string, q = "", limit?: number) =>
    get<FileSearchResult>(`/api/files${qs({ chatId, q, limit })}`),
  /**
   * The same search rooted at a PROJECT's checkout, for the command palette —
   * which is reachable with no chat open, and is the first thing you touch
   * after switching projects.
   */
  searchProject: (projectId: string, q = "", limit?: number) =>
    get<FileSearchResult>(`/api/files${qs({ projectId, q, limit })}`),
};

/* the filesystem itself — listings, stats, drives, and writes */
export const fs = {
  /**
   * Where to start. `home`/`projectsRoot`/`sep` are what the new-project form
   * has always read; `platform` and `roots` are what the explorer needs.
   *
   * `platform` is the SERVER's, and the client must use it for every path
   * computation — the browser's own platform is irrelevant to a disk it
   * cannot see, and a Windows browser pointed at a Linux Dispatch would
   * otherwise compute `C:`-shaped breadcrumbs for `/home/me`.
   *
   * `quick` leaves out the worktrees, which take seconds to list.
   */
  roots: (opts: { quick?: boolean } = {}) =>
    get<{
      home: string;
      projectsRoot: string;
      sep: string;
      platform: FsPlatform;
      roots: FsRoot[];
    }>(`/api/fs/roots${qs({ quick: opts.quick ? "true" : undefined })}`),
  /** What's at a path right now: exists / directory / git repo / has code. */
  probe: (path: string) => get<PathProbe>(`/api/fs/probe${qs({ path })}`),
  /** One directory's contents, with the stats every row shows. */
  list: (path: string, limit?: number) =>
    get<FsListing>(`/api/fs/list${qs({ path, limit })}`, FsListingSchema),
  /** The expensive facts for ONE path — ownership, mode, git authorship. */
  details: (path: string) => get<FsDetails>(`/api/fs/details${qs({ path })}`, FsDetailsSchema),
  /**
   * Walk `root` for names matching `q`. Bounded (results, visits, depth and
   * wall-clock) and never follows symlinks — see the service for why each
   * bound exists.
   */
  search: (
    root: string,
    q = "",
    opts: {
      limit?: number;
      select?: FsSelectKind;
      /** Dot-less, e.g. `["png","jpg"]`. */
      ext?: string[];
      showHidden?: boolean;
      includeIgnored?: boolean;
      /** Aborting also stops the walk on the server. */
      signal?: AbortSignal;
    } = {},
  ) =>
    request<{ root: string; results: FsEntry[] }>(
      "GET",
      `/api/fs/search${qs({
        root,
        q,
        limit: opts.limit,
        select: opts.select,
        ext: opts.ext?.join(","),
        showHidden: opts.showHidden ? "true" : undefined,
        includeIgnored: opts.includeIgnored ? "true" : undefined,
      })}`,
      undefined,
      { signal: opts.signal },
    ),
  /**
   * Every write, behind one call. Resolves even when the mutation failed —
   * the result carries per-path errors, because "two of five files were
   * locked" is information a thrown error would destroy.
   */
  mutate: (m: FsMutation) => post<FsMutationResult>("/api/fs/mutate", m, FsMutationResultSchema),
};
