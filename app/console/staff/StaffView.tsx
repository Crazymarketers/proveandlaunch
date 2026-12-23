/**
 * Console Staff & sign-out (client): the sign-out times, staff roles (name, console permissions, level) and which role
 * each staff account has. Every change asks for the person's authenticator code; the server checks the permission, never
 * lets anyone change their own role, keeps at least one full admin, and writes the audit entries.
 */
"use client";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { FIELDS_GRID, FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { SessionSettings, StaffMember, StaffRole } from "@/platform/identity/controls";
import type { StaffRolePerm } from "@/platform/identity/permissions";
import { deleteStaffRole, saveSessionSettings, saveStaffRole, setStaffRole } from "../actions";

// Same words as STAFF_PERM_LABELS in platform/identity/controls.ts (server-only). Opening the console is always on.
const PERMS: [StaffRolePerm, string][] = [
  ["business.manage_all", "Businesses, credits, wallet and resellers"], ["integrations.manage", "Partners and keys"], ["plans.manage", "Plans and prices"],
  ["audit.read_all", "Audit log"], ["privacy.manage", "Privacy requests"], ["platform.research", "Research engines"], ["platform.agents", "AI agents"],
  ["platform.sms.manage", "SMS gateway"], ["platform.security", "Security alerts, incidents and the problem list"],
];
const LABEL = Object.fromEntries(PERMS) as Record<string, string>;
const whole = (v: string) => v.replace(/[^0-9]/g, "");

function CodeField({ code, setCode, why }: { code: string; setCode: (v: string) => void; why: string }) {
  return <div className="field"><label htmlFor="st-c">Code from your authenticator app</label>
    <input id="st-c" name="code" className="input num" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(whole(e.target.value))} />
    <small className="muted">{why}</small></div>;
}

function Denied({ what }: { what: string }) {
  return <section className="pad empty"><span className="small">Your staff role can’t change {what}. Ask a full admin.</span></section>;
}

/** Renders the page. */
export function StaffView({ settings, staff }: { settings: SessionSettings | null; staff: { roles: StaffRole[]; staff: StaffMember[] } | null }) {
  const { run } = useRun();
  const [editTimes, setEditTimes] = useState(false);
  const [role, setRole] = useState<StaffRole | "new" | null>(null);
  const [removing, setRemoving] = useState<StaffRole | null>(null);
  const [giving, setGiving] = useState<StaffMember | null>(null);
  const roleName = (id: string | null) => (id ? staff?.roles.find((r) => r.id === id)?.name ?? "A removed role" : "Full admin");
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">Console</span><h1 className="display d-m">Staff & sign-out</h1>
        <p className="lede">Who on the team can do what in the console, and how long anyone stays signed in while idle.</p></div>
        {staff && <div className="ph-r"><button type="button" className="btn lime" onClick={() => setRole("new")}>Make a role</button></div>}</div>

      <section className="panel" aria-labelledby="so-h"><div className="panel-h"><h2 className="h2" id="so-h">Sign-out time</h2>
        {settings && <button type="button" className="btn ghost sm" onClick={() => setEditTimes(true)}>Change</button>}</div>
        {settings ? <div className="pad small">Businesses: signed out after <b className="num">{settings.idleMinutes}</b> idle minutes; an owner may choose up to <b className="num">{settings.businessMaxMinutes}</b>.
          Platform staff: after <b className="num">{settings.staffIdleMinutes}</b> idle minutes.</div> : <Denied what="sign-out times" />}
      </section>

      <section className="panel" aria-labelledby="sr-h"><div className="panel-h"><h2 className="h2" id="sr-h">Staff roles</h2></div>
        {!staff ? <Denied what="staff roles" /> : staff.roles.length ? <div className="list">{staff.roles.map((r) => <div className="li" key={r.id} style={{ flexWrap: "wrap" }}><span className="grow">
          <b className="small">{r.name} <span className="st ok">Level {r.level}</span></b>
          <small>{r.perms.filter((p) => p !== "platform.console").map((p) => LABEL[p]).join(", ") || "Open the console only"} · {r.members} {r.members === 1 ? "person" : "people"}{r.level === 2 ? " · may approve credits as the second person" : ""}</small></span>
          <button type="button" className="btn ghost sm" onClick={() => setRole(r)}>Change</button>
          <button type="button" className="btn ghost sm" onClick={() => setRemoving(r)} disabled={r.members > 0} aria-label={`Remove ${r.name}`}>Remove</button></div>)}</div>
          : <section className="pad empty"><span className="small">No roles yet: every staff account is a full admin. Make a role to limit what someone can do.</span>
            <button type="button" className="btn ghost" onClick={() => setRole("new")}>Make a role</button></section>}
      </section>

      {staff && <section className="panel" aria-labelledby="sm-h"><div className="panel-h"><h2 className="h2" id="sm-h">Staff accounts</h2></div>
        <div className="list">{staff.staff.map((m) => <div className="li" key={m.userId}><span className="grow"><b className="small">{m.name}{m.isMe ? " (you)" : ""}</b>
          <small>{m.email} · {roleName(m.roleId)}{m.status !== "active" ? ` · ${m.status}` : ""}</small></span>
          {!m.isMe && <button type="button" className="btn ghost sm" onClick={() => setGiving(m)} aria-label={`Change role for ${m.name}`}>Change role</button>}</div>)}</div>
      </section>}

      {editTimes && settings && <Times s={settings} onClose={() => setEditTimes(false)} submit={(v) => runForm(run, saveSessionSettings(v), () => setEditTimes(false))} />}
      {role && <RoleDialog r={role === "new" ? null : role} onClose={() => setRole(null)} submit={(v) => runForm(run, saveStaffRole(v), () => setRole(null))} />}
      {removing && <Remove r={removing} onClose={() => setRemoving(null)} submit={(code) => runForm(run, deleteStaffRole({ id: removing.id, code }), () => setRemoving(null))} />}
      {giving && staff && <Give m={giving} roles={staff.roles} onClose={() => setGiving(null)} submit={(roleId, code) => runForm(run, setStaffRole({ userId: giving.userId, roleId, code }), () => setGiving(null))} />}
    </div>
  );
}

function Times({ s, onClose, submit }: { s: SessionSettings; onClose: () => void; submit: (v: SessionSettings & { code: string }) => Promise<FormError> }) {
  const [biz, setBiz] = useState(String(s.idleMinutes));
  const [staff, setStaff] = useState(String(s.staffIdleMinutes));
  const [max, setMax] = useState(String(s.businessMaxMinutes));
  const [code, setCode] = useState("");
  return (
    <FormDialog eyebrow="Sign-out time" title="Sign-out time" verb="Save times" wide onClose={onClose}
      onSubmit={() => submit({ idleMinutes: Number(biz || 0), staffIdleMinutes: Number(staff || 0), businessMaxMinutes: Number(max || 0), code })}>
      <div style={FIELDS_GRID}>
        <div className="field"><label htmlFor="ti-b">Businesses (minutes)</label><input id="ti-b" className="input num" inputMode="numeric" value={biz} autoFocus onChange={(e) => setBiz(whole(e.target.value))} /><small className="muted">5 to 240.</small></div>
        <div className="field"><label htmlFor="ti-m">Longest an owner may choose</label><input id="ti-m" className="input num" inputMode="numeric" value={max} onChange={(e) => setMax(whole(e.target.value))} /><small className="muted">5 to 480.</small></div>
        <div className="field"><label htmlFor="ti-s">Platform staff (minutes)</label><input id="ti-s" className="input num" inputMode="numeric" value={staff} onChange={(e) => setStaff(whole(e.target.value))} /><small className="muted">5 to 60: staff can open every business.</small></div>
      </div>
      <CodeField code={code} setCode={setCode} why="Needed for any change to sign-out times." />
    </FormDialog>
  );
}

function RoleDialog({ r, onClose, submit }: { r: StaffRole | null; onClose: () => void; submit: (v: { id?: string; name: string; perms: StaffRolePerm[]; level: 1 | 2; code: string }) => Promise<FormError> }) {
  const [name, setName] = useState(r?.name ?? "");
  const [perms, setPerms] = useState<StaffRolePerm[]>(r?.perms.filter((p) => p !== "platform.console") ?? []);
  const [level, setLevel] = useState<1 | 2>(r?.level ?? 1);
  const [code, setCode] = useState("");
  return (
    <FormDialog eyebrow="Staff roles" title={r ? `Change ${r.name}` : "Make a role"} verb={r ? "Save role" : "Make role"} wide onClose={onClose}
      onSubmit={() => submit({ ...(r ? { id: r.id } : {}), name: name.trim(), perms, level, code })}>
      <div style={FIELDS_GRID}>
        <div className="field"><label htmlFor="ro-n">Name</label><input id="ro-n" name="name" className="input" maxLength={60} value={name} autoFocus onChange={(e) => setName(e.target.value)} /></div>
        <div className="field"><label htmlFor="ro-l">Level</label><select id="ro-l" name="level" className="select" value={level} onChange={(e) => setLevel(Number(e.target.value) as 1 | 2)}>
          <option value={1}>Level 1: does the work</option><option value={2}>Level 2: may also approve credits as the second person</option></select></div>
      </div>
      <fieldset className="stack s8" style={{ border: 0, padding: 0 }}><legend className="small">What this role can do (everyone with a role can open the console)</legend>
        {PERMS.map(([p, label]) => <label key={p} className="check small"><input type="checkbox" checked={perms.includes(p)} onChange={(e) => setPerms(e.target.checked ? [...perms, p] : perms.filter((x) => x !== p))} /> {label}</label>)}
      </fieldset>
      <CodeField code={code} setCode={setCode} why="Roles decide who can move money and see businesses." />
    </FormDialog>
  );
}

function Remove({ r, onClose, submit }: { r: StaffRole; onClose: () => void; submit: (code: string) => Promise<FormError> }) {
  const [code, setCode] = useState("");
  return (
    <FormDialog eyebrow="Staff roles" title={`Remove ${r.name}?`} verb="Remove role" danger onClose={onClose} onSubmit={() => submit(code)}>
      <p className="small">Nobody holds this role. Removing it can’t be undone; you can make it again.</p>
      <CodeField code={code} setCode={setCode} why="Needed for any change to staff roles." />
    </FormDialog>
  );
}

function Give({ m, roles, onClose, submit }: { m: StaffMember; roles: StaffRole[]; onClose: () => void; submit: (roleId: string | null, code: string) => Promise<FormError> }) {
  const [roleId, setRoleId] = useState(m.roleId ?? "");
  const [code, setCode] = useState("");
  return (
    <FormDialog eyebrow="Staff accounts" title={`Role for ${m.name}`} verb="Save role" onClose={onClose} onSubmit={() => submit(roleId || null, code)}>
      <div className="field"><label htmlFor="gv-r">Role</label><select id="gv-r" name="roleId" className="select" value={roleId} autoFocus onChange={(e) => setRoleId(e.target.value)}>
        <option value="">Full admin (everything, including staff roles)</option>{roles.map((r) => <option key={r.id} value={r.id}>{r.name} (level {r.level})</option>)}</select></div>
      <p className="small">It applies from their next page.</p>
      <CodeField code={code} setCode={setCode} why="Needed for any change to staff roles." />
    </FormDialog>
  );
}
