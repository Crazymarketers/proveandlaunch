/**
 * Not-found state for `/app`.
 */

import Link from "next/link";
export default function NotFound() {
  return (
    <section className="panel empty" style={{ margin: "40px auto", maxWidth: 520 }}>
      <h1 className="h1">That page isn’t here</h1>
      <span className="small">It may have been removed, or the link is wrong.</span>
      <Link className="btn lime" href="/app">Open dashboard</Link>
    </section>
  );
}
