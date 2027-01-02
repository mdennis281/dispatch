import { describe, expect, it } from "vitest";
import { pulseAreas, type TouchedFile } from "./project-pulse-areas.js";

let n = 0;
const touched = (path: string, additions: number, over: Partial<TouchedFile> = {}): TouchedFile => ({
  path, additions, deletions: 0, sha: `c${n++}`, ts: 1, ...over,
});
const show = (files: TouchedFile[]) =>
  pulseAreas(files).map((a) => `${a.path || "(top)"}${a.rest ? "/*" : ""} ${a.additions + a.deletions}`);

describe("pulseAreas", () => {
  it("is nothing for no work, and for work that moved no lines", () => {
    expect(pulseAreas([])).toEqual([]);
    expect(pulseAreas([touched("logo.png", 0)])).toEqual([]);
  });

  it("goes past a directory that holds everything", () => {
    expect(show([touched("packages/client/a.ts", 60), touched("packages/server/a.ts", 40)])).toEqual([
      "packages/client 60",
      "packages/server 40",
    ]);
  });

  it("splits the large part and leaves the small one whole", () => {
    expect(
      show([touched("src/ui/a.ts", 50), touched("src/api/a.ts", 40), touched("docs/x/a.md", 5), touched("docs/y/a.md", 5)]),
    ).toEqual(["src/ui 50", "src/api 40", "docs 10"]);
  });

  it("loses nothing: what is too small to name is its parent's remainder", () => {
    const files = [touched("src/ui/a.ts", 90), touched("src/b.ts", 8), touched("src/tiny/c.ts", 1), touched("README.md", 1)];
    expect(show(files)).toEqual(["src/ui 90", "src/* 9", "(top) 1"]);
  });

  it("names a file at the top of the repo as the top", () => {
    expect(show([touched("main.py", 10)])).toEqual(["(top) 10"]);
  });

  it("does not pass small directories off as files at the top", () => {
    expect(show([touched("packages/a.ts", 980), touched("docs/guide/x.md", 20)])).toEqual(["packages 980", "(top)/* 20"]);
    expect(show(Array.from({ length: 8 }, (_, i) => touched(`d${i}/a.ts`, 100)))[0]).toBe("(top)/* 300");
  });

  it("stops at a number of parts that can still be read", () => {
    const files = Array.from({ length: 40 }, (_, i) => touched(`src/m${i}/a.ts`, 10 + i));
    const areas = pulseAreas(files);
    expect(areas.length).toBeLessThanOrEqual(14);
    expect(areas.reduce((sum, a) => sum + a.additions, 0)).toBe(files.reduce((sum, f) => sum + f.additions, 0));
  });

  it("has room left for the second largest after the first is split", () => {
    const many = (dir: string, lines: number) => Array.from({ length: 9 }, (_, i) => touched(`${dir}/m${i}/a.ts`, lines));
    const paths = pulseAreas([...many("server", 11), ...many("client", 10)]).map((a) => a.path);
    expect(paths).toContain("server/m0");
    expect(paths).toContain("client/m0");
  });

  it("counts a commit once, and dates a part by its newest and by its lines", () => {
    const [area] = pulseAreas([
      touched("src/a.ts", 3, { sha: "one", ts: 5 }),
      touched("src/b.ts", 3, { sha: "one", ts: 5, deletions: 2 }),
      touched("src/b.ts", 8, { sha: "two", ts: 9 }),
    ]);
    expect(area).toMatchObject({ path: "src", commits: 2, lastTs: 9, meanTs: 7, additions: 14, deletions: 2 });
  });
});
