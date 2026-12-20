/**
 * A TLS line connection for the SMTP and IMAP adapters. On Cloudflare Workers it uses the runtime's outbound TCP
 * sockets (`cloudflare:sockets`, which also blocks private and Cloudflare addresses and port 25); under Node (local
 * development and tests) it uses node:tls. TLS is always on: implicit TLS (465, 993) or STARTTLS (587). Certificates are
 * always verified; there is no switch to turn that off.
 */
import "server-only";
import { ProviderError } from "../errors";

/** The minimal socket the mail clients need, so Workers and Node sockets fit the same code. */
export type RawSocket = {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  /** Upgrades a STARTTLS socket; returns the new, encrypted socket. */
  startTls?: () => RawSocket;
  close(): Promise<void> | void;
};
/** Opens a socket. tls "on" = TLS from the first byte; "starttls" = plain until startTls(). */
export type Dialer = (host: string, port: number, tls: "on" | "starttls") => Promise<RawSocket>;

const isWorkers = () => typeof navigator !== "undefined" && (navigator as { userAgent?: string }).userAgent === "Cloudflare-Workers";

let testDialer: Dialer | null = null;
/** Tests replace the network here (scripted SMTP/IMAP servers), like setCatalogHttp does for HTTP providers. */
export function setMailDialer(d: Dialer | null) { testDialer = d; }

/** The default dialer for where the code runs. Kept behind a dynamic import so neither runtime loads the other's module. */
export const defaultDialer: Dialer = async (host, port, tls) => {
  if (testDialer) return testDialer(host, port, tls);
  if (isWorkers()) {
    const spec = "cloudflare:sockets";
    const { connect } = (await import(/* webpackIgnore: true */ spec)) as { connect: (a: { hostname: string; port: number }, o: { secureTransport: string; allowHalfOpen: boolean }) => RawSocket & { opened: Promise<unknown> } };
    const s = connect({ hostname: host, port }, { secureTransport: tls, allowHalfOpen: false });
    await s.opened;
    return s;
  }
  return nodeDialer(host, port, tls);
};

async function nodeDialer(host: string, port: number, tls: "on" | "starttls"): Promise<RawSocket> {
  const net = await import("node:net");
  const tlsMod = await import("node:tls");
  const { Duplex } = await import("node:stream");
  const wrap = (sock: import("node:net").Socket): RawSocket => {
    const web = Duplex.toWeb(sock) as unknown as { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
    return {
      readable: web.readable, writable: web.writable,
      close: () => { sock.destroy(); },
      startTls: tls === "starttls" ? () => {
        const secure = tlsMod.connect({ socket: sock, servername: host, rejectUnauthorized: true, minVersion: "TLSv1.2" });
        return wrap(secure);
      } : undefined,
    };
  };
  return new Promise((resolve, reject) => {
    const sock = tls === "on" ? tlsMod.connect({ host, port, servername: host, rejectUnauthorized: true, minVersion: "TLSv1.2" }) : net.connect({ host, port });
    const fail = (e: Error) => reject(e);
    sock.once("error", fail);
    sock.once(tls === "on" ? "secureConnect" : "connect", () => { sock.off("error", fail); resolve(wrap(sock)); });
  });
}

const enc = new TextEncoder();

/**
 * Reads CRLF lines and fixed-size literals, writes strings, and can switch to TLS mid-stream. Every read is bounded:
 * a line longer than 64 KB or a literal over 2 MB ends the connection, so a hostile server can't exhaust memory.
 */
export class LineConn {
  private buf = new Uint8Array(0);
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  /** Rejects once when the job's time limit passes; every read races it (one listener for the whole connection). */
  private aborted: Promise<never>;
  private constructor(private sock: RawSocket, private signal: AbortSignal, private name: string) {
    this.reader = sock.readable.getReader();
    this.writer = sock.writable.getWriter();
    this.aborted = new Promise<never>((_, rej) => signal.addEventListener("abort", () => rej(new ProviderError("timeout", "Request cancelled after the time limit")), { once: true }));
    this.aborted.catch(() => {});
  }

  static async open(dial: Dialer, host: string, port: number, tls: "on" | "starttls", signal: AbortSignal, name: string): Promise<LineConn> {
    if (signal.aborted) throw new ProviderError("timeout", "Request cancelled after the time limit");
    try { return new LineConn(await dial(host, port, tls), signal, name); }
    catch { throw new ProviderError("network", `Could not reach the ${name} server`); }
  }

  private async more(): Promise<void> {
    if (this.signal.aborted) throw new ProviderError("timeout", "Request cancelled after the time limit");
    let r: ReadableStreamReadResult<Uint8Array>;
    try { r = await Promise.race([this.reader.read(), this.aborted]); }
    catch (e) { throw e instanceof ProviderError ? e : new ProviderError("network", `The ${this.name} server dropped the connection`); }
    if (r.done || !r.value) throw new ProviderError("network", `The ${this.name} server closed the connection`);
    const next = new Uint8Array(this.buf.length + r.value.length);
    next.set(this.buf); next.set(r.value, this.buf.length);
    this.buf = next;
  }

  async readLine(): Promise<string> {
    for (;;) {
      const i = this.buf.findIndex((b, k) => b === 10 && k > 0 && this.buf[k - 1] === 13);
      if (i >= 0) {
        const line = new TextDecoder().decode(this.buf.subarray(0, i - 1));
        this.buf = this.buf.slice(i + 1);
        return line;
      }
      if (this.buf.length > 65_536) throw new ProviderError("server", `The ${this.name} server sent a line that was too long`);
      await this.more();
    }
  }

  async readBytes(n: number): Promise<string> {
    if (n < 0 || n > 2_000_000) throw new ProviderError("server", `The ${this.name} server sent too much`);
    while (this.buf.length < n) await this.more();
    const out = new TextDecoder().decode(this.buf.subarray(0, n));
    this.buf = this.buf.slice(n);
    return out;
  }

  async write(s: string): Promise<void> {
    if (this.signal.aborted) throw new ProviderError("timeout", "Request cancelled after the time limit");
    try { await this.writer.write(enc.encode(s)); }
    catch { throw new ProviderError("network", `The ${this.name} server dropped the connection`); }
  }

  /** STARTTLS: drop the plain streams and carry on over TLS. Anything buffered before the switch is discarded (RFC 3207). */
  upgrade(): void {
    if (!this.sock.startTls) throw new ProviderError("server", "This connection can't switch to TLS");
    this.reader.releaseLock(); this.writer.releaseLock();
    this.sock = this.sock.startTls();
    this.reader = this.sock.readable.getReader();
    this.writer = this.sock.writable.getWriter();
    this.buf = new Uint8Array(0);
  }

  async close(): Promise<void> {
    try { this.reader.releaseLock(); this.writer.releaseLock(); } catch { /* already released */ }
    try { await this.sock.close(); } catch { /* already closed */ }
  }
}
