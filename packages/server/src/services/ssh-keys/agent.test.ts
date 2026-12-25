import { afterEach, describe, expect, it } from "vitest";
import { connect, type Socket } from "node:net";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentServer, type AgentIdentity } from "./agent.js";
import { generateEd25519, SshReader, SshWriter, verifySsh } from "./openssh.js";
import { removeTemp } from "../../temp.testkit.js";

/** A minimal ssh-agent client: one request, one framed reply. */
function request(sock: Socket, body: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const onData = (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      if (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        sock.off("data", onData);
        resolve(buf.subarray(4, 4 + buf.readUInt32BE(0)));
      }
    };
    sock.on("data", onData);
    sock.once("error", reject);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    sock.write(Buffer.concat([head, body]));
  });
}

const open = (path: string) =>
  new Promise<Socket>((resolve, reject) => {
    const s = connect(path, () => resolve(s));
    s.once("error", reject);
  });

const listIds = async (s: Socket) => {
  const r = new SshReader(await request(s, Buffer.from([11])));
  expect(r.byte()).toBe(12);
  const n = r.uint32();
  return Array.from({ length: n }, () => ({ blob: r.string(), comment: r.text() }));
};

const signReq = (blob: Buffer, data: Buffer) => new SshWriter().byte(13).string(blob).string(data).uint32(0).toBuffer();

let dir: string;
let agent: AgentServer | null = null;
afterEach(async () => {
  await agent?.close();
  agent = null;
  if (dir) await removeTemp(dir);
});

describe("AgentServer", () => {
  it("lists and signs with exactly the identities the backend grants, read per request", async () => {
    dir = await mkdtemp(join(tmpdir(), "dispatch-agent-"));
    const key = generateEd25519();
    let uses = 0;
    let granted: AgentIdentity[] = [];
    const started = await AgentServer.start({ identities: () => granted }, { runDir: dir });
    agent = started.agent;
    // The native endpoint: the named pipe on Windows, the unix socket elsewhere.
    const s = await open(started.endpoints.pipe ?? started.endpoints.authSock);

    expect(await listIds(s)).toEqual([]);
    granted = [{ key, comment: "deploy", onUse: () => uses++ }];
    const ids = await listIds(s);
    expect(ids.map((i) => i.comment)).toEqual(["deploy"]);

    const data = Buffer.from("to be signed");
    const reply = new SshReader(await request(s, signReq(key.blob, data)));
    expect(reply.byte()).toBe(14);
    expect(verifySsh(key.blob, data, reply.string())).toBe(true);
    expect(uses).toBe(1);

    // Revoked between list and sign: the signature is refused.
    granted = [];
    expect((await request(s, signReq(key.blob, data)))[0]).toBe(5);
    s.destroy();
  });

  it("refuses every request but list and sign (no add, remove, lock, extension)", async () => {
    dir = await mkdtemp(join(tmpdir(), "dispatch-agent-"));
    const key = generateEd25519();
    const started = await AgentServer.start({ identities: () => [{ key, comment: "k" }] }, { runDir: dir });
    agent = started.agent;
    const s = await open(started.endpoints.pipe ?? started.endpoints.authSock);
    for (const type of [17 /* add */, 18 /* remove */, 19 /* remove all */, 22 /* lock */, 27 /* extension */]) {
      expect((await request(s, Buffer.from([type])))[0]).toBe(5);
    }
    // Still listing after the refusals: one bad message doesn't wedge the connection.
    expect(await listIds(s)).toHaveLength(1);
    s.destroy();
  });

  it.runIf(process.platform === "win32")("speaks Cygwin's socket handshake, and drops a wrong secret", async () => {
    dir = await mkdtemp(join(tmpdir(), "dispatch-agent-"));
    const key = generateEd25519();
    const started = await AgentServer.start({ identities: () => [{ key, comment: "k" }] }, { runDir: dir });
    agent = started.agent;
    const text = await readFile(started.endpoints.authSock, "latin1");
    const m = /^!<socket >(\d+) s ([0-9a-f]{8})-([0-9a-f]{8})-([0-9a-f]{8})-([0-9a-f]{8})\0$/.exec(text);
    expect(m).not.toBeNull();
    const port = Number(m![1]);
    const secret = Buffer.alloc(16);
    m!.slice(2).forEach((w, i) => secret.writeUInt32LE(parseInt(w, 16), i * 4));

    const good = await new Promise<Socket>((res) => {
      const s = connect(port, "127.0.0.1", () => res(s));
    });
    const echoed = await new Promise<Buffer>((res) => {
      good.once("data", res);
      good.write(secret);
    });
    expect(echoed.equals(secret)).toBe(true);
    await new Promise<void>((res) => {
      good.once("data", () => res());
      good.write(Buffer.alloc(12));
    });
    expect(await listIds(good)).toHaveLength(1);
    good.destroy();

    const bad = connect(port, "127.0.0.1");
    const closed = new Promise<void>((res) => bad.once("close", () => res()));
    bad.on("error", () => {});
    bad.write(Buffer.alloc(16, 7));
    await closed;
  });
});
