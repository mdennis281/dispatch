import { readFile, rename, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { hash } from "@node-rs/argon2";
import { CmError } from "../core/manifest.js";

interface AuthFile {
  version: number;
  users: Array<{ username: string; owner: boolean; password?: { hash: string }; totp?: unknown; securityVersion?: number }>;
}
interface AuthSessionsFile {
  version: number;
  sessions: Array<{ revokedAt?: number; expiresAt?: number; absoluteExpiresAt?: number }>;
}

async function assertServerStopped(dataDir: string): Promise<void> {
  const marker = join(dataDir, "auth-recovery.lock");
  let pid: number;
  try {
    const parsed = JSON.parse(await readFile(marker, "utf8")) as { pid?: unknown };
    if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid)) return;
    pid = parsed.pid;
  } catch { return; }
  try {
    process.kill(pid, 0);
    throw new CmError(`Dispatch is still running (pid ${pid}); stop it before owner recovery`);
  } catch (error) {
    if (error instanceof CmError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH") throw new CmError(`cannot verify whether Dispatch pid ${pid} is stopped`);
  }
}

async function stdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8").replace(/[\r\n]+$/, "");
}

/** Explicitly local recovery primitive; the command wrapper keeps the secret on stdin. */
export async function resetOwner(
  configDir: string,
  dataDir: string,
  password: string,
  renameFile: typeof rename = rename,
): Promise<string> {
  if (password.length < 12 || password.length > 256) throw new CmError("password must be 12–256 characters");
  await assertServerStopped(dataDir);
  const file = join(configDir, "auth.json");
  const sessionsFile = join(dataDir, "auth-sessions.json");
  let data: AuthFile;
  try { data = JSON.parse(await readFile(file, "utf8")) as AuthFile; }
  catch { throw new CmError(`cannot read ${file}`); }
  const owner = data.users.find((user) => user.owner);
  if (!owner) throw new CmError("no bootstrap owner exists");
  owner.password = { hash: await hash(password, { algorithm: 2, memoryCost: 19_456, timeCost: 3, parallelism: 1 }) };
  delete owner.totp;
  owner.securityVersion = (owner.securityVersion ?? 0) + 1;
  let sessions: AuthSessionsFile = { version: 1, sessions: [] };
  try { sessions = JSON.parse(await readFile(sessionsFile, "utf8")) as AuthSessionsFile; } catch { /* no sessions yet */ }
  const now = Date.now();
  // A session that was over already keeps the time it ended: the owner reads
  // these afterwards, often because something looked wrong.
  for (const session of sessions.sessions) {
    session.revokedAt ??= Math.min(now, session.expiresAt ?? now, session.absoluteExpiresAt ?? now);
  }
  const tmp = `${file}.${process.pid}.tmp`;
  const sessionsTmp = `${sessionsFile}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  await writeFile(sessionsTmp, JSON.stringify(sessions, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  // Revoke first. If recovery is interrupted, the old credential may remain,
  // but no pre-recovery browser session can become valid again.
  await renameFile(sessionsTmp, sessionsFile);
  await renameFile(tmp, file);
  return owner.username;
}

export async function runAuthCommand(argv: string[]): Promise<void> {
  if (argv[0] !== "reset-owner") {
    throw new CmError("usage: dispatch auth reset-owner --config-dir <dir> --password-stdin --confirm-stopped");
  }
  const dirAt = argv.indexOf("--config-dir");
  const configured = dirAt >= 0 ? argv[dirAt + 1] : process.env.DISPATCH_CONFIG_DIR ?? process.env.CM_CONFIG_DIR;
  if (!configured) throw new CmError("--config-dir is required (or set DISPATCH_CONFIG_DIR)");
  if (!argv.includes("--password-stdin")) {
    throw new CmError("--password-stdin is required; passwords are never accepted in argv or environment variables");
  }
  if (!argv.includes("--confirm-stopped")) {
    throw new CmError("--confirm-stopped is required after stopping Dispatch");
  }
  const password = await stdin();
  const configDir = resolve(configured);
  const dataAt = argv.indexOf("--data-dir");
  const dataDir = resolve(dataAt >= 0 ? argv[dataAt + 1]! : process.env.DISPATCH_DATA_DIR ?? process.env.CM_DATA_DIR ?? configDir);
  const username = await resetOwner(configDir, dataDir, password);
  process.stdout.write(`Reset password and TOTP for owner ${username}; all sessions revoked.\n`);
}
