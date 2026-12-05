/**
 * Not-found state for `/sales`.
 */

import Link from "next/link";
export default function NotFound() {
  return (
    <section className="panel empty">
      <span className="eyebrow">Not found</span>
      <h1 className="h1">We couldn’t find that</h1>
      <span className="small">It may have moved to someone else, or it was never in your business.</span>
      <Link className="btn lime" href="/sales/pipeline">Open the pipeline</Link>
    </section>
  );
}
