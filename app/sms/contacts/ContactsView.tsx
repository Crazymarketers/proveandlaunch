/**
 * The address book (client): groups with their counts per network, a new group from a file or pasted numbers, the free
 * number tools, and recently deleted groups. Files are read in the browser (components/sms/numbersFile.ts) and saved in
 * pieces, so a million numbers never travel in one request. The browser's check (checkNumbers) is the same as the
 * server's, so the counts shown before saving are the counts saved; the server cleans and checks everything again.
 */
"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, type FormError } from "@/components/console/FormDialog";
import { readNumbersFile } from "@/components/sms/numbersFile";
import type { ConsentProof, ContactGroup } from "@/products/messaging/messaging";
import { checkNumbers, numbersInText, splitByNetwork, type NumberCheck } from "@/products/messaging/messaging/numbers";
import { addGroupNumbers, contactConsent, createContactGroup, deleteContactGroup, renameContactGroup, restoreContactGroup, splitContactGroup } from "../actions";
import { n, network } from "../format";

/** Numbers per request: inside the server's 50,000 and the 2 MB request limit (next.config.ts). */
const PIECE = 20_000;
/** A group's ceiling (products/messaging/messaging GROUP_MAX_NUMBERS); checked again on the server. */
const MAX = 1_000_000;
const NETS = ["mtn", "airtel", "glo", "9mobile", "other"];

/** The network counts of a group as short tags, biggest first. */
function Networks({ counts }: { counts: Record<string, number> }) {
  const list = Object.entries(counts).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  if (!list.length) return <span className="muted small">No numbers yet</span>;
  return <span className="row" style={{ gap: 6, flexWrap: "wrap" }}>{list.map(([k, v]) => <span key={k} className="tag"><span>{network(k)}</span>&nbsp;<span className="num">{n(v)}</span></span>)}</span>;
}

/** Renders the address book page. */
export function ContactsView({ groups, deleted, space }: { groups: ContactGroup[]; deleted: ContactGroup[]; space: string }) {
  const { fire } = useRun();
  const router = useRouter();
  const [making, setMaking] = useState(false);
  const [rename, setRename] = useState<ContactGroup | null>(null);
  const [remove, setRemove] = useState<ContactGroup | null>(null);
  const total = groups.reduce((s, g) => s + g.size, 0);
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">{space}</span><h1 className="display d-m">Address book</h1>
        <p className="lede">Save your lists once, see them by network, and send to them again from any campaign.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={() => setMaking(true)}>New group</button></div></div>

      <div className="kpis k3">
        <div className="kpi"><span className="eyebrow">Groups</span><b>{n(groups.length)}</b></div>
        <div className="kpi"><span className="eyebrow">Numbers saved</span><b>{n(total)}</b><span className="delta">across all groups</span></div>
        <div className="kpi"><span className="eyebrow">Send to a group</span><b className="small" style={{ fontSize: 14 }}><Link href="/sms/campaigns?new=1">Start a campaign</Link></b><span className="delta">then pick groups as its numbers</span></div>
      </div>

      {groups.length ? <section className="panel" aria-labelledby="ab-h">
        <div className="panel-h"><h2 className="h2" id="ab-h">Groups</h2></div>
        <div className="tbl-wrap" role="region" aria-label="Groups" tabIndex={0}><table className="tbl"><thead><tr><th>Group</th><th className="r">Numbers</th><th className="wide-only">Networks</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
          {groups.map((g) => <tr key={g.id}>
            <td><b className="small">{g.name}</b><small>Agreed: {g.consentSource}</small></td>
            <td className="r num">{n(g.size)}</td>
            <td className="wide-only"><Networks counts={g.networks} /></td>
            <td className="r"><div className="row" style={{ gap: 6, justifyContent: "flex-end", flexWrap: "wrap" }}>
              {Object.keys(g.networks).length > 1 && <button type="button" className="btn ghost sm" onClick={() => fire(splitContactGroup({ groupId: g.id }))}>Split by network</button>}
              <button type="button" className="btn ghost sm" onClick={() => setRename(g)}>Rename</button>
              <button type="button" className="btn ghost sm" onClick={() => setRemove(g)}>Delete</button></div></td>
          </tr>)}
        </tbody></table></div>
      </section> : <section className="panel empty"><h2 className="h2">No groups yet</h2>
        <span className="small">Upload a list from Excel, CSV or text, or paste numbers. We clean them up, remove repeats and count each network for you.</span>
        <button type="button" className="btn ghost" onClick={() => setMaking(true)}>New group</button></section>}

      <NumberTools />

      <ConsentLookup />

      {deleted.length > 0 && <section className="panel" aria-labelledby="ab-d">
        <div className="panel-h"><h2 className="h2" id="ab-d">Deleted in the last 30 days</h2></div>
        <div className="list">{deleted.map((g) => <div className="li" key={g.id}><span className="grow"><b className="small">{g.name}</b>
          <small>{n(g.size)} numbers · deleted {g.deletedAt ? new Date(g.deletedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) : ""} · removed for good 30 days after</small></span>
          <button type="button" className="btn ghost sm" onClick={() => fire(restoreContactGroup({ groupId: g.id }))}>Bring back</button></div>)}</div>
      </section>}

      {making && <NewGroup onClose={() => setMaking(false)} />}
      {rename && <Rename g={rename} onClose={() => setRename(null)} />}
      {remove && <FormDialog eyebrow="Address book" title={`Delete ${remove.name}?`} verb="Delete group" danger onClose={() => setRemove(null)}
        onSubmit={async () => { const r = await deleteContactGroup({ groupId: remove.id }); if (!r.ok) return { error: r.error }; setRemove(null); router.refresh(); }}>
        <p className="small">Its {n(remove.size)} numbers stop showing at once. You can bring the group back for 30 days; after that it is removed for good. Campaigns already made from it aren’t changed.</p>
      </FormDialog>}
    </div>
  );
}

/** Reads numbers from a pasted box or a chosen file, with the shared file reader. */
function useNumbers() {
  const [text, setText] = useState("");
  const [file, setFile] = useState<{ name: string; numbers: string[] } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  // Changing the key gives a fresh, empty file input (instead of reaching into it with a ref).
  const [inputKey, setInputKey] = useState(0);
  async function choose(f: File | undefined) {
    setFileError(null);
    if (!f) return setFile(null);
    setReading(true);
    try { setFile(await readNumbersFile(f)); } catch (e) { setFile(null); setFileError((e as Error).message || "We couldn’t read that file. Save it as CSV and try again."); }
    setReading(false);
  }
  const raw = file ? file.numbers : numbersInText(text);
  const clear = () => { setText(""); setFile(null); setInputKey((k) => k + 1); };
  return { text, setText, file, choose, fileError, reading, raw, inputKey, clear };
}

/** The paste box and file picker, shared by the new-group form and the number tools. */
function Source({ id, s, disabled }: { id: string; s: ReturnType<typeof useNumbers>; disabled?: boolean }) {
  return <>
    <div className="field"><label htmlFor={`${id}-t`}>Paste numbers</label>
      <textarea id={`${id}-t`} className="input" rows={5} value={s.text} disabled={!!s.file || disabled} onChange={(e) => s.setText(e.target.value)} placeholder={"08031234567\n+2348031234567"} aria-describedby={`${id}-th`} />
      <small className="muted" id={`${id}-th`}>One per line or separated by commas. Local numbers like 0803… are read as Nigerian.</small></div>
    <div className="field"><label htmlFor={`${id}-f`}>Or choose a file</label>
      <input id={`${id}-f`} key={s.inputKey} type="file" accept=".xlsx,.csv,.txt,text/csv,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="input" disabled={disabled}
        onChange={(e) => void s.choose(e.target.files?.[0])} />
      <small className="muted">Excel (.xlsx), CSV or text, up to {n(MAX)} numbers. We read the phone numbers and ignore other columns.</small></div>
    {s.fileError && <p className="notice alert small" role="alert">{s.fileError}</p>}
    {s.reading && <p className="small muted" aria-live="polite">Reading the file…</p>}
  </>;
}

/** The counts the check found, in one line plus the network split. */
function CheckSummary({ c }: { c: NumberCheck }) {
  return <div className="stack s8" aria-live="polite">
    <p className="small"><b className="num">{n(c.valid.length)}</b> good numbers · <span className="num">{n(c.duplicates)}</span> repeats removed · <span className="num">{n(c.invalid)}</span> not valid</p>
    <Networks counts={c.perNetwork} />
  </div>;
}

/** How people can have agreed to texts, in the business's words (the server checks the same list, CONSENT_HOW). */
const CONSENT_WAYS: [string, string][] = [["web_form", "A form on our website or app"], ["in_store", "In person, at our shop or event"],
  ["text_reply", "They texted us to join"], ["call", "On a phone call"], ["in_writing", "On paper, signed"], ["other", "Another way"]];

/** Makes a group from a file or pasted numbers, optionally one group per network, saved in pieces. */
function NewGroup({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const s = useNumbers();
  const [name, setName] = useState("");
  const [source, setSource] = useState("");
  const [split, setSplit] = useState(false);
  const [consent, setConsent] = useState(false);
  // Kept on every number (IND-024 G12), so the business can show when and how each person agreed.
  const [how, setHow] = useState("");
  const [words, setWords] = useState("");
  const [on, setOn] = useState("");
  const [progress, setProgress] = useState<string | null>(null);
  const check = s.raw.length ? checkNumbers(s.raw) : null;

  async function save(): Promise<FormError> {
    if (!name.trim()) return { error: "Give the group a name.", field: "name" };
    if (source.trim().length < 3) return { error: "Say where these people agreed to get texts, for example “signed up at our shop”.", field: "consentSource" };
    if (!check || !check.valid.length) return { error: "Paste numbers or choose a file with at least one good number." };
    if (check.valid.length > MAX) return { error: `A group can hold up to ${n(MAX)} numbers. Split the file and save it as two groups.` };
    if (!how) return { error: "Say how these people agreed to get texts from you.", field: "consentHow" };
    if (!consent) return { error: "Confirm that everyone on this list agreed to get texts from you.", field: "consent" };
    const sets: [string, string[]][] = split ? [...splitByNetwork(check.valid)].sort((a, b) => NETS.indexOf(a[0]) - NETS.indexOf(b[0])).map(([k, v]) => [`${name.trim().slice(0, 68)} · ${network(k)}`, v]) : [[name.trim(), check.valid]];
    for (const [gname, list] of sets) {
      const made = await createContactGroup({ name: gname, consentSource: source.trim() });
      if (!made.ok) { setProgress(null); return { error: made.error, field: made.field }; }
      const id = (made.data as { id: string }).id;
      const pieces = Math.ceil(list.length / PIECE);
      for (let i = 0; i < pieces; i++) {
        setProgress(`Saving ${gname}${pieces > 1 ? `: part ${i + 1} of ${pieces}` : ""}…`);
        const r = await addGroupNumbers({ groupId: id, numbers: list.slice(i * PIECE, (i + 1) * PIECE), consent: true,
          consentHow: how, ...(words.trim() ? { consentWords: words.trim() } : {}), ...(on ? { consentOn: on } : {}) });
        // Pieces already saved stay saved (each is its own transaction), so say exactly where it stopped.
        if (!r.ok) { setProgress(null); return { error: `${r.error}${i ? ` The first ${n(i * PIECE)} numbers of ${gname} were saved; add the rest to it again.` : ""}` }; }
      }
    }
    setProgress(null); onClose(); router.refresh();
  }

  return (
    <FormDialog eyebrow="Address book" title="New group" verb={split ? "Save one group per network" : "Save group"} wide onClose={onClose} onSubmit={save}>
      <div className="field"><label htmlFor="ng-n">Group name</label><input id="ng-n" name="name" className="input" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} /></div>
      <div className="field"><label htmlFor="ng-c">Where they agreed to get texts</label><input id="ng-c" name="consentSource" className="input" maxLength={200} value={source} onChange={(e) => setSource(e.target.value)} placeholder="Signed up at our shop" />
        <small className="muted">Kept with the group, so you can show where your list came from.</small></div>
      <div className="field"><label htmlFor="ng-h">How they agreed</label>
        <select id="ng-h" name="consentHow" className="select" value={how} onChange={(e) => setHow(e.target.value)}>
          <option value="">Choose one</option>
          {CONSENT_WAYS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select></div>
      <div className="field"><label htmlFor="ng-w">What they agreed to (optional)</label>
        <textarea id="ng-w" name="consentWords" className="input" rows={2} maxLength={500} value={words} onChange={(e) => setWords(e.target.value)} placeholder="Yes, send me offers by text. Reply STOP to end." />
        <small className="muted">The words on the form or sign. Kept with every number as proof, with the date.</small></div>
      <div className="field"><label htmlFor="ng-d">When they agreed (optional)</label>
        <input id="ng-d" name="consentOn" type="date" className="input" value={on} onChange={(e) => setOn(e.target.value)} />
        <small className="muted">Leave empty for today.</small></div>
      <Source id="ng" s={s} disabled={!!progress} />
      {check && <CheckSummary c={check} />}
      <label className="check small"><input type="checkbox" checked={split} onChange={(e) => setSplit(e.target.checked)} /> Save one group per network (free)</label>
      <label className="check small"><input type="checkbox" name="consent" checked={consent} onChange={(e) => setConsent(e.target.checked)} /> Everyone on this list agreed to get texts from us.</label>
      {progress && <p className="small muted" aria-live="polite">{progress}</p>}
    </FormDialog>
  );
}

/**
 * "Why did you text me?" (IND-024 G12): looks one number up across the caller's groups and shows when, how and to what
 * wording the person agreed. Numbers saved before per-number records show the group's note only.
 */
function ConsentLookup() {
  const [num, setNum] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [found, setFound] = useState<ConsentProof[] | null>(null);
  const how = Object.fromEntries(CONSENT_WAYS);
  async function look(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setErr(null); setFound(null);
    const r = await contactConsent({ number: num });
    setBusy(false);
    if (!r.ok) { setErr(r.error); return; }
    setFound(r.data as ConsentProof[]);
  }
  return (
    <section className="panel" aria-labelledby="ab-c">
      <div className="panel-h"><h2 className="h2" id="ab-c">Proof of consent</h2><span className="small muted">When someone asks why you texted them</span></div>
      <form className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "flex-end" }} onSubmit={look}>
        <div className="field grow"><label htmlFor="cl-n">Phone number</label><input id="cl-n" name="number" className="input" inputMode="tel" maxLength={40} value={num}
          onChange={(e) => setNum(e.target.value)} aria-invalid={!!err} aria-describedby={err ? "cl-e" : undefined} /></div>
        <button type="submit" className="btn ghost" disabled={busy || !num.trim()}>{busy ? "Looking…" : "Show consent"}</button>
      </form>
      {err && <p className="notice alert small" id="cl-e" role="alert">{err}</p>}
      {found && (found.length ? <div className="list" aria-live="polite">{found.map((f, i) => <div className="li" key={i}><span className="grow">
        <b className="small">{f.groupName}</b>
        <small>{f.at ? `Agreed ${new Date(f.at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })} · ${f.how ? how[f.how] ?? f.how : "how not recorded"}` : `Recorded for the group: ${f.groupSource}`}</small>
        {f.words && <small>They agreed to: “{f.words}”</small>}
        {f.deletedAt && <small>Number deleted {new Date(f.deletedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })} · proof kept for 4 years</small>}</span></div>)}</div>
        : <p className="small muted" aria-live="polite">That number isn’t in any of your groups, and no proof is kept for it.</p>)}
    </section>
  );
}

/** Renames a group. */
function Rename({ g, onClose }: { g: ContactGroup; onClose: () => void }) {
  const { run } = useRun();
  const [name, setName] = useState(g.name);
  return (
    <FormDialog eyebrow="Address book" title="Rename group" verb="Save name" onClose={onClose}
      onSubmit={async () => { let field: string | undefined; const err = await run(renameContactGroup({ groupId: g.id, name }), { onFail: (r) => { field = r.field; } }); if (err) return { error: err, field }; onClose(); }}>
      <div className="field"><label htmlFor="rg-n">Group name</label><input id="rg-n" name="name" className="input" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} /></div>
    </FormDialog>
  );
}

/** Downloads lines as a .txt file from the browser (nothing is sent anywhere). */
function download(name: string, lines: string[]) {
  const url = URL.createObjectURL(new Blob([lines.join("\n") + "\n"], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * The free number tools (spec: duplicate remover, test valid number, network separator): check a list without saving
 * it, then download the clean list or one list per network. Runs entirely in the browser; nothing is stored.
 */
function NumberTools() {
  const s = useNumbers();
  const check = s.raw.length ? checkNumbers(s.raw) : null;
  const split = check ? [...splitByNetwork(check.valid)].sort((a, b) => NETS.indexOf(a[0]) - NETS.indexOf(b[0])) : [];
  return (
    <section className="panel" aria-labelledby="nt-h">
      <div className="panel-h"><h2 className="h2" id="nt-h">Check a list</h2><span className="tag">Free</span></div>
      <div className="stack s16 pad">
        <p className="small muted">Remove repeats, find numbers that aren’t valid, and split a list by network. Nothing is saved or sent.</p>
        <Source id="nt" s={s} />
        {check ? <>
          <CheckSummary c={check} />
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="btn ghost sm" onClick={() => download("clean-numbers.txt", check.valid.map((x) => "+" + x))} disabled={!check.valid.length}>Download clean list</button>
            {split.length > 1 && split.map(([k, v]) => <button key={k} type="button" className="btn ghost sm" onClick={() => download(`numbers-${k}.txt`, v.map((x) => "+" + x))}>Download {network(k)} ({n(v.length)})</button>)}
            <button type="button" className="btn ghost sm" onClick={s.clear}>Clear</button>
          </div>
        </> : <p className="small muted">Paste numbers or choose a file to check them.</p>}
      </div>
    </section>
  );
}
