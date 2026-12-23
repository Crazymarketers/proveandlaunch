/**
 * Owner member page view (client): one person's role, services, access and accounts, with change role, choose services,
 * reset access, remove and restore. The server decides everything; this only shows it and sends the owner's choices.
 */
"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Fragment, useState } from "react";
import { Drawer } from "@/components/business/Drawer";
import { OneTimePassword } from "@/components/business/OneTimePassword";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import * as A from "../../actions";
import type { PartKey } from "@/platform/identity/parts";
import { ASSIGNABLE_ROLES, BUSINESS_ROLES, ROLE_SUMMARY, isSeller, roleLabel, type AssignableRole } from "@/platform/identity/permissions";

/** One service the owner can switch for this person, as the server offers it (platform/identity/services.ts). */
export type ServiceRow = { key: string; label: string; blurb: string; on: boolean; needs: string | null; available: boolean;
  /** The levels to choose from when this service brings a job in another department; empty when their main role gives it. */
  levels: { key: AssignableRole; label: string }[]; level: string | null;
  /** The parts inside it the owner can switch one by one (platform/identity/parts.ts). */
  parts: { key: PartKey; label: string; blurb: string; /** Which jobs use it. */ jobs: string[] }[] };
type M = { id: string; kind: "user" | "invite"; name: string; email: string; role: string; roleKey: string; mainRole: string; status: "Active" | "Invited" | "Expired"; initials: string; mfa: string; seen: string };

/** What they did in a period (counts from the audit log), with their last activity already written as "3 hours ago". */
export type WorkView = { days: number; calls: number; texts: number; smsSends: number; emails: number; meetings: number; research: number; other: number; lastAt: string | null };

/** Renders one member and their actions. The owner can't change their own role (the server refuses it too). */
export function MemberView({ m, isMe, others, services, partsOff, work, sells }: {
  m: M; isMe: boolean; others: { id: string; name: string; role: string }[]; services: ServiceRow[]; partsOff: PartKey[]; work: WorkView | null; sells: boolean;
}) {
  const router = useRouter();
  const { run, fire, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const [open, setOpen] = useState(false);
  const [to, setTo] = useState(others.find((o) => o.role === "Owner")?.id ?? others[0]?.id ?? "");
  const [err, setErr] = useState("");
  // Someone with a username and no email gets a new temporary password on reset, shown here once.
  const [temp, setTemp] = useState<string | null>(null);
  const noEmail = m.kind === "user" && !m.email.includes("@");
  const isOwner = m.mainRole === "Owner";
  const ROLES = ASSIGNABLE_ROLES.map((r) => [r, roleLabel(r)] as const);
  const current = ROLES.find(([, l]) => l === m.mainRole)?.[0] ?? "sales";
  const [role, setRole] = useState<(typeof ROLES)[number][0]>(current);
  const HELP: Record<string, string> = Object.fromEntries(BUSINESS_ROLES.map((r) => [roleLabel(r), ROLE_SUMMARY[r]]));
  const saveRole = () => ask({ title: `Make ${m.name} ${ROLES.find(([v]) => v === role)![1]}?`,
    description: (isSeller(current) && !isSeller(role) ? "Their open leads move to you. They can be moved on from the pipeline." : "They see the new workspace next time a page loads.")
      + (services.some((x) => !x.on) || partsOff.length ? " What they can use goes back to everything the new role allows." : ""), verb: "Change role" },
    () => run(A.changeRole({ id: m.id, role }), { onOk: () => router.refresh() }));
  const inv = m.kind === "invite";
  // Services switched on here, saved together with one button so the owner can change several at once.
  const savedOn = services.filter((x) => x.on).map((x) => x.key).join();
  const [on, setOn] = useState<Record<string, boolean>>(() => Object.fromEntries(services.map((x) => [x.key, x.on])));
  const chosen = services.filter((x) => x.available && on[x.key]).map((x) => x.key);
  const savedLevels = Object.fromEntries(services.filter((x) => x.levels.length).map((x) => [x.key, x.level ?? x.levels[0].key]));
  const [levels, setLevels] = useState<Record<string, string>>(savedLevels);
  const levelsOn = services.filter((x) => x.levels.length && on[x.key]).map((x) => levels[x.key]);
  // Only parts that one of their chosen jobs uses are offered, so no switch does nothing.
  const jobs = [m.roleKey, ...levelsOn];
  const partsOf = (x: ServiceRow) => x.parts.filter((y) => y.jobs.some((j) => jobs.includes(j)));
  const [off, setOff] = useState<PartKey[]>(partsOff);
  const changed = chosen.join() !== savedOn || [...off].sort().join() !== [...partsOff].sort().join()
    || services.some((x) => x.levels.length && on[x.key] && levels[x.key] !== savedLevels[x.key]);
  const canSwitch = !isOwner && !isMe && !inv && m.status === "Active";
  const saveServices = () => ask({ title: chosen.length ? `Save what ${m.name} can use?` : `Turn off everything for ${m.name}?`, verb: "Save switches",
    description: chosen.length ? "They see only what’s switched on, from their next page. Nothing they made is lost." + (services.some((x) => x.key === "sales" && x.on && !on.sales && x.levels.length) ? " Their open leads move to you." : "") : "They can still sign in, but can’t open anything until you turn a service back on. Nothing they made is lost." },
    () => run(A.setServices({ id: m.id, services: chosen as never, partsOff: off, levels: levelsOn as never }), { onOk: () => router.refresh() }));

  const reset = () => ask({ title: `Reset access for ${m.name}?`, verb: "Reset access",
    description: noEmail ? "They’re signed out everywhere and you get a new temporary password to give them. Nothing they made is lost." : "They’re signed out everywhere and get a new sign-in link. Nothing they made is lost." },
    () => run(A.resetAccess({ id: m.id }), { onOk: (r) => { if (r.data?.password) setTemp(String(r.data.password)); } }));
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
            <div className="pad stack"><b>{m.role}</b><span className="small muted">{HELP[m.mainRole] ?? HELP.Sales} Switch on more below. Nobody can change their own role.</span>
              {!isOwner && !isMe && !inv && m.status === "Active" && (
                <div className="row">
                  <label className="sr-only" htmlFor="role">Role</label>
                  <select id="role" className="select" style={{ width: 220 }} value={role} onChange={(e) => setRole(e.target.value as typeof role)}>
                    {ROLES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                  <button type="button" className="btn ghost sm" disabled={pending || role === current} onClick={saveRole}>Change role</button>
                </div>
              )}
            </div>
          </section>
          <section className="panel" aria-labelledby="svc-h"><div className="panel-h"><h2 className="h2" id="svc-h">What they can use</h2></div>
            {isOwner || isMe ? (
              <div className="pad small muted">Owners always have everything your business has.</div>
            ) : inv ? (
              <div className="pad small muted">Switch things on or off once they’ve joined. Until then they get everything their role allows.</div>
            ) : !services.some((x) => x.available) ? (
              <div className="empty"><h3 className="h2">Nothing to switch on</h3><span className="small">Your business has nothing a team member can use yet.</span></div>
            ) : (
              <>
                <div className="pad small muted" style={{ paddingBottom: 0 }}>Switch on everything {m.name} should do. One person can do several jobs, and they see all of them in one menu.</div>
                <div className="list">
                  {services.map((x) => (
                    <Fragment key={x.key}><div className="li">
                      <span className="grow"><b id={`svc-${x.key}`}>{x.label}</b><small id={`svc-${x.key}-d`}>{x.available
                        ? <>{x.blurb}{x.needs && on[x.key] && !on[services.find((y) => y.label === x.needs)?.key ?? ""] ? ` · needs ${x.needs} to be used` : ""}</>
                        : <>Only owners use this for now.</>}</small></span>
                      <button type="button" className={"toggle" + (x.available && on[x.key] ? " on" : "")} role="switch" aria-checked={x.available && !!on[x.key]}
                        aria-labelledby={`svc-${x.key}`} aria-describedby={`svc-${x.key}-d`}
                        disabled={!canSwitch || pending || !x.available} onClick={() => setOn((o) => ({ ...o, [x.key]: !o[x.key] }))} />
                    </div>
                    {x.levels.length > 0 && on[x.key] && <div className="part-sub"><div className="field" style={{ margin: 0, maxWidth: 260 }}><label htmlFor={`lv-${x.key}`}>Works in {x.label} as</label>
                      <select id={`lv-${x.key}`} className="select" value={levels[x.key]} disabled={!canSwitch || pending} onChange={(e) => setLevels((l) => ({ ...l, [x.key]: e.target.value }))}>
                        {x.levels.map((l) => <option key={l.key} value={l.key}>{l.label}</option>)}</select></div></div>}
                    {/* The parts show only while their service is on: with it off they are all off anyway. */}
                    {x.available && on[x.key] && partsOf(x).length > 0 && <div className="part-sub" role="group" aria-label={`Parts of ${x.label}`}>
                      {partsOf(x).map((y) => <label key={y.key} className="check small"><input type="checkbox" checked={!off.includes(y.key)} disabled={!canSwitch || pending} aria-describedby={`pt-${y.key}`}
                        onChange={(e) => setOff((o) => (e.target.checked ? o.filter((k) => k !== y.key) : [...o, y.key]))} />
                        <span>{y.label}<small id={`pt-${y.key}`} className="muted" style={{ display: "block" }}>{y.blurb}</small></span></label>)}
                    </div>}</Fragment>
                  ))}
                </div>
                {canSwitch && <div className="pad row"><button type="button" className="btn lime sm" disabled={pending || !changed} aria-busy={pending} onClick={saveServices}>Save switches</button>
                  {changed && <button type="button" className="btn ghost sm" onClick={() => { setOn(Object.fromEntries(services.map((x) => [x.key, x.on]))); setOff(partsOff); setLevels(savedLevels); }}>Undo changes</button>}</div>}
              </>
            )}
          </section>
          {work && (
            <section className="panel" aria-labelledby="work-h"><div className="panel-h"><h2 className="h2" id="work-h">Their work · last {work.days} days</h2></div>
              {work.calls + work.texts + work.smsSends + work.emails + work.meetings + work.research + work.other === 0 ? (
                <div className="empty"><h3 className="h2">Nothing in the last {work.days} days</h3><span className="small">Calls, texts, emails and changes they make show here and on Activity.</span>
                  <Link className="btn ghost sm" href={`/app/activity?who=${m.id}`}>See all their activity</Link></div>
              ) : (
                <>
                  <div className="pad">
                    {([["Calls", work.calls], ["Texts", work.texts], ["SMS sends", work.smsSends], ["Emails", work.emails], ["Meetings booked", work.meetings], ["Research runs", work.research], ["Other actions", work.other]] as const)
                      .map(([l, v]) => <div key={l} className="kv"><span>{l}</span><b className="num">{v}</b></div>)}
                    <div className="kv"><span>Last active</span><b>{work.lastAt ?? "—"}</b></div>
                  </div>
                  <div className="pad row"><Link className="btn ghost sm" href={`/app/activity?who=${m.id}`}>See all their activity</Link>
                    {sells && <Link className="btn ghost sm" href={`/sales/conversations?rep=${m.id}`}>See their calls</Link>}</div>
                </>
              )}
            </section>
          )}
          <section className="panel"><div className="panel-h"><h2 className="h2">Their accounts</h2></div>
            <div className="empty"><h3 className="h2">No accounts yet</h3><span className="small">Accounts they own appear here.</span><Link className="btn ghost sm" href="/app/sales">View sales</Link></div>
          </section>
        </div>
        <section className="panel"><div className="panel-h"><h2 className="h2">Access</h2></div>
          <div className="pad">
            {[["Two-step sign-in", m.mfa], ["Last seen", m.seen], ["Email", m.email]].map(([l, v]) => <div key={l} className="kv"><span>{l}</span><b>{v}</b></div>)}
          </div>
          {isMe || isOwner ? (
            <div className="pad small muted">{isMe ? "You’re the owner. Only Prove and Launch can change who the owner is." : "Only Prove and Launch can change who the owner is."}</div>
          ) : (
            <div className="list" style={{ borderTop: "1px solid #E4E2DB" }}>
              {!inv && <div className="li"><span className="grow"><b>Reset access</b><small>{noEmail ? "Signs them out and gives you a new temporary password" : "Signs them out and sends a new sign-in link"}</small></span><button type="button" className="btn ghost sm" onClick={reset}>Reset access</button></div>}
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
      <Drawer open={!!temp} onClose={() => setTemp(null)} title="New temporary password">
        {temp && <OneTimePassword login={m.email} password={temp} onDone={() => setTemp(null)} />}
      </Drawer>
      {dialog}
    </>
  );
}
