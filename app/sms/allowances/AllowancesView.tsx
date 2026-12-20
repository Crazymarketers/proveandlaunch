"use client";
/**
 * SMS allowances (client): every staff member with their allowance, spent, held back for running campaigns and left,
 * and a form to change one. The server refuses anything but the owner, and refuses the owner's own row.
 */

import { useState } from "react";
import Link from "next/link";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import { setAllowance } from "../actions";
import { credits, creditsDown } from "../format";

// Spent and held figures share the Left column's two decimals, so the columns line up and compare at a glance.
const two = (ucr: number) => (ucr / 1_000_000).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

type Row = { userId: string; name: string; roleName: string; department: string; kind: string; creditsUcr: number; spentUcr: number; heldUcr: number; leftUcr: number | null };

const KIND_WORDS: Record<string, string> = { monthly: "Each month", total: "One-off", unlimited: "No limit", none: "Can’t send" };

/** Renders the allowances list. */
export function AllowancesView({ rows, balanceUcr }: { rows: Row[]; balanceUcr: number }) {
  const { run } = useRun();
  const [edit, setEdit] = useState<Row | null>(null);
  const sending = rows.filter((r) => r.kind !== "none").length;
  const amount = (r: Row) => (r.kind === "monthly" || r.kind === "total" ? `${credits(r.creditsUcr)} credits` : KIND_WORDS[r.kind]);
  const left = (r: Row) => (r.kind === "none" ? "—" : r.leftUcr === null ? "No limit" : creditsDown(r.leftUcr));
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS</span><h1 className="display d-m">Allowances</h1>
        <p className="lede">Decide how much SMS each person on your team can send. You send from the business balance.</p></div></div>
      <div className="kpis k3">
        <div className="kpi"><span className="eyebrow">Business credits</span><b>{creditsDown(balanceUcr)}</b><span className="delta">every allowance comes out of this</span></div>
        <div className="kpi"><span className="eyebrow">Can send</span><b>{sending}</b><span className="delta">of {rows.length} on your team</span></div>
        <div className="kpi"><span className="eyebrow">Spent by the team</span><b>{two(rows.reduce((a, r) => a + r.spentUcr, 0))}</b><span className="delta">this period</span></div>
      </div>
      {rows.length ? <>
        <div className="tbl-wrap wide-only" role="region" aria-label="Allowances" tabIndex={0}><table className="tbl"><thead><tr>
          <th>Person</th><th>Department</th><th>Allowance</th><th className="r">Spent</th><th className="r">Held for running campaigns</th><th className="r">Left</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
          {rows.map((r) => <tr key={r.userId}><td><b className="small">{r.name}</b><small>{r.roleName}</small></td><td className="small">{r.department}</td>
            <td className="small">{amount(r)}{r.kind === "monthly" || r.kind === "total" ? <small className="muted">{KIND_WORDS[r.kind].toLowerCase()}</small> : null}</td>
            <td className="r num">{two(r.spentUcr)}</td><td className="r num">{two(r.heldUcr)}</td><td className="r num">{left(r)}</td>
            <td className="acts"><button type="button" className="btn ghost sm" onClick={() => setEdit(r)} aria-label={`Change ${r.name}’s allowance`}>Change</button></td></tr>)}
        </tbody></table></div>
        <section className="panel narrow-only" aria-label="Allowances"><div className="list">{rows.map((r) => (
          <div className="li" key={r.userId}><span className="grow"><b className="small">{r.name}</b><small>{r.department} · {amount(r)} · {left(r)} left</small></span>
            <button type="button" className="btn ghost sm" onClick={() => setEdit(r)} aria-label={`Change ${r.name}’s allowance`}>Change</button></div>))}</div></section>
      </> : <section className="panel empty"><h2 className="h2">No one else on your team yet</h2><span className="small">Add people under Team, then give them an SMS allowance here.</span>
        <Link className="btn ghost" href="/app/team">Open Team</Link></section>}
      <p className="small muted">Monthly allowances start again on the 1st (UTC). Setting a one-off amount starts its count again from now, so set it again to top someone up.</p>
      {edit && <Dialog row={edit} onClose={() => setEdit(null)} submit={(i) => runForm(run, setAllowance(i), () => setEdit(null))} />}
    </div>
  );
}

function Dialog({ row, onClose, submit }: { row: Row; onClose: () => void; submit: (i: { userId: string; kind: string; credits?: number }) => Promise<FormError> }) {
  const [kind, setKind] = useState(row.kind);
  const [amount, setAmount] = useState(row.creditsUcr ? String(row.creditsUcr / 1_000_000) : "");
  const go = async (): Promise<FormError> => {
    if (kind === "monthly" || kind === "total") {
      const v = Number(amount);
      if (!Number.isInteger(v) || v <= 0) return { error: "Enter a whole number of credits, more than 0.", field: "credits" };
      return submit({ userId: row.userId, kind, credits: v });
    }
    return submit({ userId: row.userId, kind });
  };
  return (
    <FormDialog eyebrow="SMS allowance" title={row.name} verb="Save allowance" onClose={onClose} onSubmit={go}>
      <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}><legend className="small" style={{ marginBottom: 8 }}>How much can {row.name} send?</legend>
        {(["monthly", "total", "unlimited", "none"] as const).map((k) => <label key={k} className="check small" style={{ display: "flex", marginBottom: 6 }}>
          <input type="radio" name="kind" value={k} checked={kind === k} onChange={() => setKind(k)} /> {k === "monthly" ? "An amount each month" : k === "total" ? "A one-off amount" : k === "unlimited" ? "No limit (up to the business balance)" : "Nothing: can’t send SMS"}</label>)}
      </fieldset>
      {(kind === "monthly" || kind === "total") && <div className="field"><label htmlFor="al-c">Credits</label>
        <input id="al-c" name="credits" className="input" inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value.replace(/\D/g, ""))} />
        <small className="muted">Whole credits. They come out of the business balance only as messages are sent.</small></div>}
    </FormDialog>
  );
}
