/**
 * The Playbook panel on a lead and on the lists page: who to target, top objections with suggested answers, and the
 * messaging marketing approved. Only approved playbooks reach here, and nothing about how they were made. No design was
 * drawn for it; it uses the sales app's panel, list and tag styles.
 */
import type { PanelPlaybook } from "@/products/launch/sales";

/** The approved playbook for a lead or the lists page, or nothing when there is none. */
export function PlaybookPanel({ playbooks, where }: { playbooks: PanelPlaybook[] | null; where: "lead" | "lists" }) {
  if (playbooks === null) return (
    <section className="panel" aria-labelledby="pb-h"><div className="panel-h"><h2 className="h2" id="pb-h">Playbook</h2></div>
      <p className="small" style={{ padding: "0 16px 14px" }} role="alert">The playbook couldn’t load. Reload the page to try again.</p></section>
  );
  if (!playbooks.length) return (
    <section className="panel" aria-labelledby="pb-h"><div className="panel-h"><h2 className="h2" id="pb-h">Playbook</h2></div>
      <p className="small muted" style={{ padding: "0 16px 14px" }}>{where === "lead" ? "No playbook for this lead yet." : "No playbooks yet."} When marketing approves a buyer list, its playbook (who to target, common objections with answers, and approved messaging) shows here.</p></section>
  );
  return (
    <section className="panel" aria-labelledby="pb-h">
      <div className="panel-h"><h2 className="h2" id="pb-h">Playbook</h2><span className="tag lime">Approved by marketing</span></div>
      {playbooks.map((p, i) => (
        <details key={p.id} open={i === 0} style={{ borderTop: i ? "1px solid #E4E2DB" : undefined }}>
          <summary style={{ padding: "12px 16px", cursor: "pointer", minHeight: 44 }}><b>{p.title}</b> <span className="small muted">· {p.listName}</span></summary>
          <div className="stack s12" style={{ padding: "0 16px 16px" }}>
            <div><span className="eyebrow">Buyer profile</span>
              <ul className="small" style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                {p.buyerProfile.jobTitles.length > 0 && <li><b>Who:</b> {p.buyerProfile.jobTitles.join(", ")}</li>}
                {p.buyerProfile.industries.length > 0 && <li><b>Industries:</b> {p.buyerProfile.industries.join(", ")}</li>}
                {p.buyerProfile.companySize && <li><b>Company size:</b> {p.buyerProfile.companySize}</li>}
                {p.buyerProfile.locations.length > 0 && <li><b>Where:</b> {p.buyerProfile.locations.join(", ")}</li>}
                {!p.buyerProfile.jobTitles.length && !p.buyerProfile.industries.length && <li className="muted">Not set for this playbook.</li>}
              </ul></div>
            <div><span className="eyebrow">Top objections and what to say</span>
              {p.objections.length ? <dl className="small" style={{ margin: "6px 0 0" }}>
                {p.objections.slice(0, 5).map((o) => <div key={o.objection} style={{ marginBottom: 8 }}><dt><b>“{o.objection}”</b></dt><dd style={{ margin: "2px 0 0" }}>{o.answer}</dd></div>)}
              </dl> : <p className="small muted" style={{ margin: "6px 0 0" }}>None listed.</p>}</div>
            <div><span className="eyebrow">Approved messaging</span>
              {p.messaging.length ? <ul className="small" style={{ margin: "6px 0 0", paddingLeft: 18 }}>{p.messaging.map((m) => <li key={m}>{m}</li>)}</ul>
                : <p className="small muted" style={{ margin: "6px 0 0" }}>None listed.</p>}</div>
          </div>
        </details>
      ))}
    </section>
  );
}
