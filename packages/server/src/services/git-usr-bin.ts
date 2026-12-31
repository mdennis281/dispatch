import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * `<Git>\usr\bin` — found from `git.exe` on PATH (`<Git>\cmd`, `<Git>\bin` or
 * `<Git>\mingw64\bin`), else the default install location.
 */
export function findGitUsrBin(): string | null {
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const roots = new Set<string>();
  for (const dir of (process.env[key] ?? "").split(";").filter(Boolean)) {
    if (!existsSync(join(dir, "git.exe")) && !existsSync(join(dir, "ssh.exe"))) continue;
    roots.add(dirname(dir));
    roots.add(dirname(dirname(dir)));
  }
  for (const base of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]) if (base) roots.add(join(base, "Git"));
  for (const root of roots) {
    const bin = join(root, "usr", "bin");
    if (existsSync(join(bin, "ssh.exe")) && existsSync(join(bin, "msys-2.0.dll"))) return bin;
  }
  return null;
}
