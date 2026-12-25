/**
 * At-rest encryption for credential stores in `<config>/`: one AES-256-GCM
 * data key per store, wrapped with DPAPI (CurrentUser) on Windows, and a
 * `seal`/`unseal` pair that binds each ciphertext to its identity.
 *
 * Split out of the secret store when the SSH key store needed the same thing —
 * two copies of "how Dispatch encrypts a credential" would drift, and the
 * second one would be the one nobody reviewed.
 *
 * ONE KEY FILE PER STORE. Two stores sharing a key file would race to create it
 * on first run; the loser's ciphertext would then be sealed under a key that is
 * no longer on disk, and decrypt to nothing with no error at write time.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import * as z from "zod";
import { readJson, writeJsonAtomic } from "../store/fsq.js";
import { logger } from "../log.js";

const KeyFileSchema = z.object({
  version: z.literal(1),
  protection: z.enum(["dpapi", "none"]),
  key: z.string(),
});

/**
 * Wraps/unwraps the data key. Injected so tests don't spawn PowerShell, and so
 * a platform without DPAPI is one implementation rather than a branch in every
 * read.
 */
export interface KeyProtector {
  readonly kind: "dpapi" | "none";
  protect(key: Buffer): Promise<string>;
  unprotect(stored: string): Promise<Buffer>;
}

export const plainKeyProtector: KeyProtector = {
  kind: "none",
  protect: async (key) => key.toString("base64"),
  unprotect: async (stored) => Buffer.from(stored, "base64"),
};

/**
 * DPAPI through Windows PowerShell 5.1 — always present on Windows, and the key
 * travels on STDIN, never argv, because a command line is readable by every
 * process on the box for as long as the child lives.
 */
export const dpapiKeyProtector: KeyProtector = {
  kind: "dpapi",
  protect: (key) => runDpapi("Protect", key.toString("base64")),
  unprotect: async (stored) => Buffer.from(await runDpapi("Unprotect", stored), "base64"),
};

export const defaultKeyProtector = (): KeyProtector =>
  process.platform === "win32" ? dpapiKeyProtector : plainKeyProtector;

function runDpapi(op: "Protect" | "Unprotect", inputB64: string): Promise<string> {
  const script =
    "Add-Type -AssemblyName System.Security;" +
    "$in=[Console]::In.ReadToEnd().Trim();" +
    `$out=[Security.Cryptography.ProtectedData]::${op}([Convert]::FromBase64String($in),$null,'CurrentUser');` +
    "[Console]::Out.Write([Convert]::ToBase64String($out))";
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (err += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0 && out.trim()) resolve(out.trim());
      else reject(new Error(`DPAPI ${op} failed (exit ${code}): ${err.trim() || "no output"}`));
    });
    child.stdin.end(inputB64);
  });
}

/**
 * `readJson` for a file that holds credentials. What JSON.parse says of a damaged file quotes
 * the text around the fault, and an error travels: server.log cuts that text out, but crash.log
 * and the row of a plugin that failed on it do not, and there it was a piece of the key. So it
 * is replaced here, by the name of the file and the position when there is one.
 */
export async function readCredentialFile(path: string): Promise<unknown> {
  return readJson(path).catch((err: unknown) => {
    if (!(err instanceof SyntaxError)) throw err;
    const at = / in JSON( at position \d+ \(line \d+ column \d+\))$/.exec(err.message)?.[1];
    const cut = err.message === "Unexpected end of JSON input" ? ": it ends too early" : "";
    // Without the original as the cause: that is the text this is here to keep back.
    throw new Error(`${path} is not valid JSON${at ?? cut}`);
  });
}

/** The data key of one store: loaded (or minted) on first use, then cached. */
export class DataKeyFile {
  private key: Buffer | null = null;

  constructor(
    private readonly path: string,
    private readonly protector: KeyProtector,
    /** Named in the fallback warning, so the log says WHICH store went unprotected. */
    private readonly label: string,
  ) {}

  async get(): Promise<Buffer> {
    if (this.key) return this.key;
    const raw = await readCredentialFile(this.path);
    if (raw !== undefined) {
      const kf = KeyFileSchema.safeParse(raw).data;
      if (!kf) throw new Error(`${this.path} is not a valid data key file`);
      const protector = kf.protection === "dpapi" ? dpapiKeyProtector : plainKeyProtector;
      // Tests inject a protector; honour it for the kind it claims to be.
      const use = this.protector.kind === kf.protection ? this.protector : protector;
      this.key = await use.unprotect(kf.key);
      return this.key;
    }
    const fresh = randomBytes(32);
    let protection: KeyProtector = this.protector;
    let stored: string;
    try {
      stored = await protection.protect(fresh);
    } catch (err) {
      logger("secrets").warn("could not protect a data key; storing it as a 0600 file instead", {
        key: this.label,
        protector: protection.kind,
        err,
      });
      protection = plainKeyProtector;
      stored = await protection.protect(fresh);
    }
    await writeJsonAtomic(this.path, { version: 1, protection: protection.kind, key: stored }, { mode: 0o600 });
    this.key = fresh;
    return fresh;
  }
}

export interface Sealed {
  iv: string;
  tag: string;
  data: string;
}

/**
 * Encrypt `plaintext`, binding `aad` (the entry's identity) into the tag — so a
 * ciphertext copied onto a different entry fails to decrypt instead of
 * silently answering for something it was never saved as.
 */
export function seal(key: Buffer, aad: string, plaintext: string): Sealed {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

export function unseal(key: Buffer, aad: string, s: Sealed): string {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(s.iv, "base64"));
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(Buffer.from(s.tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(s.data, "base64")), decipher.final()]).toString("utf8");
}
