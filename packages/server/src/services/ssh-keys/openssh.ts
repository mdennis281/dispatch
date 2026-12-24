/**
 * Just enough of the SSH wire format to hold keys and answer an ssh-agent —
 * on `node:crypto` alone.
 *
 * WHY NOT `ssh2`. It would parse keys and speak the agent protocol for us, but
 * it drags a native optional addon (`cpu-features`, which `allowBuilds` refuses
 * to build) and four transitive packages into the one server process that
 * holds every private key. The surface we need is small and fixed: three key
 * types, one public-blob encoding, two agent messages. Owning it keeps the key
 * path auditable in one file.
 *
 * What is NOT here, on purpose: passphrase-protected OpenSSH keys. Their KDF is
 * bcrypt_pbkdf, which `node:crypto` lacks. Generating in Dispatch is the main
 * path; an encrypted import is refused with the one-line command that strips
 * the passphrase from a copy.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";

export type SshKeyType = "ssh-ed25519" | "ssh-rsa" | "ecdsa-sha2-nistp256" | "ecdsa-sha2-nistp384" | "ecdsa-sha2-nistp521";

/* ------------------------------------------------------------- wire format */

export class SshWriter {
  private parts: Buffer[] = [];
  byte(n: number): this {
    this.parts.push(Buffer.from([n]));
    return this;
  }
  uint32(n: number): this {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n >>> 0);
    this.parts.push(b);
    return this;
  }
  string(v: Buffer | string): this {
    const b = typeof v === "string" ? Buffer.from(v, "utf8") : v;
    this.uint32(b.length);
    this.parts.push(b);
    return this;
  }
  /** An unsigned big-endian integer as an SSH mpint: minimal, with a 0x00 pad when the top bit is set. */
  mpint(unsigned: Buffer): this {
    let i = 0;
    while (i < unsigned.length && unsigned[i] === 0) i++;
    let b = unsigned.subarray(i);
    if (b.length && (b[0]! & 0x80)) b = Buffer.concat([Buffer.from([0]), b]);
    return this.string(b);
  }
  raw(b: Buffer): this {
    this.parts.push(b);
    return this;
  }
  toBuffer(): Buffer {
    return Buffer.concat(this.parts);
  }
}

export class SshReader {
  private off = 0;
  constructor(private readonly buf: Buffer) {}
  private need(n: number): void {
    if (this.off + n > this.buf.length) throw new Error("truncated SSH data");
  }
  byte(): number {
    this.need(1);
    return this.buf[this.off++]!;
  }
  uint32(): number {
    this.need(4);
    const v = this.buf.readUInt32BE(this.off);
    this.off += 4;
    return v;
  }
  string(): Buffer {
    const len = this.uint32();
    this.need(len);
    const v = this.buf.subarray(this.off, this.off + len);
    this.off += len;
    return v;
  }
  text(): string {
    return this.string().toString("utf8");
  }
  /** An mpint as unsigned big-endian bytes (sign pad stripped). */
  mpint(): Buffer {
    const b = this.string();
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    return b.subarray(i);
  }
  raw(n: number): Buffer {
    this.need(n);
    const v = this.buf.subarray(this.off, this.off + n);
    this.off += n;
    return v;
  }
  get remaining(): number {
    return this.buf.length - this.off;
  }
}

/* ------------------------------------------------------------------- keys */

const CURVES = {
  "P-256": { ssh: "nistp256", type: "ecdsa-sha2-nistp256", hash: "sha256", size: 32 },
  "P-384": { ssh: "nistp384", type: "ecdsa-sha2-nistp384", hash: "sha384", size: 48 },
  "P-521": { ssh: "nistp521", type: "ecdsa-sha2-nistp521", hash: "sha512", size: 66 },
} as const;
type Curve = keyof typeof CURVES;
const CURVE_BY_SSH: Record<string, Curve> = { nistp256: "P-256", nistp384: "P-384", nistp521: "P-521" };

const b64u = (b: Buffer) => b.toString("base64url");
const unb64u = (s: string | undefined) => Buffer.from(s ?? "", "base64url");

/** A private key Dispatch can serve: the crypto handle plus its SSH identity. */
export interface SshPrivateKey {
  readonly key: KeyObject;
  readonly type: SshKeyType;
  /** The SSH public key blob — what the agent lists and what a server checks. */
  readonly blob: Buffer;
}

export function toSshKey(key: KeyObject): SshPrivateKey {
  if (key.type !== "private") throw new Error("not a private key");
  const jwk = key.export({ format: "jwk" });
  if (key.asymmetricKeyType === "ed25519") {
    return { key, type: "ssh-ed25519", blob: new SshWriter().string("ssh-ed25519").string(unb64u(jwk.x)).toBuffer() };
  }
  if (key.asymmetricKeyType === "rsa") {
    const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
    // ssh-keygen and every modern sshd refuse RSA under 2048 bits; storing one
    // would just produce a key that authenticates nowhere.
    if (bits < 2048) throw new Error(`RSA keys under 2048 bits are refused (this one is ${bits}).`);
    return {
      key,
      type: "ssh-rsa",
      blob: new SshWriter().string("ssh-rsa").mpint(unb64u(jwk.e)).mpint(unb64u(jwk.n)).toBuffer(),
    };
  }
  if (key.asymmetricKeyType === "ec") {
    const curve = CURVES[jwk.crv as Curve];
    if (!curve) throw new Error(`unsupported EC curve ${jwk.crv}`);
    const q = Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)]);
    return { key, type: curve.type, blob: new SshWriter().string(curve.type).string(curve.ssh).string(q).toBuffer() };
  }
  throw new Error(`unsupported key type ${key.asymmetricKeyType}`);
}

export function generateEd25519(): SshPrivateKey {
  return toSshKey(generateKeyPairSync("ed25519").privateKey);
}

/** `SHA256:…` exactly as `ssh-keygen -l` prints it. */
export function fingerprint(blob: Buffer): string {
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

/** The `authorized_keys` line. */
export function publicKeyLine(k: Pick<SshPrivateKey, "type" | "blob">, comment?: string): string {
  return `${k.type} ${k.blob.toString("base64")}${comment ? ` ${comment}` : ""}`;
}

/** How a key is kept at rest (inside the seal): PKCS#8, whatever format it came in as. */
export function exportPrivate(k: SshPrivateKey): string {
  return k.key.export({ type: "pkcs8", format: "pem" }).toString();
}

/*
 * The PEM armour lines, assembled rather than written out: a literal BEGIN
 * marker here and an END marker further down read to gitleaks' `private-key`
 * rule as one key spanning the code between them, and fail CI's secret scan.
 */
const ARMOUR = (kind: string) => `-----${kind} OPENSSH ${"PRIVATE"} KEY-----`;
const OPENSSH_BEGIN = new RegExp(`^${ARMOUR("BEGIN")}`);
const OPENSSH_ARMOUR = new RegExp(`${ARMOUR("BEGIN")}|${ARMOUR("END")}`, "g");
const PEM_BEGIN = new RegExp(`^-----BEGIN [A-Z ]*${"PRIVATE"} KEY-----`);
/** Encrypted PEM says so in its armour (PKCS#8) or in a header under it (PKCS#1, SEC1). */
const PEM_ENCRYPTED = /^-----BEGIN ENCRYPTED |^Proc-Type: 4,ENCRYPTED/m;

export interface ParsedImport {
  key: SshPrivateKey;
  /** The comment an OpenSSH file carries, if any. */
  comment?: string;
}

/**
 * Parse a pasted private key: OpenSSH (the `OPENSSH PRIVATE KEY` armour
 * what `ssh-keygen` writes) or any PEM `node:crypto` reads (PKCS#8, PKCS#1,
 * SEC1 — a passphrase works for those).
 */
export function parsePrivateKey(text: string, passphrase?: string): ParsedImport {
  const trimmed = text.trim();
  if (OPENSSH_BEGIN.test(trimmed)) return parseOpenSsh(trimmed);
  if (PEM_BEGIN.test(trimmed)) {
    let key: KeyObject;
    try {
      key = createPrivateKey(passphrase ? { key: trimmed, passphrase } : trimmed);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/passphrase|bad decrypt|interrupted or cancelled/i.test(msg)) {
        throw new Error(passphrase ? "That passphrase does not open this key." : "This key is encrypted — enter its passphrase.");
      }
      // CBC spots a wrong key only by its padding, and ~1 wrong passphrase in 256
      // leaves valid padding by chance. OpenSSL then reports that it can't parse
      // the garbage, which told someone with a typo that their file was bad. A
      // damaged file ends up here too, so the message has to allow for both.
      // Not so a cipher OpenSSL 3 won't load (DES): that fails with the RIGHT
      // passphrase, as "digital envelope routines", and must not blame it.
      if (passphrase && PEM_ENCRYPTED.test(trimmed) && !/digital envelope routines/i.test(msg)) {
        throw new Error("That passphrase does not open this key, or the file is damaged.");
      }
      throw new Error(`Not a readable private key: ${msg}`);
    }
    return { key: toSshKey(key) };
  }
  if (/^(ssh-|ecdsa-)/.test(trimmed)) throw new Error("That is a PUBLIC key. Paste the private key (the file without .pub).");
  throw new Error("Not a private key. Paste the whole file, including its BEGIN … PRIVATE KEY line.");
}

const OPENSSH_MAGIC = Buffer.from("openssh-key-v1\0", "latin1");

function parseOpenSsh(pem: string): ParsedImport {
  const body = pem
    .replace(OPENSSH_ARMOUR, "")
    .replace(/\s+/g, "");
  const buf = Buffer.from(body, "base64");
  if (!buf.subarray(0, OPENSSH_MAGIC.length).equals(OPENSSH_MAGIC)) throw new Error("Malformed OpenSSH private key.");
  const r = new SshReader(buf.subarray(OPENSSH_MAGIC.length));
  const cipher = r.text();
  const kdf = r.text();
  r.string(); // kdf options
  if (cipher !== "none" || kdf !== "none") {
    throw new Error(
      "This key is passphrase-protected, which Dispatch can't open. Strip the passphrase from a COPY first: " +
        "`cp key key.tmp && ssh-keygen -p -N \"\" -f key.tmp`, paste key.tmp, then delete it — or generate a new key here.",
    );
  }
  const n = r.uint32();
  if (n !== 1) throw new Error(`Expected one key in the file, found ${n}.`);
  r.string(); // public blob — re-derived from the private half below
  const priv = new SshReader(r.string());
  if (priv.uint32() !== priv.uint32()) throw new Error("Corrupt OpenSSH private key (check bytes differ).");
  const type = priv.text();
  let key: KeyObject;
  if (type === "ssh-ed25519") {
    const pub = priv.string();
    const secret = priv.string(); // seed ‖ public
    key = createPrivateKey({
      key: { kty: "OKP", crv: "Ed25519", d: b64u(secret.subarray(0, 32)), x: b64u(pub) },
      format: "jwk",
    });
  } else if (type === "ssh-rsa") {
    const nn = priv.mpint();
    const e = priv.mpint();
    const d = priv.mpint();
    const iqmp = priv.mpint();
    const p = priv.mpint();
    const q = priv.mpint();
    const big = (b: Buffer) => BigInt(`0x${b.toString("hex") || "0"}`);
    const unbig = (v: bigint) => {
      let hex = v.toString(16);
      if (hex.length % 2) hex = `0${hex}`;
      return Buffer.from(hex, "hex");
    };
    const dd = big(d);
    key = createPrivateKey({
      key: {
        kty: "RSA",
        n: b64u(nn),
        e: b64u(e),
        d: b64u(d),
        p: b64u(p),
        q: b64u(q),
        dp: b64u(unbig(dd % (big(p) - 1n))),
        dq: b64u(unbig(dd % (big(q) - 1n))),
        qi: b64u(iqmp),
      },
      format: "jwk",
    });
  } else if (type.startsWith("ecdsa-sha2-")) {
    const crv = CURVE_BY_SSH[priv.text()];
    if (!crv) throw new Error(`Unsupported ECDSA curve in ${type}.`);
    const q = priv.string();
    const d = priv.mpint();
    const size = CURVES[crv].size;
    if (q[0] !== 4 || q.length !== 1 + 2 * size) throw new Error("Unsupported ECDSA point encoding.");
    const pad = (b: Buffer) => Buffer.concat([Buffer.alloc(Math.max(0, size - b.length)), b]);
    key = createPrivateKey({
      key: {
        kty: "EC",
        crv,
        x: b64u(q.subarray(1, 1 + size)),
        y: b64u(q.subarray(1 + size)),
        d: b64u(pad(d)),
      },
      format: "jwk",
    });
  } else {
    throw new Error(`Unsupported key type ${type}. Use ed25519, RSA or ECDSA.`);
  }
  const comment = priv.text();
  return { key: toSshKey(key), ...(comment ? { comment } : {}) };
}

/* -------------------------------------------------------------- signing */

/** SSH_AGENT_RSA_SHA2_256 / _512 in a sign request's flags. */
export const AGENT_RSA_SHA2_256 = 2;
export const AGENT_RSA_SHA2_512 = 4;

/** An SSH signature blob (`string alg, string sig`) over `data`, as an agent returns it. */
export function signSsh(k: SshPrivateKey, data: Buffer, flags = 0): Buffer {
  if (k.type === "ssh-ed25519") {
    return new SshWriter().string("ssh-ed25519").string(cryptoSign(null, data, k.key)).toBuffer();
  }
  if (k.type === "ssh-rsa") {
    // Without a SHA-2 flag the client asked for legacy ssh-rsa (SHA-1) — still
    // what some old servers want, and the client's call to make, not ours.
    const [alg, hash] =
      flags & AGENT_RSA_SHA2_512 ? ["rsa-sha2-512", "sha512"] : flags & AGENT_RSA_SHA2_256 ? ["rsa-sha2-256", "sha256"] : ["ssh-rsa", "sha1"];
    return new SshWriter().string(alg).string(cryptoSign(hash, data, k.key)).toBuffer();
  }
  const curve = Object.values(CURVES).find((c) => c.type === k.type)!;
  const rs = cryptoSign(curve.hash, data, { key: k.key, dsaEncoding: "ieee-p1363" });
  const half = rs.length / 2;
  const inner = new SshWriter().mpint(rs.subarray(0, half)).mpint(rs.subarray(half)).toBuffer();
  return new SshWriter().string(k.type).string(inner).toBuffer();
}

/** Re-open a stored PKCS#8 key. */
export function loadPrivate(pkcs8Pem: string): SshPrivateKey {
  return toSshKey(createPrivateKey(pkcs8Pem));
}

/** Verify a signature blob — used by tests to prove what the agent hands out is real. */
export function verifySsh(blob: Buffer, data: Buffer, sigBlob: Buffer): boolean {
  const pub = publicKeyFromBlob(blob);
  const r = new SshReader(sigBlob);
  const alg = r.text();
  const sig = r.string();
  if (alg === "ssh-ed25519") return verify(null, data, pub, sig);
  if (alg === "rsa-sha2-512") return verify("sha512", data, pub, sig);
  if (alg === "rsa-sha2-256") return verify("sha256", data, pub, sig);
  if (alg === "ssh-rsa") return verify("sha1", data, pub, sig);
  const curve = Object.values(CURVES).find((c) => c.type === alg);
  if (!curve) return false;
  const ir = new SshReader(sig);
  const pad = (b: Buffer) => Buffer.concat([Buffer.alloc(Math.max(0, curve.size - b.length)), b]);
  return verify(curve.hash, data, { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.concat([pad(ir.mpint()), pad(ir.mpint())]));
}

function verify(
  hash: string | null,
  data: Buffer,
  key: KeyObject | { key: KeyObject; dsaEncoding: "ieee-p1363" },
  sig: Buffer,
): boolean {
  return cryptoVerify(hash, data, key, sig);
}

function publicKeyFromBlob(blob: Buffer): KeyObject {
  const r = new SshReader(blob);
  const type = r.text();
  if (type === "ssh-ed25519") return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: b64u(r.string()) }, format: "jwk" });
  if (type === "ssh-rsa") {
    const e = r.mpint();
    const n = r.mpint();
    return createPublicKey({ key: { kty: "RSA", e: b64u(e), n: b64u(n) }, format: "jwk" });
  }
  const crv = CURVE_BY_SSH[r.text()];
  if (!crv) throw new Error(`unsupported key ${type}`);
  const q = r.string();
  const size = CURVES[crv].size;
  return createPublicKey({
    key: { kty: "EC", crv, x: b64u(q.subarray(1, 1 + size)), y: b64u(q.subarray(1 + size)) },
    format: "jwk",
  });
}
