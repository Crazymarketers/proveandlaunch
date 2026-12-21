/**
 * The business's company email account on the owner's Email & deliverability page: connect the company's Google
 * Workspace or Microsoft 365 once, and everyone without a mailbox of their own sends from their own work address.
 *
 * States: not switched on (off), not connected, waiting for the admin step (pending), working (active), needs
 * reconnect; the server page renders it (loading is the page's own), and only owners reach it (permission denied is the
 * page's OwnerOnly). These are the business's own accounts, so their brands are named; data providers never are.
 * Nothing secret is shown: only the organisation or domain, and for Google the public client ID the admin pastes.
 */
"use client";
import { useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { checkCompanyMail, disconnectCompanyMail } from "@/app/app/sales/setup/actions";

/** The company email card's state, shaped on the server. */
export type CompanyMailView =
  | { state: "off" }
  | { state: "not_connected"; choices: Choice[] }
  | { state: "pending" | "active" | "needs_reconnect"; key: string; label: string; directory: string; lastError: string | null;
      google: { clientId: string | null; scope: string } | null; choices: Choice[] };
type Choice = { key: string; label: string };

/** What the ?company_error= codes from the connect callback mean, in plain words. */
export const COMPANY_CONNECT_ERRORS: Record<string, string> = {
  denied: "The sign-in or the admin approval was cancelled. Nothing was connected.",
  expired: "Connecting took too long. Start again.",
  mismatch: "That sign-in didn’t match this browser. Start again from this page.",
  personal: "That’s a personal account. Sign in with your company’s work account (Google Workspace or Microsoft 365).",
  not_admin: "Only an admin of your company’s Google Workspace or Microsoft 365 can connect it. Ask your IT admin to sign in here, or to make you an admin.",
  taken: "That company account is already connected to another business on Prove and Launch. Contact support if this is your company.",
  unavailable: "Connecting a company account isn’t available right now. Try again later.",
  failed: "Connecting didn’t finish. Try again.",
};

const NOTE: Record<string, string> = {
  GoogleWorkspaceMail: "A Google Workspace admin signs in, then adds our app in Google Admin. We can only send email; we never read your inbox.",
  Microsoft365Mail: "A Microsoft 365 admin signs in and approves our app for your organisation. We send email and see replies from your leads.",
};

/** The owner's company mail card: connect Google Workspace or Microsoft 365 once so everyone sends as themselves. */
export function CompanyMailCard({ company, error, justConnected }: { company: CompanyMailView; error: string | null; justConnected: "pending" | "active" | null }) {
  const router = useRouter();
  const { fire, run, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const href = (key: string) => `/api/company-mail/${encodeURIComponent(key)}/start`;
  const check = () => fire(checkCompanyMail(), { onFail: () => router.refresh() });
  const disconnect = (label: string) => ask({ title: `Disconnect ${label}?`, danger: true, verb: "Disconnect company email",
    description: "People without a mailbox of their own won’t be able to email leads until you connect it again. Emails already sent stay in their mailboxes and on your leads." },
    () => run(disconnectCompanyMail()));
  const connect = (choices: Choice[], again: boolean) => (
    <div className="stack" style={{ gap: 8 }}>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        {choices.map((c, i) => <a key={c.key} className={i === 0 ? "btn lime" : "btn"} href={href(c.key)}>{again ? `Connect ${c.label} again` : `Connect ${c.label}`}</a>)}
      </div>
      {choices.map((c) => NOTE[c.key] && <span key={c.key} className="tiny muted">{c.label}: {NOTE[c.key]}</span>)}
    </div>
  );

  const head = (
    <>
      <h2 className="h2" id="c-company-mail">Company email</h2>
      {company.state === "active" && <span className="tag lime">Connected</span>}
      {company.state === "pending" && <span className="tag ghost">Waiting for your admin</span>}
      {company.state === "needs_reconnect" && <span className="tag alert">Check needed</span>}
    </>
  );

  let content: ReactNode;
  if (company.state === "off") {
    content = <p className="small muted" style={{ margin: 0 }}>Sending through your company’s Google Workspace or Microsoft 365 isn’t switched on for Prove and Launch yet. Each person can connect their own mailbox in Your settings.</p>;
  } else if (company.state === "not_connected") {
    content = <>
      <p className="small" style={{ margin: 0 }}>Connect your company’s email once, and everyone on your team emails leads from their own work address, with nothing for them to set up. Anyone who connects their own mailbox keeps using it.</p>
      {connect(company.choices, false)}
    </>;
  } else {
    const again = company.choices.filter((c) => c.key === company.key);
    const detail = <div className="row between" style={{ gap: 12 }}><span className="small muted">{company.key === "GoogleWorkspaceMail" ? "Workspace domain" : "Microsoft 365 organisation"}</span>
      <b className="small" style={{ textAlign: "right", overflowWrap: "anywhere" }}>{company.label} · <span className="num">{company.directory}</span></b></div>;
    content = <>
      {detail}
      {company.state === "pending" && company.google && (
        <div className="stack" style={{ gap: 8 }}>
          <p className="small" style={{ margin: 0 }}>One step left for your Google Workspace admin:</p>
          <ol className="small" style={{ margin: 0, paddingLeft: 20 }}>
            <li>Open Google Admin → Security → Access and data control → API controls → Manage domain-wide delegation.</li>
            <li>Choose Add new, and paste this client ID: <b className="num" style={{ overflowWrap: "anywhere" }}>{company.google.clientId ?? "not set up yet"}</b></li>
            <li>In OAuth scopes, paste: <b className="num" style={{ overflowWrap: "anywhere" }}>{company.google.scope}</b>, then Authorize.</li>
            <li>Wait a few minutes, then choose Check access below.</li>
          </ol>
        </div>
      )}
      {company.state === "pending" && !company.google && <p className="small" style={{ margin: 0 }}>Microsoft hasn’t confirmed your admin’s approval yet. It can take a few minutes. Choose Check access, or connect again and approve as a Microsoft 365 admin.</p>}
      {company.state === "active" && <p className="small muted" style={{ margin: 0 }}>{company.key === "GoogleWorkspaceMail"
        ? "Everyone with an address on this domain emails leads from their own address. Replies stay in their inboxes; if someone asks to stop, mark it on the lead."
        : "Everyone in this organisation emails leads from their own address. Replies show on the lead, and anyone who asks to stop is added to your do-not-contact list."}</p>}
      {company.state === "needs_reconnect" && <div className="notice alert" role="alert">{company.lastError ?? "Your company account stopped letting us send."} Nobody can send through it until this is fixed.</div>}
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <button type="button" className={company.state === "active" ? "btn sm" : "btn lime sm"} disabled={pending} onClick={check}>{pending ? "Checking…" : "Check access"}</button>
        {company.state !== "active" && again.length > 0 && <a className="btn sm" href={href(company.key)}>Connect {company.label} again</a>}
        <button type="button" className="btn ghost sm" disabled={pending} onClick={() => disconnect(company.label)}>Disconnect</button>
      </div>
      {company.state === "needs_reconnect" && again.length === 0 && company.choices.length > 0 && connect(company.choices, true)}
    </>;
  }

  return (
    <section className="panel" aria-labelledby="c-company-mail">
      <div className="panel-h" style={{ gap: 12, flexWrap: "wrap" }}>{head}</div>
      <div className="pad stack" style={{ gap: 12 }}>
        {error && <div className="notice alert" role="alert">{error}</div>}
        {justConnected === "active" && !error && company.state === "active" && <div className="notice lime" role="status">Company email is connected. Your team can now email leads from their own work address.</div>}
        {justConnected === "pending" && !error && company.state === "pending" && <div className="notice" role="status">Signed in. Finish the step below and your team can start sending.</div>}
        {content}
      </div>
      {dialog}
    </section>
  );
}
