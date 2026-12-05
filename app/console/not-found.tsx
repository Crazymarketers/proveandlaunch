/**
 * Not-found state for `/console`.
 */

import Link from "next/link";

/** Shown inside the console shell when a business, partner or record id doesn't exist. */
export default function ConsoleNotFound() {
  return (
    <section className="panel empty" style={{ margin: "40px auto", maxWidth: 560 }}>
      <h1 className="h1">We couldn’t find that</h1>
      <p className="small">It may have been deleted, or the link is out of date.</p>
      <Link className="btn lime" href="/console">Go to the overview</Link>
    </section>
  );
}
