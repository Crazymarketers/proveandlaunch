/**
 * Page `/terms`. Public. The research parts of the Terms of Service. Placeholder wording until a lawyer has reviewed it.
 * Permission checked on the server: none, public page.
 */
import type { Metadata } from "next";
import Link from "next/link";
import { AuthFrame } from "@/components/business/AuthFrame";
import { TERMS } from "@/products/prove/disclaimer/text";

export const metadata: Metadata = { title: "Terms of Service" };

export default function Page() {
  return (
    <AuthFrame title="Terms of Service" lede="How research results can and can’t be used." skip="Skip to the terms">
      <article className="stack" style={{ gap: 24, maxWidth: 640 }} aria-labelledby="terms-h">
        <div className="stack" style={{ gap: 8 }}>
          <h2 className="h1" id="terms-h">Terms of Service</h2>
          <span className="small muted">Last updated {TERMS.updated}</span>
          <span className="tag alert" role="note" style={{ alignSelf: "flex-start" }}>Placeholder: for legal review</span>
        </div>
        {TERMS.sections.map((s, i) => (
          <section key={s.title} className="stack" style={{ gap: 8 }} aria-labelledby={`t${i}`}>
            <h3 className="h2" id={`t${i}`}>{i + 1}. {s.title}</h3>
            {s.placeholder && <span className="tiny muted">Placeholder: for legal review</span>}
            {s.body.map((p) => <p key={p}>{p}</p>)}
          </section>
        ))}
        <span className="small"><Link href="/sign-in">Back to sign in</Link></span>
      </article>
    </AuthFrame>
  );
}
