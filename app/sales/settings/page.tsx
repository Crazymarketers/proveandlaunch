/**
 * Page `/sales/settings`. Permission checked on the server: `sales.workspace` (via salesOnly; others get a 403 and see the restricted state).
 */

import type { Metadata } from "next";
import { phoneLine } from "@/platform/integrations";
import * as S from "@/products/launch/sales";
import { MailboxCard, MAILBOX_CONNECT_ERRORS } from "@/components/sales/MailboxCard";
import { asActor } from "@/shared/security/guard";
import { salesOnly } from "../page-guard";
import { PhoneLineCard } from "./PhoneLineCard";
import { ProfileView } from "./ProfileView";
import * as P from "@/platform/identity/profile";
import { myTwoStep } from "@/platform/identity/two-step";
import { sessionToken } from "@/shared/security/request-context";
import { shell } from "@/platform/business/overview";
import { withTenant } from "@/shared/db/tenant";
import { ago } from "@/shared/format";

export const metadata: Metadata = { title: "My profile" };

const CONNECT_ERRORS: Record<string, string> = {
  denied: "You cancelled the RingCentral sign-in. Nothing was connected.",
  expired: "The sign-in took too long. Start again.",
  mismatch: "That sign-in didn’t match this browser. Start again from this page.",
  scopes: "RingCentral didn’t give us everything calling needs. Ask your RingCentral admin to allow the Prove and Launch app, then try again.",
  unavailable: "Connecting RingCentral isn’t available right now. Try again later.",
  failed: "RingCentral didn’t finish the sign-in. Try again.",
};

const MAILBOX_KEYS = ["Gmail", "Outlook", "ImapSmtp"];

/**
 * The rep's own settings: their mailbox (Gmail, Outlook or another provider, for emailing leads) and their phone line: the RingCentral account they sign in to themselves, the only
 * place a salesperson sees that name, because it's their own account. Tokens never reach this page.
 */
export default async function SalesSettings({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const actor = await salesOnly();
  const sp = await searchParams;
  const line = await asActor(actor, (q) => phoneLine.mine(q));
  // The sign-in callback returns here with ?connect_error= for whichever account was being connected (?via= says which).
  const mailboxFlow = sp.via === "mailbox" || (typeof sp.connected === "string" && MAILBOX_KEYS.includes(sp.connected));
  const code = typeof sp.connect_error === "string" ? sp.connect_error : null;
  const err = code && !mailboxFlow ? CONNECT_ERRORS[code] ?? CONNECT_ERRORS.failed : null;
  const mailErr = code && mailboxFlow ? MAILBOX_CONNECT_ERRORS[code] ?? MAILBOX_CONNECT_ERRORS.failed : null;
  const justConnected = sp.connected === phoneLine.providerKey;
  const mb = await S.myMailboxStatus(actor);
  const twoStep = await myTwoStep(actor);
  const [me, sh] = await Promise.all([P.myProfile(actor, await sessionToken()),
    withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "sales" }, (q) => shell(q, actor.tenantId!, actor.userId))]);
  let zones: string[] = ["UTC"]; try { zones = ["UTC", ...Intl.supportedValuesOf("timeZone")]; } catch { /* old runtime: UTC only */ }
  return (
    <div className="stack s20">
      <div className="pg-h"><span className="eyebrow">{me.role}</span><h1>My profile</h1><p>Your details, working hours and how Prove and Launch contacts you. Only you can change these.</p></div>
      <ProfileView p={{ ...me, devices: me.devices.map((d) => ({ ...d, lastSeen: ago(d.lastSeen) })) }} zones={zones} readOnly={sh.readOnly} twoStep={twoStep}
        topics={P.NOTIFY_TOPICS.map(([k, l]) => [k, l])} channels={P.NOTIFY_CHANNELS.map(([k, l]) => [k, l])} />
      <h2 className="h2" style={{ margin: "8px 0 0" }}>Your accounts</h2>
      <p className="small muted" style={{ margin: 0 }}>Accounts you connect here are yours alone. Nobody else in your business can use them.</p>
      <div className="g2" style={{ alignItems: "start" }}>
      {mb.ok
        ? <MailboxCard frame="card" mailbox={mb.data.mailbox} dailyLimit={mb.data.dailyLimit} returnTo="/sales/settings?via=mailbox" error={mailErr}
            justConnected={typeof sp.connected === "string" && MAILBOX_KEYS.includes(sp.connected)} />
        : <section className="card"><h2>Your mailbox</h2><p className="ferr" role="alert" style={{ margin: 0 }}>{mb.error}</p></section>}
      <PhoneLineCard line={line} providerKey={phoneLine.providerKey} error={err} justConnected={justConnected} setupPending={justConnected && sp.setup === "pending"} />
      </div>
    </div>
  );
}
