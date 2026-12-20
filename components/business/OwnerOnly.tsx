/** Design copy for the permission-denied state: a salesperson opening an owner page. The server decided; this only shows it. */
export function OwnerOnly() {
  return (
    <section className="panel empty" style={{ margin: "40px auto", maxWidth: 520 }}>
      <h1 className="h1">Only the owner can open this</h1>
      <span className="small">Your role doesn’t include this page. Ask the owner if you need something from it.</span>
      {/* Salespeople are sent to the sales app before they get here; this is for roles without one. */}
      <form action="/sign-in/sign-out" method="post"><button type="submit" className="btn lime">Sign out</button></form>
    </section>
  );
}

/**
 * For someone whose owner switched off every service they could use (Team → person → Services). The server refuses
 * every section; this says why and what to do, since "only the owner" would be wrong for them.
 */
export function NoServices() {
  return (
    <section className="panel empty" style={{ margin: "40px auto", maxWidth: 520 }}>
      <span className="eyebrow">Nothing turned on yet</span>
      <h1 className="h1">Your owner hasn’t turned on any services for you</h1>
      <span className="small">Ask the owner of your business to turn on what you need. It shows here the next time you sign in or reload.</span>
      <form action="/sign-in/sign-out" method="post"><button type="submit" className="btn lime">Sign out</button></form>
    </section>
  );
}
