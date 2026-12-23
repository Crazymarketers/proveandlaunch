/**
 * Design: Inbox (3.7), client part. Replies by tab on the left, the conversation and reply box in the middle, and what
 * the sorting rules understood with suggested next steps on the right. Every send needs a person's click.
 */
"use client";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { AutoFollowUpDialog, type AfuPreset } from "@/components/sales/AutoFollowUpDialog";
import { TextDialog } from "@/components/sales/TextDialog";
import { RemindDialog } from "@/components/sales/RemindDialog";
import { markOptedOut } from "../actions";
import { markReplyDone, setReminder, tagOutcome } from "../workspace-actions";
import type { ReplyAction, ReplySel } from "./detail";
import { ReplyBox } from "./ReplyBox";

type T = { id: number; name: string; company: string; when: string; snip: string; kind: string; kindTag: string; done: boolean; owner: string; on: boolean };
type Props = {
  tab: string; box: string; boxes: { k: string; l: string }[]; isOwner: boolean; me: string; business: string; readOnly: boolean;
  mailbox: { label: string; readsReplies: boolean; ok: boolean };
  tabs: { k: string; l: string; c: number }[]; need: number; threads: T[]; sel: ReplySel | null;
  afu: { presets: AfuPreset[]; maxTouches: number; canManage: boolean; running: number };
};

const initials = (n: string) => n.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
const inDays = (d: number) => { const x = new Date(Date.now() + (d ? d * 86_400_000 : 3600_000)); if (d) x.setHours(10, 0, 0, 0); return x.toISOString(); };

/** Runs one suggested next step for a reply. */
function ActionRow({ a, leadId, fire, pending }: { a: ReplyAction; leadId: string; fire: ReturnType<typeof useRun>["fire"]; pending: boolean }) {
  return (
    <div className="row between small" style={{ flexWrap: "nowrap", gap: 8 }}>
      <span>{a.label}</span>
      {a.kind === "done" && <span className="tag ok">Done</span>}
      {a.kind === "link" && <Link className="btn sm" href={a.href!}>Open</Link>}
      {a.kind === "tag" && <button type="button" className="btn sm" disabled={pending} onClick={() => fire(tagOutcome({ leadId, outcome: a.outcome!, notes: `Outcome from their reply: ${a.label.replace("Tag outcome: ", "")}` }))}>Apply</button>}
      {a.kind === "optout" && <button type="button" className="btn sm" disabled={pending} onClick={() => fire(markOptedOut({ leadId }))}>Add</button>}
      {a.kind === "task" && <button type="button" className="btn sm" disabled={pending} onClick={() => fire(setReminder({ leadId, what: "Answer their reply", at: inDays(a.inDays ?? 0) }))}>Do it</button>}
    </div>
  );
}

/** The inbox: replies to the rep's emails and texts, with the selected thread and a reply box. */
export function InboxView(p: Props) {
  const router = useRouter();
  const path = usePathname();
  const { run, fire, pending } = useRun();
  const [dlg, setDlg] = useState<"" | "afu" | "text" | "rem">("");
  const s = p.sel;
  const go = (q: Record<string, string>) => router.push(`${path}?${new URLSearchParams({ tab: p.tab, box: p.box, ...q })}`, { scroll: false });

  return (
    <div className="stack bleed">
      <h1 className="sr-only">Inbox</h1>
      <div className="floor-top">
        {p.boxes.length > 1
          ? <select className="sel-camp" aria-label="Mailbox" value={p.box} onChange={(e) => router.push(`${path}?${new URLSearchParams({ tab: p.tab, box: e.target.value })}`)}>{p.boxes.map((b) => <option key={b.k} value={b.k}>{b.l}</option>)}</select>
          : <span className="small"><b>{p.boxes[0]?.l}</b></span>}
        <span className={"pill" + (p.mailbox.ok ? " live" : "")}><span className={"statusdot " + (p.mailbox.ok ? "ok" : "off")} />{p.mailbox.label}</span>
        {p.mailbox.ok && !p.mailbox.readsReplies && <span className="tiny muted">Gmail replies show here once Google’s review allows reading them. Until then this mailbox only sends.</span>}
        {!p.mailbox.ok && <Link className="btn sm" href="/sales/settings">Connect your mailbox</Link>}
      </div>
      <div className="floor" style={{ ["--fl" as string]: "360px", ["--fr" as string]: "360px" }}>
        <section className="fpanel" aria-label="Replies">
          <div className="fpanel-h"><b>Replies</b><span className="tag">{p.need} need a person</span>{s && <Link className="btn sm" href={`/sales/inbox/${s.id}`}>Open thread →</Link>}</div>
          <div className="qtabs" role="tablist">{p.tabs.map((t) => <button key={t.k} type="button" role="tab" aria-selected={p.tab === t.k} className={"qtab" + (p.tab === t.k ? " on" : "")} onClick={() => router.push(`${path}?${new URLSearchParams({ tab: t.k, box: p.box })}`, { scroll: false })}>{t.l}<span className="c">{t.c}</span></button>)}</div>
          <div className="fpanel-b">
            {p.threads.map((t) => (
              <button key={t.id} type="button" className={"qi" + (t.on ? " on" : "")} aria-current={t.on ? "true" : undefined} onClick={() => go({ r: String(t.id) })}>
                <span className="ini" aria-hidden="true">{initials(t.name)}</span>
                <span style={{ minWidth: 0 }}>
                  <span className="nm">{t.name}</span>
                  <span className="sub">{t.company} · {t.when}{t.owner ? ` · ${t.owner}` : ""}</span>
                  <span className="sig">{t.snip.length > 140 ? t.snip.slice(0, 140) + "…" : t.snip}</span>
                  <span className="meta"><span className={t.kindTag}>{t.kind}</span><span className={t.done ? "tag ok" : "tag ghost"}>{t.done ? "Handled" : "Needs a person"}</span></span>
                </span>
              </button>
            ))}
            {!p.threads.length && <div className="empty"><b>Nothing here</b><span className="small">{p.tab === "need" ? "Every reply in this view is handled." : "No replies in this view yet. Replies to your emails show here."}</span></div>}
          </div>
        </section>

        <section className="fpanel mid" aria-label="Conversation">
          <div className="fpanel-b" style={{ padding: 20, display: "flex", flexDirection: "column", gap: 14 }}>
            {!s && <div className="empty" style={{ margin: "auto" }}><span className="display d-s">No reply selected.</span><span className="small">Pick a reply on the left. Replies to your emails and sequences arrive here.</span></div>}
            {s && <>
              <div className="row between"><div className="stack s4"><b className="h2">Reply from {s.name}</b><span className="small muted">{s.name} · {s.title} · {s.company} · lead owner {s.owner}</span></div>
                <span className="row" style={{ gap: 6 }}><Link className="btn ghost sm" href={`/sales/leads/${s.leadId}`}>Open lead</Link>
                  <button type="button" className="btn ghost sm" disabled={pending} onClick={() => fire(markReplyDone({ activityId: s.id, done: !s.done }))}>{s.done ? "Move back" : "Mark as done"}</button></span></div>
              {s.messages.map((m, i) => <div key={i} className={m.out ? "mail out" : "mail"}><div className="row between small"><b>{m.from}</b><span className="muted">{m.when}</span></div><div className="small" style={{ whiteSpace: "pre-line" }}>{m.text}</div></div>)}
              {!s.messages.length && <div className="mail"><div className="row between small"><b>{s.name} · {s.company}</b><span className="muted">{s.when}</span></div><div className="small" style={{ whiteSpace: "pre-line" }}>{s.text ?? s.textNote ?? "Reply received."}</div></div>}
              {s.done ? <div className="notice lime"><span><b>Handled.</b> Marked as done. Move it back if it needs a person again.</span></div>
                : <ReplyBox key={s.id} s={s} readOnly={p.readOnly}>
                    <button type="button" className="btn lime sm" onClick={() => setDlg("afu")}>✦ AI auto follow-up</button>
                    <button type="button" className="btn ghost sm" onClick={() => setDlg("text")}>Text</button>
                    <button type="button" className="btn ghost sm" onClick={() => setDlg("rem")}>Remind me</button>
                    <button type="button" className="btn ghost sm" disabled={pending} onClick={async () => { if (!(await run(setReminder({ leadId: s.leadId, what: "Answer their reply", at: inDays(3) })))) fire(markReplyDone({ activityId: s.id, done: true })); }}>Snooze 3 days</button>
                  </ReplyBox>}
            </>}
          </div>
        </section>

        <section className="fpanel" aria-label="What the rules understood">
          <div className="fpanel-h"><b>What we understood</b><span className="tag syn">Rule-based</span></div>
          {s && (
            <div className="fpanel-b" style={{ padding: 14, display: "flex", flexDirection: "column", gap: 12 }}>
              <div className="panel pad-s stack s4"><span className="eyebrow">Classification</span><span className={s.kindTag} style={{ alignSelf: "flex-start" }}>{s.kind}</span><span className="small muted">{s.why}</span></div>
              <div className="panel pad-s stack s4"><span className="eyebrow">Extracted</span>{s.facts.length ? s.facts.map((f) => <span className="small" key={f}>• {f}</span>) : <span className="small muted">Nothing specific to pull out.</span>}</div>
              <div className="panel pad-s stack s8"><span className="eyebrow">Actions</span>{s.actions.map((a) => <ActionRow key={a.label} a={a} leadId={s.leadId} fire={fire} pending={pending} />)}</div>
              <div className="panel pad-s stack s4"><span className="eyebrow">Sequence</span><span className="small">{s.seq}</span></div>
              <span className="tiny muted">Autonomy for replies is set in <Link href="/sales/autopilot">Autopilot</Link>. A person approves every reply. Opt-outs are always honored automatically.</span>
            </div>
          )}
        </section>
      </div>
      <AutoFollowUpDialog open={dlg === "afu"} onClose={() => setDlg("")} lead={s && { id: s.leadId, name: s.name, company: s.company }} presets={p.afu.presets} maxTouches={p.afu.maxTouches} canManage={p.afu.canManage} running={p.afu.running} me={p.me} />
      <TextDialog open={dlg === "text"} onClose={() => setDlg("")} lead={s && { id: s.leadId, name: s.name, company: s.company }} consent={!!s?.smsConsent} me={p.me} business={p.business} />
      <RemindDialog open={dlg === "rem"} onClose={() => setDlg("")} lead={s && { id: s.leadId, name: s.name }} />
    </div>
  );
}
