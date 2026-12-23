/**
 * Dispatch's ssh-agent: the protocol (draft-miller-ssh-agent) and the
 * listeners `ssh`, `git`, `scp`, `rsync` and ssh2 reach it through. One
 * {@link AgentServer} per consumer — a chat, a project's sub-apps, a plugin —
 * each answering from its own `identities()`.
 *
 * READ-ONLY AGENT. It answers exactly two requests — list identities, sign —
 * and refuses everything else (add/remove identity, lock, extensions) with
 * SSH_AGENT_FAILURE. Keys come from Dispatch's store; an agent shell can USE a
 * granted key but has no message that hands it the key's bytes, which is what
 * makes revoking a grant actually take the key away.
 *
 * GRANTS ARE READ PER REQUEST. The listener is bound to one chat for its whole
 * life, and `identities()` is asked again on every message — so a grant
 * approved mid-turn works on the agent's very next `ssh`, and a revoke in
 * Settings stops the next signature, with no shell restart either way.
 *
 * WHAT THE SCOPING IS, AND ISN'T. A grant is enforced per socket: chat A's
 * agent answers only with chat A's keys. It is NOT enforced against a process
 * that goes looking — every chat runs as the same OS user, so a shell set on
 * it can find another chat's socket (a temp dir, a listable pipe name, the
 * SSH_AUTH_SOCK in a sibling process's environment) and use that chat's keys.
 * Peer checks wouldn't close it either: the same user can read
 * `ssh-keys.key`, unwrap it with DPAPI, and decrypt the store outright.
 * Separating chats for real needs separate OS users. So this is
 * least-privilege for a cooperating agent — keys it wasn't granted are not
 * offered, used or listed — and the card and Settings say exactly that.
 *
 * WINDOWS HAS TWO SSH CLIENTS, and they disagree on what SSH_AUTH_SOCK is:
 *   - Git for Windows' `ssh` (MSYS2/Cygwin — what Git Bash, the Claude Bash tool
 *     and git itself run) wants a Cygwin "AF_LOCAL" socket FILE: a small
 *     system-attribute file naming a loopback TCP port plus a 16-byte secret,
 *     followed by a secret + credentials handshake on connect.
 *   - Windows' own OpenSSH (`C:\Windows\System32\OpenSSH\ssh.exe`) wants a named
 *     pipe path.
 * We serve both from the same handler. SSH_AUTH_SOCK gets the Cygwin socket,
 * because Claude Code's Bash snapshot re-exports a login PATH that puts
 * `/usr/bin` (MSYS ssh) first whatever we prepend, so that is the client an
 * agent actually runs. The pipe goes in DISPATCH_SSH_AGENT_PIPE for anyone
 * driving ssh.exe (`ssh -o IdentityAgent=…`), spelled `//./pipe/…` — see
 * `slashPipe` in service.ts for why.
 */
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signSsh, SshReader, SshWriter, type SshPrivateKey } from "./openssh.js";

const SSH_AGENT_FAILURE = 5;
const SSH_AGENTC_REQUEST_IDENTITIES = 11;
const SSH_AGENT_IDENTITIES_ANSWER = 12;
const SSH_AGENTC_SIGN_REQUEST = 13;
const SSH_AGENT_SIGN_RESPONSE = 14;
/** Same ceiling OpenSSH's own agent applies; anything bigger is not a real client. */
const MAX_MESSAGE = 256 * 1024;

export interface AgentIdentity {
  key: SshPrivateKey;
  comment: string;
  /** Called after a signature is handed out — the store records "last used". */
  onUse?: () => void;
}

export interface AgentBackend {
  /** The identities this chat may use RIGHT NOW. */
  identities(): AgentIdentity[];
}

/** Drive one connection: frame, dispatch, answer. Exported for tests. */
export function serveAgentConnection(socket: Socket, backend: AgentBackend): void {
  let buf: Buffer = Buffer.alloc(0);
  const reply = (body: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    socket.write(Buffer.concat([head, body]));
  };
  const failure = () => reply(Buffer.from([SSH_AGENT_FAILURE]));
  socket.on("data", (chunk: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 4) {
      const len = buf.readUInt32BE(0);
      if (len === 0 || len > MAX_MESSAGE) {
        socket.destroy();
        return;
      }
      if (buf.length < 4 + len) return;
      const msg = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      try {
        handle(msg);
      } catch {
        failure();
      }
    }
  });
  socket.on("error", () => {});

  function handle(msg: Buffer): void {
    const type = msg[0];
    if (type === SSH_AGENTC_REQUEST_IDENTITIES) {
      const ids = backend.identities();
      const w = new SshWriter().byte(SSH_AGENT_IDENTITIES_ANSWER).uint32(ids.length);
      for (const id of ids) w.string(id.key.blob).string(id.comment);
      reply(w.toBuffer());
      return;
    }
    if (type === SSH_AGENTC_SIGN_REQUEST) {
      const r = new SshReader(msg.subarray(1));
      const blob = r.string();
      const data = r.string();
      const flags = r.remaining >= 4 ? r.uint32() : 0;
      // Looked up afresh: the grant may have been revoked since the client listed it.
      const id = backend.identities().find((i) => i.key.blob.equals(blob));
      if (!id) return failure();
      const sig = signSsh(id.key, data, flags);
      reply(new SshWriter().byte(SSH_AGENT_SIGN_RESPONSE).string(sig).toBuffer());
      id.onUse?.();
      return;
    }
    failure();
  }
}

/** What a chat's shells get in their environment. */
export interface AgentEndpoints {
  /** SSH_AUTH_SOCK — the Cygwin socket file on Windows, a unix socket elsewhere. */
  authSock: string;
  /** Windows only: the named pipe Windows OpenSSH (ssh.exe) can use. */
  pipe?: string;
}

/** One consumer's listeners. */
export class AgentServer {
  private servers: Server[] = [];
  private sockets = new Set<Socket>();
  private dir: string | null = null;

  private constructor(private readonly backend: AgentBackend) {}

  /**
   * `cygwin: false` skips the Cygwin socket on Windows — for an in-process
   * client (a plugin's ssh2) that speaks the pipe, so no loopback port is
   * opened that nothing will use. `authSock` is then the pipe too.
   */
  static async start(
    backend: AgentBackend,
    opts: { runDir?: string; platform?: NodeJS.Platform; cygwin?: boolean } = {},
  ): Promise<{ agent: AgentServer; endpoints: AgentEndpoints }> {
    const agent = new AgentServer(backend);
    try {
      const endpoints = await agent.listen(opts.runDir ?? tmpdir(), opts.platform ?? process.platform, opts.cygwin ?? true);
      return { agent, endpoints };
    } catch (err) {
      await agent.close();
      throw err;
    }
  }

  private track = (socket: Socket) => {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
  };

  private async listen(runDir: string, platform: NodeJS.Platform, cygwin: boolean): Promise<AgentEndpoints> {
    // A fresh 0700 directory per agent: the socket (or socket file, whose
    // secret is the only thing standing between any local process and the
    // loopback port) is readable by this user alone.
    this.dir = await mkdtemp(join(runDir, "dsa-"));
    if (platform !== "win32") {
      const path = join(this.dir, "agent.sock");
      await this.serve(path, (s) => serveAgentConnection(s, this.backend));
      return { authSock: path };
    }
    const pipe = `\\\\.\\pipe\\dispatch-ssh-agent-${randomBytes(12).toString("hex")}`;
    await this.serve(pipe, (s) => serveAgentConnection(s, this.backend));
    if (!cygwin) return { authSock: pipe, pipe };
    const authSock = await this.serveCygwin(join(this.dir, "agent.sock"));
    return { authSock, pipe };
  }

  private serve(where: string | { port: number; host: string }, onConn: (s: Socket) => void): Promise<Server> {
    return new Promise((resolve, reject) => {
      const server = createServer((s) => {
        this.track(s);
        onConn(s);
      });
      server.once("error", reject);
      const done = () => {
        server.off("error", reject);
        server.on("error", () => {});
        this.servers.push(server);
        resolve(server);
      };
      if (typeof where === "string") server.listen(where, done);
      else server.listen(where.port, where.host, done);
    });
  }

  /**
   * Cygwin's AF_LOCAL emulation (fhandler_socket_local.cc): the "socket" is a
   * file reading `!<socket >PORT s A-B-C-D` (four 32-bit hex words of a secret)
   * with the SYSTEM attribute set; a client connects to 127.0.0.1:PORT, sends
   * the 16 secret bytes and expects them echoed, then swaps a 12-byte
   * pid/uid/gid credential block. Only after that does the agent protocol flow.
   * A connection that gets the secret wrong is dropped before it can say a word.
   */
  private async serveCygwin(file: string): Promise<string> {
    const secret = randomBytes(16);
    const server = await this.serve({ port: 0, host: "127.0.0.1" }, (s) => this.cygwinHandshake(s, secret));
    const port = (server.address() as { port: number }).port;
    const words = [0, 4, 8, 12].map((o) => secret.readUInt32LE(o).toString(16).padStart(8, "0"));
    await writeFile(file, `!<socket >${port} s ${words.join("-")}\0`, { mode: 0o600 });
    // Cygwin only treats the file as a socket when it carries the SYSTEM
    // attribute; without it `ssh` reads a regular file and reports "Connection
    // refused". attrib.exe is a real executable, so no shell (see needsShell).
    await new Promise<void>((resolve, reject) =>
      execFile("attrib.exe", ["+S", file], { windowsHide: true }, (err) => (err ? reject(err) : resolve())),
    );
    // Forward slashes: MSYS reads `C:/…` natively and doesn't warn about DOS paths.
    return file.replace(/\\/g, "/");
  }

  private cygwinHandshake(socket: Socket, secret: Buffer): void {
    let stage: "secret" | "cred" = "secret";
    let buf: Buffer = Buffer.alloc(0);
    const timer = setTimeout(() => socket.destroy(), 5_000);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "secret") {
        if (buf.length < 16) return;
        if (!buf.subarray(0, 16).equals(secret)) {
          socket.destroy();
          return;
        }
        socket.write(secret);
        buf = buf.subarray(16);
        stage = "cred";
      }
      if (buf.length < 12) return;
      const cred = Buffer.from(buf.subarray(0, 12));
      // Answer with our pid and the client's own uid/gid, as Cygwin's server side does.
      cred.writeInt32LE(process.pid, 0);
      socket.write(cred);
      const rest = buf.subarray(12);
      clearTimeout(timer);
      socket.off("data", onData);
      serveAgentConnection(socket, this.backend);
      if (rest.length) socket.emit("data", rest);
    };
    socket.on("data", onData);
    socket.on("error", () => {});
    socket.on("close", () => clearTimeout(timer));
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await Promise.all(this.servers.map((srv) => new Promise<void>((r) => srv.close(() => r()))));
    this.servers = [];
    if (this.dir) await rm(this.dir, { recursive: true, force: true }).catch(() => {});
    this.dir = null;
  }
}
