/** Design: Sales overview (3.2), hero actions: Open Sales Floor, the AI auto follow-up presets dialog, and Team reports for the owner. */
"use client";
import { PartLink as Link } from "@/components/parts/PartLink";
import { useState } from "react";
import { AutoFollowUpDialog, type AfuPreset } from "@/components/sales/AutoFollowUpDialog";

type Props = { owner: boolean; me: string; afu: { presets: AfuPreset[]; maxTouches: number; canManage: boolean; running: number } };

/** The sales overview's main actions: open the Sales Floor, AI follow-up presets, and team reports for the owner. */
export function OverviewActions({ owner, me, afu }: Props) {
  const [open, setOpen] = useState(false);
  return (
    <div className="row" style={{ flexWrap: "wrap" }}>
      <Link className="btn lime" href="/sales/floor">Open Sales Floor</Link>
      <button type="button" className="btn ghost" onClick={() => setOpen(true)}>✦ AI auto follow-up presets</button>
      {owner && <Link className="btn ghost" href="/app/sales/setup/reports">Team reports</Link>}
      <AutoFollowUpDialog open={open} onClose={() => setOpen(false)} lead={null} presets={afu.presets} maxTouches={afu.maxTouches} canManage={afu.canManage} running={afu.running} me={me} />
    </div>
  );
}
