/**
 * Not-found state for `/`.
 */

import Link from "next/link";
export default function NotFound() {
  return (
    <div className="pc" style={{ minHeight: "100vh", padding: "40px 16px", background: "#F8F7F4" }}>
      <main id="main" className="panel empty" style={{ margin: "40px auto", maxWidth: 560 }}>
        <h1 className="h1">We couldn’t find that page</h1>
        <p className="small">It may have moved, or the link is out of date.</p>
        <Link className="btn lime" href="/">Go to your home page</Link>
      </main>
    </div>
  );
}
