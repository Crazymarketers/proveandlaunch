"use client";
/**
 * Design: Follow-up sequences (3.14), header actions. "AI auto follow-up presets" opens the shared presets dialog;
 * "New sequence" (owner only, shown only when sequences can be made here) names a new paused sequence and opens it in
 * the editor.
 */

import { useRouter } from "next/navigation";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { Modal } from "@/components/sales/Modal";
import { AutoFollowUpDialog, type AfuPreset } from "@/components/sales/AutoFollowUpDialog";
import { newSequence } from "../workspace-actions";

type Props = { canCreate: boolean; readOnly: boolean; me: string; afu: { presets: AfuPreset[]; maxTouches: number; canManage: boolean; running: number } };

/** Actions on the sequences list: create, duplicate, pause. */
export function SequenceActions(p: Props) {
  const router = useRouter();
  const { run, pending } = useRun();
  const [dlg, setDlg] = useState<"" | "afu" | "new">("");
  const [name, setName] = useState("");
  const [err, setErr] = useState("");

  async function create() {
    setErr("");
    const e = await run(newSequence({ name }), { onOk: (r) => { setDlg(""); setName(""); router.push(`/sales/sequences/${encodeURIComponent(String(r.data?.id ?? ""))}`); } });
    if (e) setErr(e);
  }

  return (
    <>
      <button type="button" className="btn lime" onClick={() => setDlg("afu")}>✦ AI auto follow-up presets</button>
      {p.canCreate && <button type="button" className="btn" disabled={p.readOnly} onClick={() => setDlg("new")}>New sequence</button>}
      <AutoFollowUpDialog open={dlg === "afu"} onClose={() => setDlg("")} lead={null} presets={p.afu.presets} maxTouches={p.afu.maxTouches} canManage={p.afu.canManage} running={p.afu.running} me={p.me} />
      <Modal open={dlg === "new"} onClose={() => setDlg("")} eyebrow="Sequences" title="New sequence" width={520}
        foot={<span className="tiny muted">It starts paused with one email step.</span>}
        actions={<><button type="button" className="btn ghost" onClick={() => setDlg("")}>Cancel</button><button type="button" className="btn" disabled={pending || !name.trim()} onClick={create}>Create and edit</button></>}>
        <form className="stack s8" onSubmit={(e) => { e.preventDefault(); if (name.trim()) void create(); }}>
          <div className="field"><label htmlFor="seq-new-name">Name</label>
            <input id="seq-new-name" className="input" value={name} maxLength={120} autoFocus onChange={(e) => setName(e.target.value)} aria-invalid={!!err} aria-describedby={err ? "seq-new-err" : undefined} placeholder="e.g. Webinar follow-up" /></div>
          {err && <span id="seq-new-err" className="small" role="alert" style={{ color: "var(--alert)" }}>{err}</span>}
        </form>
      </Modal>
    </>
  );
}
