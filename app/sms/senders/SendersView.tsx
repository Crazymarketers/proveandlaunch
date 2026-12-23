/**
 * Sender IDs (client): the business's names with their state, and the form an SMS manager uses to ask for a new one.
 * Nobody here decides a request; the super admin does, so the form only asks.
 */
"use client";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { FIELDS_GRID, FormDialog, type FormError } from "@/components/console/FormDialog";
import type { MySender, SenderNetwork } from "@/products/messaging/messaging";
import { requestSenderId } from "../actions";

// Countries we can register names in today; Nigeria first (owner, 11 Dec 2026). The server accepts any ISO code.
const COUNTRIES = [["NG", "Nigeria"], ["GH", "Ghana"], ["KE", "Kenya"], ["ZA", "South Africa"], ["UG", "Uganda"], ["GB", "United Kingdom"], ["US", "United States"]] as const;
const countryName = (c: string) => COUNTRIES.find(([k]) => k === c)?.[1] ?? c;

const STATE: Record<MySender["status"], [string, string]> = { approved: ["Approved", "ok"], requested: ["Waiting for us", ""], refused: ["Refused", "alert"] };
// Each network's own answer (Nigerian networks approve a name one by one), in plain words.
const NET_STATE: Record<SenderNetwork["status"], string> = { approved: "live", submitted: "waiting for the network", refused: "refused" };
const NET_NAME: Record<string, string> = { mtn: "MTN", airtel: "Airtel", glo: "Glo", "9mobile": "9mobile" };

/** Renders the page. */
export function SendersView({ senders, networks, manage }: { senders: MySender[]; networks: Record<string, SenderNetwork[]>; manage: boolean }) {
  const [ask, setAsk] = useState(false);
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS</span><h1 className="display d-m">Sender IDs</h1>
        <p className="lede">You can send under any name you type on Send SMS. Registering a name here is optional: we ask the networks to carry it, so it’s less likely to be changed or dropped.</p></div>
        <div className="ph-r">{manage && <button type="button" className="btn lime" onClick={() => setAsk(true)}>Request a sender name</button>}</div></div>
      {senders.length ? <section className="panel" aria-label="Your sender names"><div className="list">
        {senders.map((s) => { const [label, tag] = STATE[s.status]; return (
          <div className="li" key={s.id}><span className="grow"><b className="num">{s.sender}</b>
            <small>{countryName(s.country)} · {s.transactional ? "Marketing and transactional" : s.wantsTransactional && s.status !== "refused" ? "Marketing; transactional waiting for documents" : "Marketing"}</small>
            {s.note && <small>Our note: {s.note}</small>}
            {!!networks[s.id]?.length && <small>By network: {networks[s.id].map((x) => `${NET_NAME[x.network] ?? x.network} ${NET_STATE[x.status]}${x.note ? ` (${x.note})` : ""}`).join(" · ")}</small>}</span>
            <span className={"tag " + tag}>{label}</span></div>); })}
      </div></section> : <section className="panel empty"><h2 className="h2">No sender names yet</h2>
        <span className="small">{manage ? "Ask for the name your customers know you by, like your brand. Up to 11 letters." : "Ask the owner or your marketing lead to request one."}</span>
        {manage && <button type="button" className="btn ghost" onClick={() => setAsk(true)}>Request a sender name</button>}</section>}
      {ask && <Ask onClose={() => setAsk(false)} />}
    </div>
  );
}

function Ask({ onClose }: { onClose: () => void }) {
  const { run } = useRun();
  const [f, setF] = useState({ sender: "", country: "NG", wantsTransactional: false });
  const go = async (): Promise<FormError> => {
    if (!f.sender.trim()) return { error: "Enter the sender name.", field: "sender" };
    let field: string | undefined;
    const err = await run(requestSenderId({ sender: f.sender.trim(), country: f.country, wantsTransactional: f.wantsTransactional }), { onFail: (r) => { field = r.field; } });
    if (err) return { error: err, field };
    onClose();
  };
  return (
    <FormDialog eyebrow="Sender IDs" title="Request a sender name" verb="Send request" onClose={onClose} onSubmit={go}>
      <div style={FIELDS_GRID}>
        <div className="field"><label htmlFor="sr-s">Sender name</label><input id="sr-s" name="sender" className="input" maxLength={15} value={f.sender} onChange={(e) => setF({ ...f, sender: e.target.value })} aria-describedby="sr-sh" />
          <small className="muted" id="sr-sh">Up to 11 letters and digits, or a phone number. Use your brand, not a general word.</small></div>
        <div className="field"><label htmlFor="sr-c">Country</label><select id="sr-c" name="country" className="select" value={f.country} onChange={(e) => setF({ ...f, country: e.target.value })}>
          {COUNTRIES.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
      </div>
      <label className="check small"><input type="checkbox" name="wantsTransactional" checked={f.wantsTransactional} onChange={(e) => setF({ ...f, wantsTransactional: e.target.checked })} />
        Also for transactional messages (alerts, receipts)</label>
      {f.wantsTransactional && <p className="notice small">We’ll ask for your company registration and a letter authorising the name before transactional messages are allowed.</p>}
    </FormDialog>
  );
}
