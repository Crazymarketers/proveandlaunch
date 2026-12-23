/**
 * The Run (agents) pages before an agent is hired: one honest empty state per page, with the business's chosen result
 * and one primary action. Agents, results, approvals and the specialist arrive in later stages (docs/agents-product-design.md);
 * each page keeps this shell and fills the panel. Loading, error and permission denied come from app/app's own states.
 */

import Link from "next/link";
import type { RunIntake } from "@/platform/identity/run-intake";

/** One Run page: heading, lede, the empty panel and its primary action. */
export function RunEmpty({ eyebrow, title, lede, empty, body, action, intake }: {
  eyebrow: string; title: string; lede: string; empty: string; body: string; action: { href: string; label: string }; intake: RunIntake | null;
}) {
  return (
    <>
      <div className="ph">
        <div className="ph-l"><span className="eyebrow">{eyebrow}</span><h1 className="display d-m">{title}</h1><p className="lede">{lede}</p></div>
        <div className="ph-r"><Link className="btn lime" href={action.href}>{action.label}</Link></div>
      </div>
      {intake && (
        <section className="panel"><div className="panel-h"><h2 className="h2">The result you chose</h2><span className="tag">{intake.industry}</span></div>
          <div className="pad"><b>{intake.result}</b></div></section>
      )}
      <section className="panel empty" aria-live="polite"><h2 className="h2">{empty}</h2><span className="small">{body}</span></section>
    </>
  );
}
