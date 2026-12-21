/**
 * "Open a conversation" button and dialog on `/sms/support` (client; BetaSMS spec phase 4b). The server checks sms.send,
 * the limits (10 open per business, 30 messages an hour per person) and that a named campaign is one the person can
 * see; this only collects the words.
 */
"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { useRun } from "@/components/console/useRun";
import { FormDialog } from "@/components/console/FormDialog";
import { SUPPORT_TOPIC_WORDS } from "./topics";
import { openSupport } from "../actions";

/** The primary action and its dialog. `ghost` for the empty state's second copy. */
export function NewTicket({ campaigns, ghost }: { campaigns: { id: string; name: string }[]; ghost?: boolean }) {
  const { run } = useRun();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [topic, setTopic] = useState("");
  const [subject, setSubject] = useState("");
  const [campaignId, setCampaignId] = useState("");
  const [body, setBody] = useState("");
  return (
    <>
      <button type="button" className={"btn " + (ghost ? "ghost" : "lime")} onClick={() => setOpen(true)}>Open a conversation</button>
      {open && <FormDialog eyebrow="Support" title="Open a conversation" verb="Send to support" onClose={() => setOpen(false)}
        onSubmit={async () => {
          let field: string | undefined;
          const error = await run(openSupport({ topic, subject, campaignId, body }), {
            // Straight into the new conversation, so the person sees their message and where our answer will appear.
            onOk: (r) => { setOpen(false); const id = (r.data as { id?: string } | undefined)?.id; if (id) router.push(`/sms/support/${id}`); },
            onFail: (r) => { field = r.field; },
          });
          return error ? { error, field } : undefined;
        }}>
        <div className="field"><label htmlFor="st-t">What it’s about</label>
          <select id="st-t" name="topic" className="input" value={topic} onChange={(e) => setTopic(e.target.value)} required>
            <option value="">Choose…</option>
            {Object.entries(SUPPORT_TOPIC_WORDS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select></div>
        <div className="field"><label htmlFor="st-s">Title</label>
          <input id="st-s" name="subject" className="input" maxLength={120} value={subject} onChange={(e) => setSubject(e.target.value)} required />
          <small className="muted">For example: Texts to one network not delivering since 9am.</small></div>
        {campaigns.length > 0 && <div className="field"><label htmlFor="st-c">Campaign (optional)</label>
          <select id="st-c" name="campaignId" className="input" value={campaignId} onChange={(e) => setCampaignId(e.target.value)}>
            <option value="">None</option>
            {campaigns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select></div>}
        <div className="field"><label htmlFor="st-b">Your message</label>
          <textarea id="st-b" name="body" className="input" rows={6} maxLength={4000} value={body} onChange={(e) => setBody(e.target.value)} required />
          <small className="muted">Say what happened and when. Give a message id from Reports rather than pasting your customers’ numbers or texts. Never send passwords or card details: we never ask for them.</small></div>
      </FormDialog>}
    </>
  );
}
