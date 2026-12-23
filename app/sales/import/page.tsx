/**
 * Page `/sales/import`. Permission checked on the server: `sales.workspace` (via salesPage; the layout shows others the
 * restricted state). The owner also sees their launched ads (`ads.report`) to tie ad leads to.
 */

import type { Metadata } from "next";
import Link from "next/link";
import * as Ads from "@/products/launch/ads";
import { can } from "@/platform/identity/permissions";
import { salesPage } from "../page-guard";
import { ImportForm } from "./ImportForm";

export const metadata: Metadata = { title: "Import leads" };

/**
 * Import leads: bring the people a business already has (spreadsheets, an old CRM, sign-up forms, an ad platform's lead
 * export) into the pipeline. Not on the design canvas; built from the existing sales pieces (page head, panel, form).
 * One primary action: Import leads.
 */
export default async function ImportLeads() {
  const actor = (await salesPage())!;
  const isOwner = actor.role === "owner" && can(actor, "ads.report", { tenantId: actor.tenantId });
  const ls = isOwner ? await Ads.launches(actor) : null;
  const ads = ls?.ok ? ls.data.map((l) => ({ id: l.id, label: `${l.headline} · ${l.channelLabel}` })) : [];
  return (
    <div className="stack s20">
      <div className="ph"><div className="ph-l"><span className="eyebrow">Pipeline</span><h1 className="display d-m">Import your own leads</h1>
        <p className="lede">Bring in the people you already have. They become your leads, ready to call, email and track.</p></div>
        <div className="ph-r"><Link className="btn ghost" href="/sales/pipeline">Back to pipeline</Link></div></div>
      <div className="split">
        <section className="panel" aria-labelledby="imp-h"><div className="panel-h"><h2 className="h2" id="imp-h">Paste or upload</h2></div>
          <div className="pad"><ImportForm ads={ads} /></div></section>
        <section className="panel" aria-labelledby="imp-rules"><div className="panel-h"><h2 className="h2" id="imp-rules">What happens</h2></div>
          <div className="pad stack s8 small">
            <span>Each person becomes a lead owned by you, at the New stage.</span>
            <span>People who asked not to be contacted, or are on your do-not-contact list, are skipped and not stored.</span>
            <span>People already in your pipeline, or listed twice, are skipped.</span>
            <span>Importing is free: no credits are used for your own data, and it is never sent to a data provider.</span>
            <span>Imported emails count as unverified. If your business holds unverified emails for review, the owner can change that under Sales setup, Email and deliverability.</span>
            <span className="muted">Only import people you have a lawful reason to contact, such as customers and people who asked to hear from you.</span>
          </div></section>
      </div>
    </div>
  );
}
