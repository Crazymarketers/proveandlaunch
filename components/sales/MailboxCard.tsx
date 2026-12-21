/**
 * The signed-in person's own mailbox: connect Gmail or Outlook (sign in on their page), or any other provider with an
 * app password (Yahoo, iCloud, Zoho, AOL, Fastmail, GMX, or "Other" with the server names). Shown on the rep's Your
 * settings page (frame "card", sales app styles) and the owner's Email & deliverability page (frame "panel").
 *
 * Five states: not switched on (no choices), not connected, connected, needs reconnect, demo. "Connected" also covers
 * sending through the business's company email account (viaCompany), which the owner manages in Sales setup. The password field is
 * cleared after every attempt and never comes back from the server. Mailbox brands are the person's own account, so
 * they're named here; data providers never are.
 */
"use client";
import { useState, type FormEvent, type ReactNode } from "react";
import { Field } from "@/components/ui/Field";
import { useRun } from "@/components/console/useRun";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { connectMailbox, disconnectMailbox, sendTestEmail } from "@/app/sales/mail-actions";

/** The personal mailbox card's state, shaped on the server. */
export type MailboxView =
  | { state: "demo" }
  | { state: "not_connected"; choices: Choice[]; presets: Preset[]; company?: { label: string; reason: "not_active" | "off_domain" | "no_email" | "unverified" } }
  | { state: "connected" | "needs_reconnect"; key: string; label: string; address: string; readsReplies: boolean; sentToday: number; choices: Choice[]; presets: Preset[];
      /** Sending through the business's company account (the owner manages it, so there's nothing to disconnect here). */
      viaCompany?: boolean };
type Choice = { key: string; label: string; kind: "sign_in" | "app_password" };
type Preset = { key: string; label: string; help: string };

/** What the ?connect_error= codes from the sign-in callback mean, in plain words. */
export const MAILBOX_CONNECT_ERRORS: Record<string, string> = {
  denied: "You cancelled the sign-in. Nothing was connected.",
  expired: "The sign-in took too long. Start again.",
  mismatch: "That sign-in didn’t match this browser. Start again from this page.",
  scopes: "Sending needs the “send email” permission. Connect again and leave that box ticked.",
  unavailable: "Connecting this mailbox isn’t available right now. Try again later.",
  failed: "The sign-in didn’t finish. Try again.",
};

/** Why the company account can't send for this person. */
const COMPANY_NOTE: Record<"not_active" | "off_domain" | "no_email" | "unverified", (label: string) => string> = {
  not_active: (l) => `Your company’s ${l} connection isn’t working right now, so it can’t send for you. Ask your owner to check it, or connect your own mailbox below.`,
  off_domain: (l) => `Your sign-in address isn’t on your company’s ${l} domain, so it can’t send as you. Connect your own mailbox below.`,
  no_email: (l) => `Your account has no email address, so your company’s ${l} can’t send as you. Connect your own mailbox below.`,
  unverified: (l) => `Your sign-in email isn’t confirmed yet, so your company’s ${l} can’t send as you. Use “Forgot password” on the sign-in page to get a link at that address, or connect your own mailbox below.`,
};

const SIGN_IN_NOTE: Record<string, string> = {
  Gmail: "You sign in on Google’s own page. We only ask to send email as you; we never see your password.",
  Outlook: "You sign in on Microsoft’s own page. We ask to send email as you and to see replies from your leads; we never see your password.",
};

/** A person's own mailbox card: connect Gmail, Outlook or another provider, see today's sends, disconnect. */
export function MailboxCard({ mailbox, returnTo, error, justConnected, frame, dailyLimit }: {
  mailbox: MailboxView; returnTo: string; error: string | null; justConnected: boolean; frame: "card" | "panel"; dailyLimit: number;
}) {
  const { run, fire, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const [open, setOpen] = useState(false);
  const href = (key: string) => `/api/oauth/${encodeURIComponent(key)}/start?returnTo=${encodeURIComponent(returnTo)}`;
  const choices = mailbox.state === "demo" ? [] : mailbox.choices;
  const signIn = choices.filter((c) => c.kind === "sign_in");
  const appPassword = mailbox.state !== "demo" && choices.some((c) => c.kind === "app_password") ? mailbox.presets : [];
  const disconnect = (label: string) => ask({ title: `Disconnect ${label}?`, danger: true, verb: "Disconnect mailbox",
    description: "You won’t be able to email leads from Prove and Launch until you connect a mailbox again. Emails already sent stay in your mailbox and on your leads." },
    () => run(disconnectMailbox()));

  const head = (
    <>
      <h2 className="h2" id="c-mailbox">Your mailbox</h2>
      {mailbox.state === "connected" && <span className="tag lime">Connected</span>}
      {mailbox.state === "needs_reconnect" && <span className="tag alert">Sign in again</span>}
      {mailbox.state === "demo" && <span className="tag ghost">Demo mailbox</span>}
    </>
  );
  const connectChoices = (again: boolean) => (
    <div className="stack" style={{ gap: 12 }}>
      {signIn.length > 0 && (
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          {signIn.map((c, i) => <a key={c.key} className={i === 0 ? "btn lime" : "btn"} href={href(c.key)}>{again ? `Connect ${c.label} again` : `Connect ${c.label}`}</a>)}
        </div>
      )}
      {signIn.map((c) => SIGN_IN_NOTE[c.key] && <span key={c.key} className="tiny muted">{c.label}: {SIGN_IN_NOTE[c.key]}</span>)}
      {appPassword.length > 0 && (open
        ? <PasswordForm presets={appPassword} onDone={() => setOpen(false)} run={run} pending={pending} />
        : <button type="button" className={signIn.length ? "btn ghost sm" : "btn lime"} style={{ alignSelf: "flex-start" }} onClick={() => setOpen(true)} aria-expanded={false}>
            {signIn.length ? "Use another provider (Yahoo, iCloud, Zoho…)" : "Connect your mailbox"}</button>)}
    </div>
  );

  let content: ReactNode;
  if (mailbox.state === "demo") {
    content = <>
      <p className="small" style={{ margin: 0 }}>This is a demo business, so emails are recorded on the lead but never sent.</p>
      <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start" }} disabled={pending} onClick={() => fire(sendTestEmail())}>{pending ? "Sending…" : "Send a test email"}</button>
    </>;
  } else if (mailbox.state === "not_connected" && !choices.length) {
    content = <>
      {mailbox.company && <div className="notice alert" role="alert">{COMPANY_NOTE[mailbox.company.reason](mailbox.company.label)}</div>}
      <p className="small muted" style={{ margin: 0 }}>Sending from your own mailbox isn’t switched on for Prove and Launch yet. Log your emails on each lead for now.</p>
    </>;
  } else if (mailbox.state === "not_connected") {
    content = <>
      {mailbox.company && <div className="notice alert" role="alert">{COMPANY_NOTE[mailbox.company.reason](mailbox.company.label)}</div>}
      <p className="small" style={{ margin: 0 }}>Connect the mailbox you already use. Emails to your leads go out from your own address, one at a time, and land in your Sent folder like any other email.</p>
      {connectChoices(false)}
    </>;
  } else if (mailbox.state === "needs_reconnect") {
    const again = choices.filter((c) => c.key === mailbox.key);
    content = <>
      <Detail frame={frame} label="Mailbox">{mailbox.address}</Detail>
      <div className="notice alert" role="alert">Your {mailbox.label} sign-in stopped working, so nothing can be sent from it. {mailbox.key === "ImapSmtp" ? "Create a new app password and connect again." : "Sign in again to carry on."}</div>
      {mailbox.key !== "ImapSmtp" && again.length > 0
        ? <a className="btn lime" style={{ alignSelf: "flex-start" }} href={href(mailbox.key)}>Sign in to {mailbox.label} again</a>
        : connectChoices(true)}
      <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start" }} onClick={() => disconnect(mailbox.label)} disabled={pending}>Disconnect</button>
    </>;
  } else if (mailbox.viaCompany) {
    content = <>
      <Detail frame={frame} label="Sending as">{mailbox.address}</Detail>
      <Detail frame={frame} label="Through">Your company’s {mailbox.label}</Detail>
      <Detail frame={frame} label="Sent today"><span className="num">{mailbox.sentToday} of {dailyLimit}</span></Detail>
      <p className="small muted" style={{ margin: 0 }}>Your company connected its {mailbox.label}, so emails to your leads go out from your own work address with nothing for you to set up. {mailbox.readsReplies
        ? "Replies from your leads show on the lead."
        : "Replies stay in your inbox; if someone asks you to stop, mark it on the lead."}</p>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <button type="button" className="btn sm" disabled={pending} onClick={() => fire(sendTestEmail())}>{pending ? "Sending…" : "Send a test email"}</button>
      </div>
      {signIn.length > 0 && <span className="tiny muted">Prefer another mailbox? Connecting your own replaces the company account for your emails.</span>}
      {signIn.length > 0 && connectChoices(false)}
    </>;
  } else {
    content = <>
      <Detail frame={frame} label="Sending as">{mailbox.address}</Detail>
      <Detail frame={frame} label="Sent today"><span className="num">{mailbox.sentToday} of {dailyLimit}</span></Detail>
      <p className="small muted" style={{ margin: 0 }}>{mailbox.readsReplies
        ? "Replies from your leads show on the lead, and anyone who asks you to stop is added to your do-not-contact list."
        : "Replies stay in your Gmail inbox; we don’t read them yet. If someone asks you to stop, mark it on the lead."}</p>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <button type="button" className="btn sm" disabled={pending} onClick={() => fire(sendTestEmail())}>{pending ? "Sending…" : "Send a test email"}</button>
        <button type="button" className="btn ghost sm" onClick={() => disconnect(mailbox.label)} disabled={pending}>Disconnect</button>
      </div>
    </>;
  }

  const notices = <>
    {error && <div className="notice alert" role="alert">{error}</div>}
    {justConnected && !error && mailbox.state === "connected" && <div className="notice lime" role="status">Your mailbox is connected. You can now email leads from their page.</div>}
  </>;

  return frame === "card" ? (
    <section className="card" aria-labelledby="c-mailbox">
      <div className="row between" style={{ gap: 12, flexWrap: "wrap" }}>{head}</div>
      {notices}{content}{dialog}
    </section>
  ) : (
    <section className="panel" aria-labelledby="c-mailbox">
      <div className="panel-h" style={{ gap: 12, flexWrap: "wrap" }}>{head}</div>
      <div className="pad stack" style={{ gap: 12 }}>{notices}{content}</div>
      {dialog}
    </section>
  );
}

/** One label/value line: the sales app's detail row in a card, a plain spaced row in an owner panel. */
function Detail({ frame, label, children }: { frame: "card" | "panel"; label: string; children: ReactNode }) {
  return frame === "card"
    ? <div className="row-i"><span className="small muted">{label}</span><b className="small">{children}</b></div>
    : <div className="row between" style={{ gap: 12 }}><span className="small muted">{label}</span><b className="small" style={{ textAlign: "right", overflowWrap: "anywhere" }}>{children}</b></div>;
}

type Run = ReturnType<typeof useRun>["run"];
const PORTS = [["465", "465 (SSL/TLS)"], ["587", "587 (STARTTLS)"]] as const;

/** App-password sign-in: pick the provider, enter the address and app password; "Other" adds the server names. */
function PasswordForm({ presets, onDone, run, pending }: { presets: Preset[]; onDone: () => void; run: Run; pending: boolean }) {
  const [v, setV] = useState({ preset: presets[0]?.key ?? "other", address: "", password: "", username: "", imapHost: "", smtpHost: "", smtpPort: "465" });
  const [err, setErr] = useState<{ field?: string; msg: string } | null>(null);
  const other = v.preset === "other";
  const help = presets.find((p) => p.key === v.preset)?.help;
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => { setV({ ...v, [k]: e.target.value }); if (err?.field === k || !err?.field) setErr(null); };
  const fe = (k: string) => (err?.field === k ? err.msg : undefined);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.address.trim())) { setErr({ field: "address", msg: "Enter your email address, like you@yourbusiness.com." }); return; }
    if (!v.password) { setErr({ field: "password", msg: "Paste the app password you created." }); return; }
    if (other && !v.imapHost.trim()) { setErr({ field: "imapHost", msg: "Enter your provider’s IMAP server, like imap.yourprovider.com." }); return; }
    if (other && !v.smtpHost.trim()) { setErr({ field: "smtpHost", msg: "Enter your provider’s SMTP server, like smtp.yourprovider.com." }); return; }
    setErr(null);
    const input = { preset: v.preset, address: v.address.trim(), password: v.password, ...(v.username.trim() ? { username: v.username.trim() } : {}),
      ...(other ? { imapHost: v.imapHost.trim(), smtpHost: v.smtpHost.trim(), smtpPort: v.smtpPort } : {}) };
    await run(connectMailbox(input), {
      onOk: () => { setV({ ...v, password: "" }); onDone(); },
      onFail: (r) => { setV((x) => ({ ...x, password: "" })); setErr({ field: r.field, msg: r.error }); },
    });
  }

  return (
    <form className="stack" onSubmit={submit} noValidate aria-label="Connect with an app password" style={{ gap: 12, borderTop: "1px solid #E4E2DC", paddingTop: 12 }}>
      <Field id="mb-preset" label="Email provider" help={help}>{(p) => (
        <select {...p} className="select" value={v.preset} onChange={set("preset")}>
          {presets.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}
        </select>)}</Field>
      <div className="split even" style={{ gap: 12 }}>
        <Field id="mb-address" label="Email address" error={fe("address")}>{(p) => <input {...p} className="input" type="email" value={v.address} onChange={set("address")} placeholder="you@yourbusiness.com" autoComplete="email" spellCheck={false} maxLength={254} />}</Field>
        <Field id="mb-password" label="App password" error={fe("password")} help="Not your normal password. Create an app password in your provider’s security settings.">{(p) => <input {...p} className="input" type="password" value={v.password} onChange={set("password")} autoComplete="new-password" spellCheck={false} maxLength={200} />}</Field>
      </div>
      {other && (
        <>
          <div className="split even" style={{ gap: 12 }}>
            <Field id="mb-imap" label="IMAP server (port 993, SSL/TLS)" error={fe("imapHost")}>{(p) => <input {...p} className="input" value={v.imapHost} onChange={set("imapHost")} placeholder="imap.yourprovider.com" autoComplete="off" spellCheck={false} maxLength={253} />}</Field>
            <Field id="mb-smtp" label="SMTP server" error={fe("smtpHost")}>{(p) => <input {...p} className="input" value={v.smtpHost} onChange={set("smtpHost")} placeholder="smtp.yourprovider.com" autoComplete="off" spellCheck={false} maxLength={253} />}</Field>
          </div>
          <div className="split even" style={{ gap: 12 }}>
            <Field id="mb-port" label="SMTP port" error={fe("smtpPort")}>{(p) => (
              <select {...p} className="select" value={v.smtpPort} onChange={set("smtpPort")}>{PORTS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>)}</Field>
            <Field id="mb-user" label="Username (if not your email address)" error={fe("username")}>{(p) => <input {...p} className="input" value={v.username} onChange={set("username")} autoComplete="username" spellCheck={false} maxLength={320} />}</Field>
          </div>
        </>
      )}
      {err && !err.field && <p className="ferr" role="alert" style={{ margin: 0 }}>{err.msg}</p>}
      <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <button type="submit" className="btn lime" disabled={pending}>{pending ? "Checking…" : "Connect mailbox"}</button>
        <button type="button" className="btn ghost sm" onClick={onDone} disabled={pending}>Cancel</button>
      </div>
      <span className="tiny muted">We sign in to check it works before saving. Your app password is stored encrypted and only used to send your emails and read replies from your leads.</span>
    </form>
  );
}
