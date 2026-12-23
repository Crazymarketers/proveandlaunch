/**
 * Console releases and switches (client): every part of the platform with its state (On, Soon, Hidden), and every
 * business with what is switched off for it by name. Both save through server actions that check the permission, ask
 * for a reason when something is taken away, and write the audit log. Nothing here decides who may see what.
 */
"use client";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import { PartSwitches } from "@/components/parts/PartSwitches";
import type { BusinessParts, Release, ReleaseState } from "@/platform/identity";
import { PART_KEYS, PART_PRODUCTS, partInfo, partList, partPath, type PartKey } from "@/platform/identity/parts";
import { setBusinessParts, setRelease } from "../actions";

type Row = BusinessParts & { reseller: boolean; under: string | null };
const STATES: readonly [ReleaseState, string, string][] = [["on", "On", "ok"], ["soon", "Soon", "warn"], ["off", "Hidden", "bad"]];
const EFFECT: Record<ReleaseState, string> = {
  on: "Everyone whose product, role and switches allow it can open it from their next page.",
  soon: "Owners see it greyed out and marked Soon. Nobody can open it.",
  off: "Nobody sees it at all, and nobody can open it.",
};
const BUILT = PART_KEYS.filter((k) => partInfo(k).built);
const day = (d: Date | string) => new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** Renders the page. */
export function ReleasesView({ parts, rows }: { parts: Release[]; rows: Row[] }) {
  const { run } = useRun();
  const [part, setPart] = useState<Release | null>(null);
  const [business, setBusiness] = useState<Row | null>(null);
  const [q, setQ] = useState("");
  const by = Object.fromEntries(parts.map((p) => [p.key, p])) as Record<PartKey, Release>;
  const count = (s: ReleaseState) => parts.filter((p) => p.state === s).length;
  const limited = rows.filter((r) => r.off.length);
  const find = q.trim().toLowerCase();
  // Resellers first: a switch there reaches the most people.
  const shown = rows.filter((r) => r.name.toLowerCase().includes(find)).sort((a, b) => Number(b.reseller) - Number(a.reseller) || a.name.localeCompare(b.name));
  const unreleased = Object.fromEntries(parts.filter((p) => p.state !== "on").map((p) => [p.key, p.state === "soon" ? "Soon for everyone" : "Hidden for everyone"]));
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">Plans &amp; partners</span><h1 className="display d-m">Releases &amp; switches</h1>
        <p className="lede">Release each part when it’s ready. Then switch parts off for one reseller or company. Resellers and owners can only pass on what they have.</p></div></div>
      <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">Released</span><b>{count("on")}</b><span className="delta">open to businesses</span></div>
        <div className="kpi"><span className="eyebrow">Soon</span><b>{count("soon")}</b><span className="delta">owners see them greyed out</span></div>
        <div className="kpi"><span className="eyebrow">Hidden</span><b>{count("off")}</b><span className="delta">nobody sees them</span></div>
        <div className="kpi"><span className="eyebrow">Businesses with parts off</span><b>{limited.length.toLocaleString("en-GB")}</b><span className="delta">of {rows.length.toLocaleString("en-GB")}</span></div>
      </div>

      <section className="panel" aria-labelledby="rl-h"><div className="panel-h"><h2 className="h2" id="rl-h">Releases, for everyone</h2></div>
        {PART_PRODUCTS.map((product) => {
          const keys = PART_KEYS.filter((k) => k === product || k.startsWith(product + "."));
          const on = keys.filter((k) => by[k].state === "on").length;
          return (
            <details key={product} className="part-group">
              <summary><b>{partInfo(product).label}</b> <State s={by[product].state} /> <span className="small muted">{on} of {keys.length} released</span></summary>
              <div className="list">{keys.map((k) => (
                <div className="li" key={k} style={{ paddingLeft: 20 + (k.split(".").length - 1) * 18 }}>
                  <span className="grow"><b className="small">{partInfo(k).label} <State s={by[k].state} /></b>
                    <small>{partInfo(k).built ? partInfo(k).blurb : `${partInfo(k).blurb} Not built yet.`}{by[k].updatedAt && partInfo(k).built ? ` Changed ${day(by[k].updatedAt!)}.` : ""}</small></span>
                  <button type="button" className="btn ghost sm" onClick={() => setPart(by[k])} aria-label={`Change release of ${partPath(k)}`}>Change</button>
                </div>))}</div>
            </details>
          );
        })}
      </section>

      <section className="panel" aria-labelledby="bp-h"><div className="panel-h"><h2 className="h2" id="bp-h">One business</h2>
        <div className="field" style={{ margin: 0 }}><label htmlFor="bp-q" className="sr-only">Find a business</label>
          <input id="bp-q" className="input" placeholder="Find a business" value={q} onChange={(e) => setQ(e.target.value)} /></div></div>
        {shown.length ? <div className="list">{shown.map((r) => (
          <div className="li" key={r.tenantId}><span className="grow">
            <b className="small">{r.name} {r.reseller && <span className="tag">Reseller</span>} {r.off.length ? <span className="st warn">{r.off.length} off</span> : <span className="st ok">All on</span>}</b>
            {(r.off.length > 0 || r.under) && <small>{[r.off.length ? `Off: ${partList(r.off)}${r.note ? ` · “${r.note}”` : ""}` : "", r.under ? `Customer of ${r.under}, whose switches apply too` : ""].filter(Boolean).join(" · ")}</small>}</span>
            <button type="button" className="btn ghost sm" onClick={() => setBusiness(r)} aria-label={`Change what ${r.name} sees`}>Change</button></div>))}</div>
          : <div className="pad empty"><span className="small">{rows.length ? "No business matches that name. Clear the search to see them all." : "No businesses yet. They show here when they sign up."}</span></div>}
      </section>

      {part && <EditRelease part={part} onClose={() => setPart(null)} submit={(state, reason) => runForm(run, setRelease({ key: part.key, state, ...(reason ? { reason } : {}) }), () => setPart(null))} />}
      {business && <EditBusiness row={business} notes={unreleased} onClose={() => setBusiness(null)} submit={(off, note) => runForm(run, setBusinessParts({ tenantId: business.tenantId, off, note }), () => setBusiness(null))} />}
    </div>
  );
}

function State({ s }: { s: ReleaseState }) {
  const [, label, tone] = STATES.find(([x]) => x === s)!;
  return <span className={"st " + tone}>{label}</span>;
}

function EditRelease({ part, onClose, submit }: { part: Release; onClose: () => void; submit: (s: ReleaseState, reason: string) => Promise<FormError> }) {
  const { label, built } = partInfo(part.key);
  const [state, setState] = useState<ReleaseState>(part.state);
  const [reason, setReason] = useState("");
  const taking = part.state === "on" && state !== "on";
  return (
    <FormDialog eyebrow="Release, for everyone" title={partPath(part.key)} verb={state === "on" ? "Release to everyone" : state === "soon" ? "Mark as Soon" : "Hide from everyone"} danger={taking} onClose={onClose} onSubmit={() => submit(state, reason.trim())}>
      <fieldset className="stack s8" style={{ border: 0, padding: 0, margin: 0 }}><legend className="sr-only">State of {label}</legend>
        {STATES.map(([s, name]) => <label key={s} className="check small"><input type="radio" name="state" value={s} checked={state === s} disabled={s === "on" && !built} onChange={() => setState(s)} />
          <span><b>{name}</b><small className="muted" style={{ display: "block" }}>{s === "on" && !built ? `${label} isn’t built yet, so it can’t be released.` : EFFECT[s]}</small></span></label>)}
      </fieldset>
      {taking && <p className="small" role="status">Every business loses {label} from its next page{part.key.startsWith("messaging") ? ", and sending through it stops at once" : ""}. Nothing they saved is deleted.</p>}
      <div className="field"><label htmlFor="rl-r">Why (saved in the audit log)</label><input id="rl-r" name="reason" className="input" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
        <small className="muted">{taking ? "Needed when you take something away." : "Optional."}</small></div>
    </FormDialog>
  );
}

function EditBusiness({ row, notes, onClose, submit }: { row: Row; notes: Partial<Record<PartKey, string>>; onClose: () => void; submit: (off: PartKey[], note: string) => Promise<FormError> }) {
  const [off, setOff] = useState<PartKey[]>(row.off);
  const [note, setNote] = useState(row.note ?? "");
  return (
    <FormDialog eyebrow="What they see" title={row.name} verb="Save switches" wide onClose={onClose} onSubmit={() => submit(off, note.trim())}>
      <p className="small">Ticked parts are on, if their plan includes them.{row.reseller ? " Anything you switch off here is off for this reseller’s customers too." : ""} Billing, settings and support always stay open.</p>
      <PartSwitches id="bp" offered={BUILT} off={off} onChange={setOff} notes={notes} />
      <div className="field"><label htmlFor="bp-n">Why (the business doesn’t see this)</label><input id="bp-n" name="note" className="input" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
        <small className="muted">Needed when you switch something off.</small></div>
    </FormDialog>
  );
}
