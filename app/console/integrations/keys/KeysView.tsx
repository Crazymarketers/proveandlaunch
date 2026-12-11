"use client";
/**
 * Page `/console/integrations/keys`, the view part. Permission checked on the server by the page:
 * `integrations.manage`. Keys are only ever shown masked; rotate and revoke run as audited server actions.
 */
import Link from "next/link";
import { useState } from "react";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import { resendDeliveries, rotateKey, setKeyRevoked } from "../../actions";
import { partnerHref } from "../IntegrationsView";

/** Every partner key (masked), webhook and sign-in connection for the Keys page. */
export type KeysProps = {
  keys: { key: string; name: string; mask: string; rotates: string; revoked: boolean; backup: string }[];
  hooks: { id: string; event: string; target: string; problem: string; when: string; delivered: boolean }[];
  signIns: { name: string; count: number; sees: string }[];
};
type Tab = "keys" | "hooks" | "own";

/** Console → Keys and webhooks: rotate or revoke keys and check webhooks, with masked values only. */
export function KeysView({ keys, hooks, signIns }: KeysProps) {
  const { run, fire } = useRun();
  const { ask, dialog } = useConfirm();
  const [tab, setTab] = useState<Tab>("keys");
  const failed = hooks.filter((h) => !h.delivered);

  const rotate = (k: KeysProps["keys"][number]) => ask({ title: `Rotate the ${k.name} key?`, description: "The old key keeps working for 24 hours.", verb: "Rotate key", needReason: true },
    (reason) => run(rotateKey({ key: k.key, reason })));
  const revoke = (k: KeysProps["keys"][number]) => {
    if (k.revoked) return fire(setKeyRevoked({ key: k.key, revoke: false }));
    ask({ title: `Revoke the ${k.name} key?`, description: k.backup === "None" ? "Work that needs it stops." : `Traffic moves to ${k.backup}.`, verb: "Revoke key", danger: true, needReason: true },
      (reason) => run(setKeyRevoked({ key: k.key, revoke: true, reason }), { undo: () => setKeyRevoked({ key: k.key, revoke: false }) }));
  };

  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/console/integrations">Integrations</Link></nav>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Integrations</span><h1 className="display d-m">Keys &amp; webhooks</h1>
        <p className="lede">Keys the platform holds, deliveries it sends, and sign-ins that belong to businesses. Keys are never shown in full.</p></div></div>
      <div className="tabs" role="tablist" aria-label="Keys and webhooks">
        {([["keys", "Platform keys", keys.length], ["hooks", "Deliveries", failed.length], ["own", "Business sign-ins", signIns.length]] as const).map(([k, l, n]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={"tab" + (tab === k ? " on" : "")} onClick={() => setTab(k)}>{l} <span className="num">{n}</span></button>))}
      </div>

      {tab === "keys" && (keys.length ? (
        <div className="tbl-wrap" role="region" aria-label="Platform keys" tabIndex={0}><table className="tbl"><thead><tr><th>Partner</th><th>Key</th><th>Rotates</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
          {keys.map((k) => (
            <tr key={k.key}><td><Link href={partnerHref(k.key)}>{k.name}</Link></td><td className="num small" translate="no">{k.mask}</td><td>{k.rotates}</td>
              <td><span className={"st " + (k.revoked ? "bad" : "ok")}>{k.revoked ? "Revoked" : "Working"}</span></td>
              <td className="acts"><button type="button" className="btn ghost sm" onClick={() => rotate(k)} disabled={k.revoked} aria-label={`Rotate the ${k.name} key`}>Rotate</button>
                <button type="button" className={"btn sm " + (k.revoked ? "lime" : "danger")} onClick={() => revoke(k)} aria-label={`${k.revoked ? "Restore" : "Revoke"} the ${k.name} key`}>{k.revoked ? "Restore" : "Revoke"}</button></td></tr>))}
        </tbody></table></div>
      ) : <section className="panel empty"><h2 className="h2">No platform keys yet</h2><span className="small">Keys appear once a partner is connected.</span></section>)}

      {tab === "hooks" && (<>
        <div className="row between"><span className="small muted">Deliveries are retried three times, then wait here.</span>
          <button type="button" className="btn lime sm" disabled={!failed.length} onClick={() => fire(resendDeliveries({}))}>Send all again</button></div>
        {hooks.length ? (
          <div className="tbl-wrap" role="region" aria-label="Deliveries" tabIndex={0}><table className="tbl"><thead><tr><th>Event</th><th>Sent to</th><th>Problem</th><th>When</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
            {hooks.map((h) => (
              <tr key={h.id}><td className="num small">{h.event}</td><td>{h.target}</td><td>{h.problem}</td><td className="small muted">{h.when}</td>
                <td><span className={"st " + (h.delivered ? "ok" : "bad")}>{h.delivered ? "Delivered" : "Failed"}</span></td>
                <td className="acts"><button type="button" className="btn ghost sm" disabled={h.delivered} onClick={() => fire(resendDeliveries({ id: h.id }))} aria-label={`Send ${h.event} to ${h.target} again`}>Send again</button></td></tr>))}
          </tbody></table></div>
        ) : <section className="panel empty"><h2 className="h2">Nothing waiting</h2><span className="small">Deliveries that fail three times show here.</span></section>}
      </>)}

      {tab === "own" && (<>
        <div className="tbl-wrap" role="region" aria-label="Business sign-ins" tabIndex={0}><table className="tbl"><thead><tr><th>Service</th><th>Businesses signed in</th><th>What we can see</th></tr></thead><tbody>
          {signIns.map((s) => <tr key={s.name}><td><b>{s.name}</b></td><td>{s.count} signed in</td><td>{s.sees}</td></tr>)}
        </tbody></table></div>
        <p className="small muted">Businesses sign in to these themselves. The platform never sees their passwords.</p>
      </>)}
      {dialog}
    </>
  );
}
