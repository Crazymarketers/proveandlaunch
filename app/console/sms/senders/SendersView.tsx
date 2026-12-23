/**
 * Console sender ID review (client): requests waiting for a decision, approved names and whether each may send
 * transactional messages, and the businesses the super admin has turned transactional messages on for. A refusal or a
 * stop needs a note the business sees; allowing transactional needs the documents checked (both also checked on the
 * server and in the database).
 */
"use client";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { SenderRegistry, SenderView } from "@/products/messaging/messaging";
import { decideSenderId, setBusinessTransactional, setSenderNetwork, setSenderRegistry, setSenderTransactional } from "../actions";
import { ago } from "../format";

const DOC_LABEL: Record<string, string> = { company_registration: "Company registration", sender_authorisation: "Letter authorising the name",
  telco_approval: "Network approval", sample_messages: "Sample messages", regulator_licence: "Regulator licence" };
const REQUIRED = ["company_registration", "sender_authorisation"];

/** Renders the sender ID review. */
export function SendersView({ senders, registry, transactional, businesses, documents, tabs }: {
  senders: SenderView[]; registry: Record<string, SenderRegistry>; transactional: { tenantId: string; note: string | null; enabledAt: Date }[]; businesses: { id: string; name: string }[];
  documents: string[]; tabs: ReactNode;
}) {
  const { run } = useRun();
  const name = new Map(businesses.map((b) => [b.id, b.name]));
  const biz = (id: string) => name.get(id) ?? "A business without SMS";
  const [decide, setDecide] = useState<SenderView | null>(null);
  const [txn, setTxn] = useState<SenderView | null>(null);
  const [nets, setNets] = useState<SenderView | null>(null);
  const [onFor, setOnFor] = useState<{ tenantId: string; enabled: boolean } | null>(null);
  const waiting = senders.filter((s) => s.status === "requested");
  const decided = senders.filter((s) => s.status !== "requested");
  const on = new Set(transactional.map((t) => t.tenantId));
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">Sender IDs</h1>
        <p className="lede">Approve the names businesses send from. Transactional messages need the business turned on, and a name approved with its documents.</p></div>
        <div className="ph-r"><button type="button" className="btn ghost" onClick={() => setOnFor({ tenantId: businesses.find((b) => !on.has(b.id))?.id ?? "", enabled: true })}
          disabled={!businesses.some((b) => !on.has(b.id))}>Turn on transactional</button></div></div>
      {tabs}
      <section className="panel" aria-labelledby="sx-w"><div className="panel-h"><h2 className="h2" id="sx-w">Waiting for a decision</h2><span className="small muted">Oldest first</span></div>
        {waiting.length ? <div className="list">{waiting.map((s) => (
          <div className="li" key={s.id}><span className="grow"><b className="small"><span className="num">{s.sender}</span> · {s.country} · {biz(s.tenantId)}</b>
            <small>Asked {ago(s.createdAt)}{s.wantsTransactional ? " · wants transactional too" : ""}</small></span>
            <button type="button" className="btn ghost sm" onClick={() => setDecide(s)} aria-label={`Decide on ${s.sender} for ${biz(s.tenantId)}`}>Decide</button></div>))}</div> : <div className="empty"><b className="h2">Nothing waiting</b><span className="small">New requests from businesses appear here.</span></div>}
      </section>
      <div className="split">
        <section className="panel" aria-labelledby="sx-d"><div className="panel-h"><h2 className="h2" id="sx-d">Decided</h2></div>
          {decided.length ? <div className="list">{decided.map((s) => (
            <div className="li" key={s.id}><span className="grow"><b className="small"><span className="num">{s.sender}</span> · {s.country} · {biz(s.tenantId)}</b>
              <small>{s.status === "refused" ? `Refused: ${s.note ?? ""}` : s.transactional ? `Transactional allowed · ${s.documents.map((d) => DOC_LABEL[d] ?? d).join(", ")}` : "Marketing only"}</small>
              {registry[s.id] && <small>{registrySummary(registry[s.id])}</small>}</span>
              {s.status === "approved" && <button type="button" className="btn ghost sm" onClick={() => setNets(s)} aria-label={`Networks and registry for ${s.sender}`}>Networks</button>}
              {s.status === "approved" ? <button type="button" className="btn ghost sm" onClick={() => setTxn(s)} aria-label={`${s.transactional ? "Stop" : "Allow"} transactional messages from ${s.sender}`}>{s.transactional ? "Stop transactional" : "Allow transactional"}</button>
                : <span className="st warn">Refused</span>}</div>))}</div>
            : <div className="empty"><b className="h2">No decisions yet</b><span className="small">Approved and refused names appear here.</span></div>}
        </section>
        <section className="panel" aria-labelledby="sx-t"><div className="panel-h"><h2 className="h2" id="sx-t">Businesses allowed transactional</h2></div>
          {transactional.length ? <div className="list">{transactional.map((t) => (
            <div className="li" key={t.tenantId}><span className="grow"><b className="small">{biz(t.tenantId)}</b><small>{t.note} · since {ago(t.enabledAt)}</small></span>
              <button type="button" className="btn ghost sm" onClick={() => setOnFor({ tenantId: t.tenantId, enabled: false })} aria-label={`Turn off transactional for ${biz(t.tenantId)}`}>Turn off</button></div>))}</div>
            : <div className="empty"><b className="h2">None yet</b><span className="small">Off by default. Every business sends marketing only until you turn it on.</span></div>}
        </section>
      </div>
      {decide && <DecideDialog s={decide} biz={biz(decide.tenantId)} documents={documents} onClose={() => setDecide(null)}
        submit={(i) => runForm(run, decideSenderId({ senderId: decide.id, ...i }), () => setDecide(null))} />}
      {txn && <TxnDialog s={txn} documents={documents} onClose={() => setTxn(null)}
        submit={(i) => runForm(run, setSenderTransactional({ senderId: txn.id, transactional: !txn.transactional, ...i }), () => setTxn(null))} />}
      {nets && <NetworksDialog s={nets} reg={registry[nets.id] ?? { loaSignedOn: null, registry: null, registryRef: null, networks: [] }} onClose={() => setNets(null)}
        saveNet={(i) => runForm(run, setSenderNetwork({ senderId: nets.id, ...i }), () => setNets(null))}
        saveReg={(i) => runForm(run, setSenderRegistry({ senderId: nets.id, ...i }), () => setNets(null))} />}
      {onFor && <BusinessDialog start={onFor} businesses={onFor.enabled ? businesses.filter((b) => !on.has(b.id)) : businesses} onClose={() => setOnFor(null)}
        submit={(i) => runForm(run, setBusinessTransactional({ ...i, enabled: onFor.enabled }), () => setOnFor(null))} />}
    </>
  );
}

/** The document checkboxes, required ones marked. */
function Docs({ all, value, set }: { all: string[]; value: string[]; set: (v: string[]) => void }) {
  return (
    <fieldset className="stack s4" style={{ border: 0, padding: 0, margin: 0 }}><legend className="flabel">Documents you checked</legend>
      {all.map((d, i) => <label key={d} className="check small"><input type="checkbox" name={i === 0 ? "documents" : undefined} checked={value.includes(d)}
        onChange={(e) => set(e.target.checked ? [...value, d] : value.filter((x) => x !== d))} /> {DOC_LABEL[d] ?? d}{REQUIRED.includes(d) ? " (required)" : ""}</label>)}
    </fieldset>
  );
}

function DecideDialog({ s, biz, documents, onClose, submit }: { s: SenderView; biz: string; documents: string[]; onClose: () => void;
  submit: (i: { approve: boolean; note?: string; transactional?: boolean; documents?: string[] }) => Promise<FormError> }) {
  const [approve, setApprove] = useState(true);
  const [note, setNote] = useState("");
  const [txn, setTxn] = useState(false);
  const [docs, setDocs] = useState<string[]>([]);
  const go = async () => {
    if (!approve && !note.trim()) return "Say why it’s refused, so the business knows what to change.";
    if (approve && txn && REQUIRED.some((r) => !docs.includes(r))) return "Check the company registration and the letter authorising the name before allowing transactional messages.";
    return submit({ approve, ...(note.trim() ? { note: note.trim() } : {}), ...(approve ? { transactional: txn, documents: txn ? docs : [] } : {}) });
  };
  return (
    <FormDialog eyebrow={biz} title={`Decide on ${s.sender} (${s.country})`} verb={approve ? "Approve name" : "Refuse name"} danger={!approve} onClose={onClose} onSubmit={go}>
      <fieldset className="stack s4" style={{ border: 0, padding: 0, margin: 0 }}><legend className="flabel">Decision</legend>
        <label className="check small"><input type="radio" name="dx" checked={approve} onChange={() => setApprove(true)} /> Approve</label>
        <label className="check small"><input type="radio" name="dx" checked={!approve} onChange={() => setApprove(false)} /> Refuse</label></fieldset>
      {approve && <label className="check small"><input type="checkbox" checked={txn} onChange={(e) => setTxn(e.target.checked)} /> Also allow transactional messages{s.wantsTransactional ? " (the business asked)" : ""}</label>}
      {approve && txn && <Docs all={documents} value={docs} set={setDocs} />}
      <div className="field"><label htmlFor="dx-n">{approve ? "Note for the business (optional)" : "Why it’s refused (the business sees this)"}</label>
        <input id="dx-n" name="note" className="input" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} /></div>
    </FormDialog>
  );
}

function TxnDialog({ s, documents, onClose, submit }: { s: SenderView; documents: string[]; onClose: () => void;
  submit: (i: { documents?: string[]; note?: string }) => Promise<FormError> }) {
  const [docs, setDocs] = useState<string[]>(s.documents);
  const [note, setNote] = useState("");
  const allow = !s.transactional;
  const go = async () => {
    if (allow && REQUIRED.some((r) => !docs.includes(r))) return "Check the company registration and the letter authorising the name first.";
    if (!allow && !note.trim()) return "Say why, so the business knows what to send.";
    return submit(allow ? { documents: docs, ...(note.trim() ? { note: note.trim() } : {}) } : { note: note.trim() });
  };
  return (
    <FormDialog eyebrow={`${s.sender} · ${s.country}`} title={allow ? "Allow transactional messages" : "Stop transactional messages"} verb={allow ? "Allow transactional" : "Stop transactional"} danger={!allow} onClose={onClose} onSubmit={go}>
      {allow ? <Docs all={documents} value={docs} set={setDocs} /> : <p className="small">Transactional messages from this name that are waiting to go are held, and new ones are refused.</p>}
      <div className="field"><label htmlFor="tx-n">{allow ? "Note (optional)" : "Why (the business sees this)"}</label><input id="tx-n" name="note" className="input" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} /></div>
    </FormDialog>
  );
}

function BusinessDialog({ start, businesses, onClose, submit }: { start: { tenantId: string; enabled: boolean }; businesses: { id: string; name: string }[];
  onClose: () => void; submit: (i: { tenantId: string; note: string }) => Promise<FormError> }) {
  const [t, setT] = useState(start.tenantId);
  const [note, setNote] = useState("");
  const go = async () => (!t ? "Pick a business." : !note.trim() ? (start.enabled ? "Say what you checked." : "Say why.") : submit({ tenantId: t, note: note.trim() }));
  return (
    <FormDialog eyebrow="Transactional messages" title={start.enabled ? "Turn on for a business" : "Turn off for this business"} verb={start.enabled ? "Turn on" : "Turn off"}
      danger={!start.enabled} onClose={onClose} onSubmit={go}>
      {start.enabled ? <div className="field"><label htmlFor="bt-b">Business</label><select id="bt-b" name="tenantId" className="select" value={t} onChange={(e) => setT(e.target.value)}>
        {businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></div>
        : <p className="small">Its transactional messages waiting to go are held, and new ones are refused until you turn it on again.</p>}
      <div className="field"><label htmlFor="bt-n">{start.enabled ? "What you checked" : "Why"} (saved in the audit log)</label><input id="bt-n" name="note" className="input" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} /></div>
    </FormDialog>
  );
}

/** One line: each network's answer, the letter's date (flagged when over 30 days old) and the registry reference. */
function registrySummary(r: SenderRegistry): string {
  const parts: string[] = [];
  if (r.networks.length) parts.push(r.networks.map((n) => `${n.network} ${n.status}`).join(", "));
  if (r.loaSignedOn) parts.push(`Letter ${r.loaSignedOn}${Date.now() - Date.parse(`${r.loaSignedOn}T00:00:00Z`) > 30 * 86_400_000 ? " (over 30 days old)" : ""}`);
  if (r.registry) parts.push(`${REGISTRY_LABEL[r.registry] ?? r.registry}${r.registryRef ? ` ${r.registryRef}` : ""}`);
  return parts.length ? parts.join(" · ") : "No network answers recorded yet";
}

const REGISTRY_LABEL: Record<string, string> = { mef: "MEF SenderID registry (UK)", comreg: "ComReg register (Ireland)" };

/**
 * Records one network's answer about a name, or the letter of authorisation and registry (IND-024 G11). Two forms in
 * one dialog, each with its own button, because they are saved separately and audited separately.
 */
function NetworksDialog({ s, reg, onClose, saveNet, saveReg }: { s: SenderView; reg: SenderRegistry; onClose: () => void;
  saveNet: (i: { network: string; status: "submitted" | "approved" | "refused" | null; note?: string }) => Promise<FormError>;
  saveReg: (i: { loaSignedOn: string | null; registry: "mef" | "comreg" | null; registryRef: string | null }) => Promise<FormError> }) {
  const [mode, setMode] = useState<"network" | "registry">("network");
  const [network, setNetwork] = useState("");
  const [status, setStatus] = useState<"submitted" | "approved" | "refused" | "remove">("approved");
  const [note, setNote] = useState("");
  const [loa, setLoa] = useState(reg.loaSignedOn ?? "");
  const [registry, setRegistry] = useState(reg.registry ?? "");
  const [ref, setRef] = useState(reg.registryRef ?? "");
  const go = async (): Promise<FormError> => {
    if (mode === "network") {
      if (!/^[a-z0-9_]{1,20}$/.test(network.trim().toLowerCase())) return { error: "Use the network's short name, for example mtn.", field: "network" };
      if (status === "refused" && !note.trim()) return { error: "Say why the network refused it, so the business knows what to change.", field: "note" };
      return saveNet({ network: network.trim().toLowerCase(), status: status === "remove" ? null : status, ...(note.trim() ? { note: note.trim() } : {}) });
    }
    if (ref.trim() && !registry) return { error: "Choose the registry the reference belongs to.", field: "registry" };
    return saveReg({ loaSignedOn: loa || null, registry: (registry || null) as "mef" | "comreg" | null, registryRef: ref.trim() || null });
  };
  return (
    <FormDialog eyebrow={`${s.sender} · ${s.country}`} title="Networks and registry" verb={mode === "network" ? (status === "remove" ? "Remove network" : "Save network") : "Save registry details"}
      danger={mode === "network" && status === "remove"} onClose={onClose} onSubmit={go}>
      <p className="small">{registrySummary(reg)}</p>
      <fieldset className="stack s4" style={{ border: 0, padding: 0, margin: 0 }}><legend className="flabel">Change</legend>
        <label className="check small"><input type="radio" name="nm" checked={mode === "network"} onChange={() => setMode("network")} /> One network’s answer</label>
        <label className="check small"><input type="radio" name="nm" checked={mode === "registry"} onChange={() => setMode("registry")} /> Letter of authorisation and registry</label></fieldset>
      {mode === "network" ? <>
        <div className="field"><label htmlFor="nw-n">Network</label><input id="nw-n" name="network" className="input" maxLength={20} value={network} onChange={(e) => setNetwork(e.target.value)} placeholder="mtn" /></div>
        <div className="field"><label htmlFor="nw-s">Answer</label><select id="nw-s" name="status" className="select" value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
          <option value="approved">Approved, live</option><option value="submitted">Sent, waiting for the network</option><option value="refused">Refused</option><option value="remove">Remove this network</option></select></div>
        <div className="field"><label htmlFor="nw-t">{status === "refused" ? "Why (the business sees this)" : "Note for the business (optional)"}</label>
          <input id="nw-t" name="note" className="input" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} /></div>
      </> : <>
        <div className="field"><label htmlFor="nw-l">Date on the letter of authorisation</label><input id="nw-l" name="loaSignedOn" type="date" className="input" value={loa} onChange={(e) => setLoa(e.target.value)} />
          <small className="muted">UK networks ask for a letter under 30 days old when they check a name.</small></div>
        <div className="field"><label htmlFor="nw-r">Registry</label><select id="nw-r" name="registry" className="select" value={registry} onChange={(e) => setRegistry(e.target.value)}>
          <option value="">Not registered</option><option value="mef">MEF SenderID registry (UK)</option><option value="comreg">ComReg register (Ireland)</option></select></div>
        <div className="field"><label htmlFor="nw-f">Registry reference</label><input id="nw-f" name="registryRef" className="input" maxLength={40} value={ref} onChange={(e) => setRef(e.target.value)} /></div>
      </>}
    </FormDialog>
  );
}
