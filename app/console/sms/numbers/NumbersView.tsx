/**
 * Console unreachable numbers (client): the number book's size, the businesses checked against it and what that saved
 * them, a search for one number (with unblock and forget), the book itself (every number a partner was given,
 * delivered or not, masked), and the rules. Every change asks for a
 * reason and is checked and audited on the server (products/messaging/messaging/reach.ts); hiding a button here is never the
 * control. Uses the console's existing panels, tables, tabs and dialogs, so nothing is restyled.
 */
"use client";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FIELDS_GRID, FormDialog, runForm } from "@/components/console/FormDialog";
import type { ReachBusiness, ReachEntry, ReachMode, ReachOverview, ReachSavings } from "@/products/messaging/messaging";
import { blockNumbers, forgetNumber, setBusinessReach, setReachRules, unblockNumber } from "../actions";
import { ago, credits, n, network } from "../format";

type Kind = "all" | "delivering" | "unreachable" | "watching" | "blocked";
const KINDS: [Kind, string][] = [["all", "All numbers"], ["delivering", "Delivering"], ["unreachable", "Unreachable"], ["watching", "Being watched"], ["blocked", "Blocked"]];
const MODE_WORDS: Record<ReachMode, string> = { off: "Not checked", charged: "Checked · skipped texts charged", free: "Checked · skipped texts free" };
const STATE: Record<ReachEntry["state"], [string, string]> = { unreachable: ["Not sent", "alert"], blocked: ["Blocked", "alert"], watching: ["Still sent", "warn"],
  delivering: ["Delivering", "ok"], seen: ["No answer yet", ""] };
const EMPTY: Record<Kind, [string, string]> = {
  all: ["No numbers yet", "The book fills from real delivery results as texts go out, every few minutes."],
  delivering: ["No delivering numbers yet", "Numbers appear here once a text to them is delivered."],
  unreachable: ["No unreachable numbers yet", "A number lands here once it fails as many times as your rule says."],
  watching: ["No numbers being watched", "Numbers that failed, but not yet enough times to stop, show here."],
  blocked: ["No blocked numbers", "Block numbers a network or a business tells you are dead."],
};
const day = (d: Date | null) => (d ? new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "—");
const int = (s: string) => (/^\d+$/.test(s.trim()) ? Number(s.trim()) : NaN);

/** Renders the page. */
export function NumbersView({ overview, list, kind, country, checked, savings, savingsDays, businesses, search, found, tabs }: {
  overview: ReachOverview; list: { rows: ReachEntry[]; more: boolean; page: number }; kind: Kind; country: string;
  checked: ReachBusiness[]; savings: ReachSavings[]; savingsDays: number; businesses: { id: string; name: string }[];
  search: string; found: { number: string; entry: ReachEntry | null } | null | undefined; tabs: ReactNode;
}) {
  const { run } = useRun();
  const name = new Map(businesses.map((b) => [b.id, b.name]));
  const biz = (id: string) => name.get(id) ?? "A business without SMS";
  const saved = new Map(savings.map((s) => [s.tenantId, s]));
  const total = savings.reduce((a, s) => ({ skipped: a.skipped + s.skipped, waived: a.waived + s.waivedUcr, charged: a.charged + s.chargedUcr }), { skipped: 0, waived: 0, charged: 0 });
  const [block, setBlock] = useState(false);
  const [mode, setMode] = useState<{ tenantId: string; mode: ReachMode; note: string } | null>(null);
  const [one, setOne] = useState<{ number: string; action: "unblock" | "forget" } | null>(null);
  const [rules, setRules] = useState(false);
  const href = (extra: Record<string, string | number | undefined>) => {
    const u = new URLSearchParams();
    const all = { kind, country: country || undefined, ...extra };
    for (const [k, v] of Object.entries(all)) if (v !== undefined && v !== "" && !(k === "page" && String(v) === "1")) u.set(k, String(v));
    return `/console/sms/numbers${u.size ? `?${u}` : ""}`;
  };
  const r = overview.rules;
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">Unreachable numbers</h1>
        <p className="lede">Every number we have sent to, delivered or not. Businesses you check don’t send to numbers that keep failing, so nobody pays a partner for a text that can’t arrive.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={() => setBlock(true)}>Block numbers</button></div></div>
      {tabs}
      <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">Numbers in the book</span><b>{n(overview.total)}</b><span className="delta">{n(overview.delivering)} delivering</span></div>
        <div className="kpi"><span className="eyebrow">Unreachable</span><b>{n(overview.unreachable)}</b><span className="delta">not sent for checked businesses</span></div>
        <div className="kpi"><span className="eyebrow">Being watched</span><b>{n(overview.watching)}</b><span className="delta">failed, not enough to stop yet · {n(overview.blocked)} blocked by hand</span></div>
        <div className="kpi"><span className="eyebrow">Skipped ({savingsDays} days)</span><b>{n(total.skipped)}</b>
          <span className="delta">{credits(total.waived)} credits saved for businesses · {credits(total.charged)} charged</span></div>
      </div>

      <section className="panel" aria-labelledby="nr-b"><div className="panel-h"><h2 className="h2" id="nr-b">Businesses checked</h2>
        <button type="button" className="btn ghost sm" onClick={() => setMode({ tenantId: "", mode: "free", note: "" })}>Check a business</button></div>
        {checked.length ? <>
          <div className="tbl-wrap wide-only" role="region" aria-labelledby="nr-b" tabIndex={0}><table className="tbl"><thead><tr><th>Business</th><th>Skipped texts</th>
            <th className="r">Skipped ({savingsDays} days)</th><th className="r">Saved for them</th><th className="r">Charged</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
            {checked.map((b) => { const s = saved.get(b.tenantId); return <tr key={b.tenantId}><td className="nm">{biz(b.tenantId)}{b.note && <small className="muted">{b.note}</small>}</td>
              <td><span className={"st " + (b.mode === "free" ? "ok" : "")}>{b.mode === "free" ? "Free" : "Charged"}</span></td>
              <td className="r num">{n(s?.skipped ?? 0)}</td><td className="r num">{credits(s?.waivedUcr ?? 0)}</td><td className="r num">{credits(s?.chargedUcr ?? 0)}</td>
              <td className="acts"><button type="button" className="btn ghost sm" onClick={() => setMode({ tenantId: b.tenantId, mode: b.mode, note: b.note ?? "" })} aria-label={`Change the check for ${biz(b.tenantId)}`}>Change</button></td></tr>; })}
          </tbody></table></div>
          <div className="narrow-only list">{checked.map((b) => { const s = saved.get(b.tenantId); return <div className="li" key={b.tenantId}><span className="grow"><b className="small">{biz(b.tenantId)}</b>
            <small>{b.mode === "free" ? "Skipped texts free" : "Skipped texts charged"} · {n(s?.skipped ?? 0)} skipped · {credits(s?.waivedUcr ?? 0)} credits saved</small></span>
            <button type="button" className="btn ghost sm" onClick={() => setMode({ tenantId: b.tenantId, mode: b.mode, note: b.note ?? "" })} aria-label={`Change the check for ${biz(b.tenantId)}`}>Change</button></div>; })}</div>
        </> : <div className="empty"><b className="h2">No business is checked yet</b><span className="small">Every business sends to every number until you check it here. Choose whether its skipped texts are charged or free.</span>
          <button type="button" className="btn ghost" onClick={() => setMode({ tenantId: "", mode: "free", note: "" })}>Check a business</button></div>}
      </section>

      <form className="panel" method="get" action="/console/sms/numbers" aria-label="Find a number" style={{ padding: 16 }}>
        <div className="row" style={{ gap: 12, alignItems: "flex-end", flexWrap: "wrap" }}>
          <div className="field grow"><label htmlFor="nr-q">Find a number</label><input id="nr-q" name="q" className="input num" maxLength={40} defaultValue={search} inputMode="tel" placeholder="+2348031234567" /></div>
          <input type="hidden" name="kind" value={kind} />
          <button type="submit" className="btn ghost">Find number</button>
        </div>
        {found === null && <p className="small" role="status">That isn’t a phone number. Type it with its country code.</p>}
        {found && !found.entry && <p className="small" role="status"><span className="num">+{found.number}</span> hasn’t been sent to yet and isn’t blocked. Texts to it go out as usual.</p>}
        {found?.entry && <div className="li" role="status" style={{ marginTop: 12 }}><span className="grow"><b className="small"><span className="num">+{found.number}</span> · {STATE[found.entry.state][0]}</b>
          <small>{n(found.entry.deliveredCount)} delivered · {n(found.entry.failedCount)} failed in all · {found.entry.failures} failed since its last delivery, on {found.entry.failureDays} day{found.entry.failureDays === 1 ? "" : "s"}{found.entry.lastFailedAt ? ` · last failed ${day(found.entry.lastFailedAt)}` : ""} · last delivered {day(found.entry.lastDeliveredAt)}{found.entry.blockNote ? ` · blocked: ${found.entry.blockNote}` : ""}</small></span>
          <span className="row" style={{ gap: 8 }}>
            {found.entry.blocked && <button type="button" className="btn ghost sm" onClick={() => setOne({ number: found.number, action: "unblock" })}>Unblock</button>}
            {found.entry.failureDays > 0 && <button type="button" className="btn ghost sm" onClick={() => setOne({ number: found.number, action: "forget" })}>Forget failures</button>}
          </span></div>}
      </form>

      <section className="panel" aria-labelledby="nr-l"><div className="panel-h"><h2 className="h2" id="nr-l">The number book</h2><span className="small muted">last four digits hidden</span></div>
        <nav className="tabs" aria-label="Which numbers">{KINDS.map(([k, label]) => <Link key={k} href={href({ kind: k, page: undefined })} className={"tab" + (k === kind ? " on" : "")} aria-current={k === kind ? "page" : undefined}>{label}</Link>)}</nav>
        {list.rows.length ? <>
          <div className="tbl-wrap wide-only" role="region" aria-labelledby="nr-l" tabIndex={0}><table className="tbl"><thead><tr><th>Number</th><th>Network</th><th className="r">Delivered</th><th className="r">Failed</th><th className="r">Failed since delivery</th><th>Last failed</th><th>Last delivered</th><th>{kind === "blocked" ? "Why" : "Texts"}</th></tr></thead><tbody>
            {list.rows.map((e, i) => <tr key={`${e.number}-${i}`}><td className="num">+{e.number}</td><td>{e.network ? network(e.network) : "—"}{e.country && e.country !== "NG" ? ` (${e.country})` : ""}</td>
              <td className="r num">{n(e.deliveredCount)}</td><td className="r num">{n(e.failedCount)}</td><td className="r num">{e.failures}</td><td className="small">{day(e.lastFailedAt)}</td><td className="small">{day(e.lastDeliveredAt)}</td>
              <td className="small">{kind === "blocked" ? `${e.blockNote ?? ""} · ${ago(e.blockedAt)}` : <span className={"st " + STATE[e.state][1]}>{STATE[e.state][0]}</span>}</td></tr>)}
          </tbody></table></div>
          <div className="narrow-only list">{list.rows.map((e, i) => <div className="li" key={`${e.number}-${i}`}><span className="grow"><b className="small"><span className="num">+{e.number}</span> · {e.network ? network(e.network) : "—"}</b>
            <small>{kind === "blocked" ? `Blocked ${ago(e.blockedAt)}${e.blockNote ? ` · ${e.blockNote}` : ""}` : `${STATE[e.state][0]} · ${n(e.deliveredCount)} delivered · ${n(e.failedCount)} failed · ${e.failures} since delivery`}</small></span></div>)}</div>
          <div className="row" style={{ gap: 8, justifyContent: "flex-end", marginTop: 12 }}>
            {list.page > 1 && <Link className="btn ghost sm" href={href({ page: list.page - 1 })}>Show newer</Link>}
            {list.more && <Link className="btn ghost sm" href={href({ page: list.page + 1 })}>Show older</Link>}</div>
        </> : <div className="empty"><b className="h2">{EMPTY[kind][0]}</b>
          <span className="small">{EMPTY[kind][1]}</span>
          {kind === "blocked" && <button type="button" className="btn ghost" onClick={() => setBlock(true)}>Block numbers</button>}</div>}
      </section>

      <section className="panel" aria-labelledby="nr-r"><div className="panel-h"><h2 className="h2" id="nr-r">When a number counts</h2>
        <button type="button" className="btn ghost sm" onClick={() => setRules(true)}>Change rules</button></div>
        <div className="list"><div className="li"><span className="grow"><b className="small">Stop after {r.minFailures} failed text{r.minFailures === 1 ? "" : "s"} with no delivery between, on at least {r.minFailureDays} different day{r.minFailureDays === 1 ? "" : "s"}{r.minSpanDays ? `, ${r.minSpanDays} days apart from first to last` : ""}</b>
          <small>A phone that is only switched off isn’t counted: its texts expire, and {r.countExpired ? "you have chosen to count expired texts, so it can be listed" : "expired texts don’t count"} · undelivered codes that count: <span className="mono">{r.countedCodes.join(", ")}</span> · one-time codes skipped only when blocked by hand ·{r.rebuilt ? "" : " still reading past texts, so only blocked numbers are skipped for now ·"} let through again {r.recheckDays} days after its last failure · any delivery takes it off at once · updated {ago(r.rolledAt)}</small></span></div></div>
      </section>

      {block && <BlockDialog onClose={() => setBlock(false)} submit={(v) => runForm(run, blockNumbers(v), () => setBlock(false))} />}
      {mode && <ModeDialog start={mode} businesses={businesses} checked={new Set(checked.map((c) => c.tenantId))} onClose={() => setMode(null)}
        submit={(v) => runForm(run, setBusinessReach(v), () => setMode(null))} />}
      {one && <OneDialog start={one} onClose={() => setOne(null)}
        submit={(v) => runForm(run, one.action === "unblock" ? unblockNumber(v) : forgetNumber(v), () => setOne(null))} />}
      {rules && <RulesDialog start={r} onClose={() => setRules(false)} submit={(v) => runForm(run, setReachRules(v), () => setRules(false))} />}
    </>
  );
}

type Submit<T> = (v: T) => Promise<import("@/components/console/FormDialog").FormError>;

function BlockDialog({ onClose, submit }: { onClose: () => void; submit: Submit<{ numbers: string; note: string }> }) {
  const [numbers, setNumbers] = useState("");
  const [note, setNote] = useState("");
  const count = numbers.split(/[\n,;]+/).filter((x) => x.trim()).length;
  return (
    <FormDialog eyebrow="Unreachable numbers" title="Block numbers" verb="Block numbers" onClose={onClose}
      onSubmit={async () => (!count ? { error: "Put at least one number in, one on each line.", field: "numbers" } : !note.trim() ? { error: "Say why these numbers are blocked.", field: "note" } : submit({ numbers, note: note.trim() }))}>
      <div className="field"><label htmlFor="nb-n">Numbers</label><textarea id="nb-n" name="numbers" className="input num" rows={8} value={numbers} onChange={(e) => setNumbers(e.target.value)} />
        <small className="muted">One on each line, with or without +234. Up to 50,000 at once.{count ? ` ${count.toLocaleString("en-GB")} lines.` : ""}</small></div>
      <div className="field"><label htmlFor="nb-r">Why</label><input id="nb-r" name="note" className="input" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} /></div>
      <p className="small muted">Businesses checked against the list won’t send to these. Others still can.</p>
    </FormDialog>
  );
}

function ModeDialog({ start, businesses, checked, onClose, submit }: { start: { tenantId: string; mode: ReachMode; note: string };
  businesses: { id: string; name: string }[]; checked: Set<string>; onClose: () => void;
  submit: Submit<{ tenantId: string; mode: ReachMode; note?: string; reason: string }> }) {
  const [v, setV] = useState({ ...start, reason: "" });
  const isNew = !start.tenantId;
  const options = isNew ? businesses.filter((b) => !checked.has(b.id)) : businesses.filter((b) => b.id === start.tenantId);
  return (
    <FormDialog eyebrow="Unreachable numbers" title={isNew ? "Check a business" : `Check for ${options[0]?.name ?? "this business"}`} verb="Save setting" onClose={onClose}
      onSubmit={async () => (!v.tenantId ? { error: "Choose a business.", field: "tenantId" } : !v.reason.trim() ? { error: "Say why, so the change can be traced.", field: "reason" }
        : submit({ tenantId: v.tenantId, mode: v.mode, ...(v.note.trim() ? { note: v.note.trim() } : {}), reason: v.reason.trim() }))}>
      {isNew && <div className="field"><label htmlFor="nm-b">Business</label><select id="nm-b" name="tenantId" className="select" value={v.tenantId} onChange={(e) => setV({ ...v, tenantId: e.target.value })}>
        <option value="">Choose a business</option>{options.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></div>}
      <fieldset className="field"><legend>Texts to listed numbers</legend>
        {(["free", "charged", ...(isNew ? [] : ["off"])] as ReachMode[]).map((m) => <label key={m} className="check small"><input type="radio" name="mode" value={m} checked={v.mode === m} onChange={() => setV({ ...v, mode: m })} /> {
          m === "free" ? "Not sent, and not charged: the business keeps the saving" : m === "charged" ? "Not sent, and charged as usual: the saving is ours" : "Sent as usual (turn the check off)"}</label>)}
      </fieldset>
      <div style={FIELDS_GRID}>
        <div className="field"><label htmlFor="nm-n">Note (optional)</label><input id="nm-n" className="input" maxLength={300} value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} /></div>
        <div className="field"><label htmlFor="nm-r">Why</label><input id="nm-r" name="reason" className="input" maxLength={300} value={v.reason} onChange={(e) => setV({ ...v, reason: e.target.value })} /></div>
      </div>
      <p className="small muted">{MODE_WORDS[v.mode]}. Applies to the next text the business sends. The business gets a “not sent” report for each skipped text.</p>
    </FormDialog>
  );
}

function OneDialog({ start, onClose, submit }: { start: { number: string; action: "unblock" | "forget" }; onClose: () => void; submit: Submit<{ number: string; reason: string }> }) {
  const [reason, setReason] = useState("");
  const unblock = start.action === "unblock";
  return (
    <FormDialog eyebrow="Unreachable numbers" title={unblock ? `Unblock +${start.number}` : `Forget failures of +${start.number}`} verb={unblock ? "Unblock number" : "Forget failures"} onClose={onClose}
      onSubmit={async () => (!reason.trim() ? { error: "Say why, so the next person knows.", field: "reason" } : submit({ number: start.number, reason: reason.trim() }))}>
      <p className="small">{unblock ? "Texts to it go out again unless its own failures still count it as unreachable." : "Texts to it go out again. If they keep failing it comes back on the list."}</p>
      <div className="field"><label htmlFor="no-r">Why</label><input id="no-r" name="reason" className="input" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} /></div>
    </FormDialog>
  );
}

function RulesDialog({ start, onClose, submit }: { start: ReachOverview["rules"]; onClose: () => void;
  submit: Submit<{ minFailures: number; minFailureDays: number; minSpanDays: number; recheckDays: number; countExpired: boolean; countedCodes: string[]; reason: string }> }) {
  const [v, setV] = useState({ minFailures: String(start.minFailures), minFailureDays: String(start.minFailureDays), minSpanDays: String(start.minSpanDays), recheckDays: String(start.recheckDays), countExpired: start.countExpired, codes: start.countedCodes.join(", "), reason: "" });
  const field = (k: "minFailures" | "minFailureDays" | "minSpanDays" | "recheckDays", label: string, hint: string) => (
    <div className="field"><label htmlFor={`rr-${k}`}>{label}</label><input id={`rr-${k}`} name={k} className="input num" inputMode="numeric" value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value })} /><small className="muted">{hint}</small></div>);
  return (
    <FormDialog eyebrow="Unreachable numbers" title="When a number counts" verb="Save rules" onClose={onClose} wide
      onSubmit={async () => {
        const nums = { minFailures: int(v.minFailures), minFailureDays: int(v.minFailureDays), minSpanDays: int(v.minSpanDays), recheckDays: int(v.recheckDays) };
        const bad = (Object.keys(nums) as (keyof typeof nums)[]).find((k) => Number.isNaN(nums[k]));
        if (bad) return { error: "Use whole numbers.", field: bad };
        const countedCodes = v.codes.split(/[\s,]+/).map((c) => c.trim()).filter(Boolean);
        if (!countedCodes.length) return { error: "Keep at least one code.", field: "countedCodes" };
        if (!v.reason.trim()) return { error: "Say why the rules change.", field: "reason" };
        return submit({ ...nums, countExpired: v.countExpired, countedCodes, reason: v.reason.trim() });
      }}>
      <div style={FIELDS_GRID}>
        {field("minFailures", "Stop after (failed texts)", "Since the number’s last delivery, 1 to 100.")}
        {field("minFailureDays", "On at least (different days)", "1 to 30. 2 or more stops one bad hour on a partner from listing good numbers.")}
        {field("minSpanDays", "Spread over at least (days)", "From first to last failure, 0 to 180.")}
        {field("recheckDays", "Let through again after (days)", "Since its last failure, 7 to 365. Numbers get new owners.")}
      </div>
      <div className="field"><label htmlFor="rr-codes">Undelivered codes that count</label><input id="rr-codes" name="countedCodes" className="input mono" maxLength={600} value={v.codes} onChange={(e) => setV({ ...v, codes: e.target.value })} />
        <small className="muted">Only codes that mean the number itself is dead or barred, like dlr:1. A network fault or a refused sender says nothing about the number.</small></div>
      <label className="check small"><input type="checkbox" name="countExpired" checked={v.countExpired} onChange={(e) => setV({ ...v, countExpired: e.target.checked })} /> Count texts that expired unanswered as failures</label>
      <div className="field"><label htmlFor="rr-why">Why</label><input id="rr-why" name="reason" className="input" maxLength={300} value={v.reason} onChange={(e) => setV({ ...v, reason: e.target.value })} /></div>
    </FormDialog>
  );
}
