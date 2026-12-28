import { describe, expect, it } from "vitest";
import { moveTo, readShellCalls, type ShellDialect } from "./shell-calls.js";

/** Each call on a line of its own: where it runs, then the program and its arguments. */
const read = (command: string, dialect?: ShellDialect) =>
  readShellCalls(command, dialect).map((c) => `${c.moves ? `[${c.moves.join(" > ")}]` : "[?]"} ${[c.exe, ...c.args].join("|")}`);

describe("readShellCalls", () => {
  it("splits a line into the programs it starts, quotes removed", () => {
    expect(read(`git add -A && git commit -m "a; b" -m 'c && d' | tee out.txt 2>&1`)).toEqual([
      "[] git|add|-A",
      "[] git|commit|-m|a; b|-m|c && d",
      "[] tee|out.txt",
    ]);
    expect(read(`"C:\\Program Files\\Git\\cmd\\git.exe" status`)).toEqual(["[] git|status"]);
    expect(read("git commit \\\n  --amend \\\n  -m ''")).toEqual(["[] git|commit|--amend|-m|"]);
  });

  it("knows the folder each one runs in", () => {
    expect(read("cd /a; x; cd b; y; cd /c; z; cd -; w")).toEqual(["[/a] x", "[/a > b] y", "[/c] z", "[/a > b] w"]);
    expect(read("pushd /a; x; popd; y; popd; z")).toEqual(["[/a] x", "[] y", "[?] z"]);
    expect(read("(cd /a; x); y; z $(cd /b; w); v")).toEqual(["[/a] x", "[] $()", "[] y", "[/b] w", "[] z|$()", "[] v"]);
    // Unknown until the next absolute path.
    expect(read('cd "$1"; x; cd b; y; cd /c; z')).toEqual(["[?] x", "[?] y", "[/c] z"]);
    expect(read("cd; x")).toEqual(["[~] x"]);
    expect(read('cd "$HOME/a"; x; cd "$PWD/b"; y')).toEqual(["[~/a] x", "[~/a > ./b] y"]);
  });

  it("reads a script given to another shell, which moves only itself", () => {
    expect(read(`bash -lc 'cd /a && x'; y`)).toEqual(["[/a] x", "[] y"]);
    expect(read(`eval "cd /a"; y`)).toEqual(["[/a] y"]);
    expect(read('cmd /c "cd /d C:\\a && x"', "powershell")).toEqual(["[C:\\a] x"]);
    // Another machine's business.
    expect(read("ssh host 'cd /a; git push'")).toEqual(["[] ssh|host|cd /a; git push"]);
  });

  it("steps over heredocs, here-strings and comments", () => {
    expect(read("cat <<-'A' <<B > f && x\n\tone\n\tA\ntwo\nB\ny # z; w")).toEqual(["[] cat", "[] x", "[] y"]);
    expect(read("x @'\ny; it's\n'@\nz # w\n<# v\n#> u", "powershell")).toEqual(["[] x|y; it's", "[] z", "[] u"]);
    expect(read("x @'\n'@; y", "powershell")).toEqual(["[] x|", "[] y"]);
  });

  it("follows PowerShell's own quoting, blocks and variables", () => {
    expect(read("sl 'C:\\it''s'; x \"a `\"b`\" \"\"c\"\"\" `\n  d", "powershell")).toEqual([`[C:\\it's] x|a "b" "c"|d`]);
    expect(read("if ($a) { x } else{ y }", "powershell")).toEqual(["[] $a", "[] $()", "[] x", "[] y"]);
    expect(read("$d = '/a'; cd $d; x; cd $D\\b; y", "powershell")).toEqual(["[] a", "[/a] x", "[/a\\b] y"]);
    expect(read("$d = Get-Item x; cd $d.Path; y; cd $d; z", "powershell")).toEqual(["[] get-item|x", "[?] y", "[?] z"]);
  });

  it("splits text it cannot follow the plain way, and calls its folder unknown", () => {
    expect(read(`cd /a; echo "b; x -y 'z'`)).toEqual(["[?] cd|/a", `[?] echo|"b`, "[?] x|-y|z"]);
    expect(read(`${"(".repeat(200)}x`).at(-1)).toMatch(/^\[\?\]/);
    expect(read('cd /a; echo "${b"; x').at(-1)).toBe("[?] x");
  });

  it("reads bash's $'…' and ${…}", () => {
    expect(read(`x $'it\\'s\\n' "\${HOME}/a" \${B:-c}`)).toEqual(["[] x|it's\n|~/a|${B:-c}"]);
  });

  // The braces took 12 s, the folders 3 s, and the variable outgrew the longest string there can be.
  it.each([
    ["braces that never close", "${{|".repeat(50_000)],
    ["quotes that never close", `$'${"\\'&".repeat(50_000)}`],
    ["digits", "0".repeat(200_000)],
    ["a variable that doubles", `A=aaaaaaaa; ${'A="$A$A"; '.repeat(60)} cd "$A"; x`],
    ["folder after folder", "cd a; x; ".repeat(20_000)],
    ["command after command", "x $(y `z`) <<< a; ".repeat(10_000)],
  ])("is quick with %s", (_, command) => {
    const start = performance.now();
    for (const dialect of ["posix", "powershell"] as const) readShellCalls(command, dialect);
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});

describe("moveTo", () => {
  it("adds a relative folder, starts afresh on an absolute one, and gives up on the rest", () => {
    expect(moveTo(["/a"], "b")).toEqual(["/a", "b"]);
    expect(moveTo(null, "b")).toBeNull();
    for (const root of ["/x", "C:\\x", "c:/x", "~", "~/x"]) expect(moveTo(null, root)).toEqual([root]);
    for (const unclear of ["", "$X", "a/*", "~someone/x", "%TEMP%"]) expect(moveTo([], unclear)).toBeNull();
  });
});
