"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Drawer } from "@/components/business/Drawer";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import * as A from "../../actions";
import { ROLES, ROLE_LABEL, ROLE_SUMMARY } from "@/modules/identity/permissions";

// The page passes the role's label; old invites may still carry a retired label.
const summaryFor = (label: string) => ROLE_SUMMARY[ROLES.find((r) => ROLE_LABEL[r] === label) ?? "sales_rep"];

type M = { id: string; kind: "user" | "invite"; name: string; email: string; role: string; status: "Active" | "Invited" | "Expired"; initials: string; mfa: string; seen: string };

export function MemberView({ m, isMe, others }: { m: M; isMe: boolean; others: { id: string; name: string; role: string }[] }) {
  const router = useRouter();
  const { run, fire, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const [open, setOpen] = useState(false);
  const [to, setTo] = useState(others.find((o) => o.role === "Owner")?.id ?? others[0]?.id ?? "");
  const [err, setErr] = useState("");
  const isOwner = m.role === "Owner";
  const inv = m.kind === "invite";

  const reset = () => ask({ title: `Reset access for ${m.name}?`, description: "They’re signed out everywhere and get a new sign-in link. Nothing they made is lost.", verb: "Reset access" },
    () => run(A.resetAccess({ id: m.id })));
  const remove = async () => {
    setErr("");
    const e = await run(A.removeMember({ id: m.id, moveTo: inv ? null : to || null }), {
      onOk: () => { setOpen(false); router.push("/app/team"); },
      undo: () => A.restoreMember({ id: m.id }),
    });
    if (e) setErr(e);
  };

  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/app/team">Team</Link></nav>
      <div className="ph">
        <div className="row" style={{ gap: 16 }}>
          <span className="ini" style={{ width: 60, height: 60, fontSize: 18 }} aria-hidden="true">{m.initials}</span>
          <div className="ph-l"><h1 className="display d-m">{m.name}</h1><span className="row small muted"><span className={"st " + (m.status === "Active" ? "ok" : m.status === "Invited" ? "warn" : "bad")}>{m.status}</span><span>{m.email}</span></span></div>
        </div>
        {inv && <div className="ph-r"><button type="button" className="btn lime" disabled={pending} onClick={() => fire(A.resendInvite({ id: m.id }))}>Resend invite</button></div>}
      </div>
      <div className="split">
        <div className="stack" style={{ gap: 24 }}>
          <section className="panel"><div className="panel-h"><h2 className="h2">Role</h2></div>
            <div className="pad stack"><b>{m.role}</b><span className="small muted">{summaryFor(m.role)}{isOwner ? "" : " Nobody can change their own role."}</span></div>
          </section>
          <section className="panel"><div className="panel-h"><h2 className="h2">Their accounts</h2></div>
            <div className="empty"><h3 className="h2">No accounts yet</h3><span className="small">Accounts they own appear here.</span><Link className="btn ghost sm" href="/app/sales">View sales</Link></div>
          </section>
        </div>
        <section className="panel"><div className="panel-h"><h2 className="h2">Access</h2></div>
          <div className="pad">
            {[["Two-step sign-in", m.mfa], ["Last seen", m.seen], ["Email", m.email]].map(([l, v]) => <div key={l} className="kv"><span>{l}</span><b>{v}</b></div>)}
          </div>
          {isMe || isOwner ? (
            <div className="pad small muted">{isMe ? "You’re the owner. Only ProveAndLaunch can change who the owner is." : "Only ProveAndLaunch can change who the owner is."}</div>
          ) : (
            <div className="list" style={{ borderTop: "1px solid #E4E2DB" }}>
              {!inv && <div className="li"><span className="grow"><b>Reset access</b><small>Signs them out and sends a new sign-in link</small></span><button type="button" className="btn ghost sm" onClick={reset}>Reset access</button></div>}
              <div className="li"><span className="grow"><b>Remove from the business</b><small>{inv ? "The invite link stops working" : "Their accounts move to someone else"}</small></span><button type="button" className="btn danger sm" onClick={() => { setErr(""); setOpen(true); }}>Remove person</button></div>
            </div>
          )}
        </section>
      </div>

      <Drawer open={open} onClose={() => setOpen(false)} title={`Remove ${m.name}?`} focusId={inv ? undefined : "to"}>
        <p>{inv ? "Their invite link stops working. You can invite them again later." : "They lose access now. Their calls, notes and deals stay with the business."}</p>
        {!inv && (
          <div className="field">
            <label htmlFor="to">Move their accounts to</label>
            <select id="to" className="select" value={to} onChange={(e) => setTo(e.target.value)}>
              {others.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </div>
        )}
        {err && <p className="ferr" role="alert">{err}</p>}
        <div className="row"><button type="button" className="btn ghost cancel" onClick={() => setOpen(false)}>Cancel</button><button type="button" className="btn danger" disabled={pending} aria-busy={pending} onClick={remove}>Remove person</button></div>
      </Drawer>
      {dialog}
    </>
  );
}
