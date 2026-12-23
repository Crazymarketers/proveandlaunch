/**
 * Console replies by country (client): one row per country that has a setting, and the form to set one. A country
 * with no row takes no replies. The server refuses a change that would stop a reply number already given out.
 */
"use client";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { CountryReplies } from "@/products/messaging/messaging";
import { setCountryReplies } from "../actions";

const BLANK: CountryReplies = { country: "", replies: true, shortcode: true, longNumber: false, stopHelp: true, note: null };
const kinds = (c: CountryReplies) => [c.shortcode && "Short codes", c.longNumber && "Phone numbers"].filter(Boolean).join(" and ");

/** Renders the reply settings. */
export function CountriesView({ rows, tabs }: { rows: CountryReplies[]; tabs: ReactNode }) {
  const { run } = useRun();
  const [edit, setEdit] = useState<(CountryReplies & { isNew: boolean }) | null>(null);
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">Replies by country</h1>
        <p className="lede">Whether people can text back, and to which kind of number. Networks never carry a reply to a sender name.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={() => setEdit({ ...BLANK, isNew: true })}>Set a country</button></div></div>
      {tabs}
      {rows.length ? (
        <><div className="tbl-wrap wide-only" role="region" aria-label="Replies by country" tabIndex={0}><table className="tbl"><thead><tr><th>Country</th><th>Replies</th><th>To</th><th>STOP and HELP answered</th><th>Note</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
          {rows.map((c) => <tr key={c.country}><td className="num">{c.country}</td><td>{c.replies ? <span className="st ok">On</span> : <span className="st warn">Off</span>}</td>
            <td className="small">{c.replies ? kinds(c) : "—"}</td><td className="small">{c.stopHelp ? "Yes, automatically" : "No"}</td><td className="small">{c.note ?? ""}</td>
            <td className="acts"><button type="button" className="btn ghost sm" onClick={() => setEdit({ ...c, isNew: false })} aria-label={`Change replies for ${c.country}`}>Change</button></td></tr>)}
        </tbody></table></div>
        <section className="panel narrow-only" aria-label="Replies by country"><div className="list">{rows.map((c) => (
          <div className="li" key={c.country}><span className="grow"><b className="small"><span className="num">{c.country}</span> · {c.replies ? `replies to ${kinds(c).toLowerCase()}` : "no replies"}</b>
            <small>{c.stopHelp ? "STOP and HELP answered" : "STOP and HELP not answered"}{c.note ? ` · ${c.note}` : ""}</small></span>
            <button type="button" className="btn ghost sm" onClick={() => setEdit({ ...c, isNew: false })} aria-label={`Change replies for ${c.country}`}>Change</button></div>))}</div></section></>
      ) : <section className="panel empty"><h2 className="h2">No country takes replies yet</h2><span className="small">Until you set one, marketing texts there need another way to opt out, such as a link.</span>
        <button type="button" className="btn ghost" onClick={() => setEdit({ ...BLANK, isNew: true })}>Set a country</button></section>}
      <p className="small muted">A STOP that reaches us is always honoured, whatever is set here.</p>
      {edit && <CountryDialog start={edit} onClose={() => setEdit(null)} submit={(c) => runForm(run, setCountryReplies(c), () => setEdit(null))} />}
    </>
  );
}

function CountryDialog({ start, onClose, submit }: { start: CountryReplies & { isNew: boolean }; onClose: () => void;
  submit: (c: { country: string; replies: boolean; shortcode: boolean; longNumber: boolean; stopHelp: boolean; note?: string }) => Promise<FormError> }) {
  const [c, setC] = useState(start);
  const go = async () => {
    const country = c.country.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(country)) return "Use a two-letter country code, like NG.";
    if (c.replies && !c.shortcode && !c.longNumber) return "Choose short codes, phone numbers or both.";
    // Off means off: nothing else can be on while replies are off (the server checks the same).
    const off = !c.replies;
    return submit({ country, replies: c.replies, shortcode: !off && c.shortcode, longNumber: !off && c.longNumber, stopHelp: !off && c.stopHelp, ...(c.note?.trim() ? { note: c.note.trim() } : {}) });
  };
  const box = (k: "replies" | "shortcode" | "longNumber" | "stopHelp", label: string, disabled = false) => (
    <label className="check small"><input type="checkbox" name={k} checked={c[k]} disabled={disabled} onChange={(e) => setC({ ...c, [k]: e.target.checked })} /> {label}</label>);
  return (
    <FormDialog eyebrow="Replies" title={start.isNew ? "Set a country" : `Replies in ${start.country}`} verb="Save settings" onClose={onClose} onSubmit={go}>
      {start.isNew && <div className="field"><label htmlFor="cr-c">Country</label><input id="cr-c" name="country" className="input" maxLength={2} value={c.country} onChange={(e) => setC({ ...c, country: e.target.value })} /><small className="muted">Two letters, like NG.</small></div>}
      {box("replies", "People can text back in this country")}
      {box("shortcode", "To short codes (3 to 8 digits)", !c.replies)}
      {box("longNumber", "To phone numbers", !c.replies)}
      {box("stopHelp", "Answer STOP and HELP automatically", !c.replies)}
      <div className="field"><label htmlFor="cr-n">Note (optional)</label><input id="cr-n" className="input" maxLength={300} value={c.note ?? ""} onChange={(e) => setC({ ...c, note: e.target.value })} /></div>
    </FormDialog>
  );
}
