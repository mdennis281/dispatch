import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createPrivateKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_RSA_SHA2_256,
  AGENT_RSA_SHA2_512,
  exportPrivate,
  fingerprint,
  generateEd25519,
  loadPrivate,
  parsePrivateKey,
  publicKeyLine,
  signSsh,
  SshReader,
  SshWriter,
  toSshKey,
  verifySsh,
} from "./openssh.js";
import { removeTemp } from "../../temp.testkit.js";

/** Assembled, not literal — see the note on ARMOUR in openssh.ts (gitleaks). */
const armour = (body: string) => {
  const line = (kind: string) => `-----${kind} OPENSSH ${"PRIVATE"} KEY-----`;
  return `${line("BEGIN")}\n${body}\n${line("END")}\n`;
};

/**
 * Serialise a key in OpenSSH's own unencrypted v1 format — what `ssh-keygen`
 * writes. Built here rather than checked in: a committed
 * `BEGIN OPENSSH PRIVATE KEY` fixture trips the gitleaks job in CI.
 */
function toOpenSshFile(key: KeyObject, comment: string): string {
  const k = toSshKey(key);
  const jwk = key.export({ format: "jwk" });
  const u = (s: string | undefined) => Buffer.from(s ?? "", "base64url");
  const priv = new SshWriter().uint32(0x01020304).uint32(0x01020304).string(k.type);
  if (k.type === "ssh-ed25519") {
    priv.string(u(jwk.x)).string(Buffer.concat([u(jwk.d), u(jwk.x)]));
  } else if (k.type === "ssh-rsa") {
    priv.mpint(u(jwk.n)).mpint(u(jwk.e)).mpint(u(jwk.d)).mpint(u(jwk.qi)).mpint(u(jwk.p)).mpint(u(jwk.q));
  } else {
    const curve = { "P-256": "nistp256", "P-384": "nistp384", "P-521": "nistp521" }[jwk.crv as string]!;
    priv.string(curve).string(Buffer.concat([Buffer.from([4]), u(jwk.x), u(jwk.y)])).mpint(u(jwk.d));
  }
  priv.string(comment);
  let body = priv.toBuffer();
  const pad: number[] = [];
  for (let i = 1; (body.length + pad.length) % 8; i++) pad.push(i);
  body = Buffer.concat([body, Buffer.from(pad)]);
  const file = new SshWriter()
    .raw(Buffer.from("openssh-key-v1\0", "latin1"))
    .string("none")
    .string("none")
    .string("")
    .uint32(1)
    .string(k.blob)
    .string(body)
    .toBuffer();
  const b64 = file.toString("base64").replace(/.{70}/g, "$&\n");
  return armour(b64);
}

const KEYS: Array<[string, () => KeyObject]> = [
  ["ed25519", () => generateKeyPairSync("ed25519").privateKey],
  ["rsa-2048", () => generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey],
  ["ecdsa-p256", () => generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey],
  ["ecdsa-p384", () => generateKeyPairSync("ec", { namedCurve: "P-384" }).privateKey],
  ["ecdsa-p521", () => generateKeyPairSync("ec", { namedCurve: "P-521" }).privateKey],
];

describe("openssh keys", () => {
  it.each(KEYS)("parses an OpenSSH %s file, keeps its comment, and signs verifiably", (_label, make) => {
    const original = make();
    const parsed = parsePrivateKey(toOpenSshFile(original, "me@laptop"));
    expect(parsed.comment).toBe("me@laptop");
    expect(parsed.key.blob.equals(toSshKey(original).blob)).toBe(true);
    // Survives the at-rest round trip (PKCS#8 inside the seal).
    const reopened = loadPrivate(exportPrivate(parsed.key));
    const data = Buffer.from("session-id ‖ userauth request");
    expect(verifySsh(reopened.blob, data, signSsh(reopened, data))).toBe(true);
    expect(verifySsh(reopened.blob, Buffer.from("tampered"), signSsh(reopened, data))).toBe(false);
  });

  it("reads PEM (PKCS#8) and a passphrase-protected PEM", () => {
    const key = generateKeyPairSync("ed25519").privateKey;
    expect(parsePrivateKey(key.export({ type: "pkcs8", format: "pem" }).toString()).key.type).toBe("ssh-ed25519");
    const locked = key.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "pw" }).toString();
    expect(() => parsePrivateKey(locked)).toThrow(/passphrase/);
    expect(() => parsePrivateKey(locked, "wrong")).toThrow(/passphrase/);
    expect(parsePrivateKey(locked, "pw").key.type).toBe("ssh-ed25519");
  });

  /*
   * CBC notices a wrong key only by its padding, and ~1 wrong passphrase in 256
   * decrypts to bytes that end in valid padding. OpenSSL then fails to PARSE the
   * garbage instead of saying "bad decrypt". The test above met that by chance
   * and failed a Release run (#661), so go and find such a passphrase every time.
   * The cap is out of reach: missing 20,000 times running is under 1 in 10^30.
   */
  it.each([
    ["PKCS#8", () => generateKeyPairSync("ed25519").privateKey, "pkcs8"],
    ["SEC1", () => generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey, "sec1"],
  ] as const)("blames the passphrase when a wrong one decrypts %s to well-padded garbage", (_label, make, type) => {
    const locked = make().export({ type, format: "pem", cipher: "aes-256-cbc", passphrase: "pw" }).toString();
    const collides = (passphrase: string) => {
      try {
        createPrivateKey({ key: locked, passphrase });
        return false;
      } catch (err) {
        return !/bad decrypt/i.test(String(err));
      }
    };
    let wrong: string | undefined;
    for (let i = 0; i < 20_000 && wrong === undefined; i++) if (collides(`wrong-${i}`)) wrong = `wrong-${i}`;
    expect(wrong).toBeDefined();
    expect(() => parsePrivateKey(locked, wrong)).toThrow("That passphrase does not open this key, or the file is damaged.");
  }, 30_000);

  it("does not blame the passphrase when OpenSSL won't load the key's cipher", () => {
    // OpenSSL 3 keeps DES in its legacy provider, so node can't export such a
    // key; relabelling an AES one is enough, as the cipher lookup fails first.
    const locked = generateKeyPairSync("ec", { namedCurve: "P-256" })
      .privateKey.export({ type: "sec1", format: "pem", cipher: "aes-256-cbc", passphrase: "pw" })
      .toString()
      .replace(/DEK-Info: .*/, "DEK-Info: DES-CBC,0011223344556677");
    expect(() => parsePrivateKey(locked, "pw")).toThrow(/^Not a readable private key: .*digital envelope routines/);
  });

  it("does not blame the passphrase for a damaged key that was never encrypted", () => {
    const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const damaged = pem.replace(/\n[^\n]+\n/, "\nAAAA\n");
    expect(() => parsePrivateKey(damaged, "pw")).toThrow(/^Not a readable private key/);
  });

  it("refuses an encrypted OpenSSH key with the command that strips it", () => {
    const file = toOpenSshFile(generateKeyPairSync("ed25519").privateKey, "x");
    // Swap the cipher name: the parser must stop at the header, before the body.
    const raw = Buffer.from(file.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64");
    const magic = "openssh-key-v1\0".length;
    const rest = raw.subarray(magic + 4 + 4); // skip "none" cipher string
    const enc = Buffer.concat([raw.subarray(0, magic), new SshWriter().string("aes256-ctr").toBuffer(), rest]);
    const pem = armour(enc.toString("base64"));
    expect(() => parsePrivateKey(pem)).toThrow(/ssh-keygen -p/);
  });

  // (The under-2048-bit RSA refusal in toSshKey is not exercised here: making
  // a weak key to feed it is exactly what CodeQL's weak-key rule flags.)
  it("explains a pasted public key and other non-keys", () => {
    expect(() => parsePrivateKey("ssh-ed25519 AAAAC3Nza... me")).toThrow(/PUBLIC key/);
    expect(() => parsePrivateKey("hello")).toThrow(/Not a private key/);
  });

  it("uses the RSA algorithm the client's flags ask for", () => {
    const k = toSshKey(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey);
    const alg = (flags: number) => new SshReader(signSsh(k, Buffer.from("d"), flags)).text();
    expect(alg(0)).toBe("ssh-rsa");
    expect(alg(AGENT_RSA_SHA2_256)).toBe("rsa-sha2-256");
    expect(alg(AGENT_RSA_SHA2_512)).toBe("rsa-sha2-512");
  });

  it("formats a generated key the way ssh-keygen does", () => {
    const k = generateEd25519();
    expect(publicKeyLine(k, "dispatch:test")).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/=]+ dispatch:test$/);
    expect(fingerprint(k.blob)).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
  });

  // The real thing, where it's installed: our parser and fingerprint against
  // ssh-keygen's own output for keys ssh-keygen wrote.
  const hasKeygen = spawnSync("ssh-keygen", ["-?"], { encoding: "utf8" }).error === undefined;
  it.skipIf(!hasKeygen).each(["ed25519", "rsa", "ecdsa"])("matches ssh-keygen for a %s key it generated", async (type) => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-openssh-"));
    try {
      const file = join(dir, "k");
      execFileSync("ssh-keygen", ["-q", "-t", type, "-N", "", "-C", `t-${type}`, "-f", file]);
      const parsed = parsePrivateKey(readFileSync(file, "utf8"));
      const [kind, b64, comment] = readFileSync(`${file}.pub`, "utf8").trim().split(" ");
      expect(publicKeyLine(parsed.key)).toBe(`${kind} ${b64}`);
      expect(parsed.comment).toBe(comment);
      const printed = execFileSync("ssh-keygen", ["-lf", `${file}.pub`], { encoding: "utf8" });
      expect(printed).toContain(fingerprint(parsed.key.blob));
    } finally {
      await removeTemp(dir);
    }
  });
});
