import type { Dialer, RawSocket } from "@/platform/integrations/adapters/mail-socket";

/**
 * Scripted SMTP and IMAP servers behind a fake dialer, for the mailbox adapter tests. `log` records every command line the
 * client sent ("TLS " in front once the connection is encrypted) and "DATA:<message>" for each message body received.
 */
export type Script = (line: string, s: { say: (t: string) => void; tls: boolean; data: string | null }) => void;
export function server(greeting: string, script: Script, opts: { onDial?: (host: string, port: number, tls: string) => void } = {}) {
  const log: string[] = [];
  const dial: Dialer = async (host, port, tls) => {
    opts.onDial?.(host, port, tls);
    const state = { tls: tls === "on", data: null as string | null };
    let push!: (t: string) => void;
    const make = (): RawSocket => {
      let ctl!: ReadableStreamDefaultController<Uint8Array>;
      const readable = new ReadableStream<Uint8Array>({ start(c) { ctl = c; } });
      push = (t) => ctl.enqueue(new TextEncoder().encode(t));
      let pending = "";
      const writable = new WritableStream<Uint8Array>({ write(chunk) {
        pending += new TextDecoder().decode(chunk);
        let i: number;
        while ((i = pending.indexOf("\r\n")) >= 0) {
          const line = pending.slice(0, i); pending = pending.slice(i + 2);
          if (state.data !== null) {
            if (line === ".") { const d = state.data; state.data = null; log.push("DATA:" + d); push("250 2.0.0 queued\r\n"); }
            else state.data += line + "\n";
            continue;
          }
          log.push((state.tls ? "TLS " : "") + line);
          script(line, { say: (t: string) => push(t), tls: state.tls, get data() { return state.data; }, set data(v) { state.data = v; } } as never);
        }
      } });
      return { readable, writable, close: () => {}, startTls: tls === "starttls" ? () => { state.tls = true; return make(); } : undefined };
    };
    const sock = make();
    queueMicrotask(() => push(greeting));
    return sock;
  };
  return { dial, log };
}

export const smtpOk = (opts: { starttls?: boolean; auth?: "PLAIN" | "LOGIN"; refuseAuth?: boolean; refuseRcpt?: boolean } = {}): Script => (line, s) => {
  const st = s as unknown as { say: (t: string) => void; tls: boolean; data: string | null };
  if (/^EHLO/.test(line)) st.say(`250-mail.example.com\r\n${opts.starttls && !st.tls ? "250-STARTTLS\r\n" : ""}250 AUTH ${opts.auth ?? "PLAIN"}\r\n`);
  else if (line === "STARTTLS") st.say("220 go ahead\r\n");
  else if (line.startsWith("AUTH PLAIN")) st.say(opts.refuseAuth ? "535 5.7.8 bad credentials\r\n" : "235 ok\r\n");
  else if (line === "AUTH LOGIN") st.say("334 VXNlcm5hbWU6\r\n");
  else if (line.startsWith("MAIL FROM")) st.say("250 ok\r\n");
  else if (line.startsWith("RCPT TO")) st.say(opts.refuseRcpt ? "550 5.1.1 no such user\r\n" : "250 ok\r\n");
  else if (line === "DATA") { st.say("354 go\r\n"); st.data = ""; }
  else if (line === "QUIT") st.say("221 bye\r\n");
  else if (/^[A-Za-z0-9+/=]+$/.test(line)) st.say(line === Buffer.from("dana@clinic.example.com").toString("base64") ? "334 UGFzc3dvcmQ6\r\n" : "235 ok\r\n");
};


export const imapScript = (msgs: { uid: number; headers: string; body: string }[], opts: { refuseLogin?: boolean } = {}): Script => (line, s) => {
  const [tag, ...rest] = line.split(" ");
  const cmd = rest.join(" ");
  if (cmd.startsWith("LOGIN")) s.say(opts.refuseLogin ? `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n` : `${tag} OK logged in\r\n`);
  else if (cmd === "EXAMINE INBOX") s.say(`* 3 EXISTS\r\n${tag} OK [READ-ONLY] done\r\n`);
  else if (cmd.startsWith("UID SEARCH SINCE")) s.say(`* SEARCH ${msgs.map((m) => m.uid).join(" ")}\r\n${tag} OK done\r\n`);
  else if (cmd.startsWith("UID FETCH")) {
    let out = "";
    for (const [i, m] of msgs.entries()) {
      const hb = Buffer.byteLength(m.headers), bb = Buffer.byteLength(m.body);
      out += `* ${i + 1} FETCH (UID ${m.uid} INTERNALDATE "07-Dec-2026 10:00:00 +0000" BODY[HEADER.FIELDS (MESSAGE-ID IN-REPLY-TO REFERENCES FROM DATE CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] {${hb}}\r\n${m.headers} BODY[TEXT]<0> {${bb}}\r\n${m.body})\r\n`;
    }
    s.say(out + `${tag} OK done\r\n`);
  } else if (cmd === "LOGOUT") s.say("* BYE\r\n");
};

