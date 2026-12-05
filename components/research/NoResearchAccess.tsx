/**
 * The research permission-denied state.
 */

import Link from "next/link";

/** Permission denied for research pages (a salesperson, or a role without research). The server decided; this only shows it. */
export function NoResearchAccess() {
  return (
    <section className="panel empty" style={{ margin: "40px auto", maxWidth: 520 }}>
      <span className="eyebrow">Not for your role</span>
      <h1 className="h1">Research is for the marketing team</h1>
      <span className="small">Your role doesn’t include research results. Approved buyer lists and playbooks reach you in the sales app.</span>
      <Link className="btn lime" href="/">Back to your workspace</Link>
    </section>
  );
}
