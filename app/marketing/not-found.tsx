/**
 * Not-found state for `/marketing`.
 */

import Link from "next/link";

/** A marketing page that doesn't exist (yet): research, experiments, personas and learning arrive with their own screens. */
export default function MarketingNotFound() {
  return (
    <section className="panel empty" style={{ margin: "40px auto", maxWidth: 520 }}>
      <span className="eyebrow">Marketing</span>
      <h1 className="h1">This part of marketing isn’t open yet</h1>
      <span className="small">It’s on its way. Approvals, campaigns and playbooks already work.</span>
      <Link className="btn lime" href="/marketing">Back to marketing</Link>
    </section>
  );
}
