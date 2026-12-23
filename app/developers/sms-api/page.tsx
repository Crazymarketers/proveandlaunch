/**
 * Page `/developers/sms-api`. Public: the SMS HTTP API reference, open without signing in like every competitor's docs,
 * so a developer can read it before their business has an account. Permission checked on the server: none, public page
 * (it shows no account data; sending itself needs the person's username and SMS password at the API).
 *
 * The content comes from products/messaging/messaging/api-reference.ts and the numbered codes from sms/api/codes.json, which the
 * gateway reads too, so this page and the API's answers can't drift apart (products/messaging/tests/messaging/api-reference.test.ts).
 *
 * States: it renders on the server from fixed data, so there is no loading or empty state and nobody is ever denied;
 * error.tsx beside it covers a render failure. Provider names never appear (shared rules, section 1).
 */
import type { Metadata } from "next";
import Link from "next/link";
import { BrandMark } from "@/components/business/BrandMark";
import {
  API_CODE_GROUPS, API_ENDPOINTS, DELIVERY_ERRORS, ERROR_SHAPE, MESSAGE_STATUSES, WEBHOOK_EXAMPLE, WEBHOOK_VERIFY, apiBaseUrl,
} from "@/products/messaging/messaging/api-reference";

export const metadata: Metadata = { title: "SMS API reference" };

const SECTIONS: [string, string][] = [
  ["start", "Start here"], ["auth", "Signing in"], ["endpoints", "Endpoints"], ["answers", "Answers and errors"],
  ["codes", "Response codes"], ["statuses", "Message statuses"], ["delivery-errors", "Delivery errors"],
  ["reports", "Delivery reports"], ["limits", "Limits and retries"],
];

export default function Page() {
  const base = apiBaseUrl();
  return (
    <div className="pc">
      <a className="skip" href="#main">Skip to the reference</a>
      {/* Not sticky: a sticky bar would cover each section title when a contents link jumps to it. */}
      <header className="top" style={{ position: "static" }}>
        <Link className="wm" href="/"><BrandMark brand={null} /></Link>
        <span className="eyebrow">Developers</span>
        <span style={{ marginLeft: "auto" }}><Link href="/sign-in">Sign in</Link></span>
      </header>
      <main id="main" className="stack" style={{ gap: 40, maxWidth: 960, margin: "0 auto", padding: "32px 20px 64px" }}>
        <div className="stack" style={{ gap: 12 }}>
          <span className="eyebrow">SMS API · version 1</span>
          <h1 className="display d-l">SMS API reference</h1>
          <p style={{ maxWidth: 640 }}>Send texts from your own software, check the cost first, follow every message to the phone and get a signed report when it ends. One address for every business, JSON in and out, and a plain meaning on every answer.</p>
        </div>

        <nav aria-label="On this page" className="stack" style={{ gap: 6 }}>
          <span className="eyebrow">On this page</span>
          <ul className="row" style={{ flexWrap: "wrap", gap: "8px 20px", margin: 0, padding: 0, listStyle: "none" }}>
            {SECTIONS.map(([id, label]) => <li key={id}><a href={`#${id}`}>{label}</a></li>)}
          </ul>
        </nav>

        <section id="start" className="stack" style={{ gap: 12 }} aria-labelledby="start-h">
          <h2 className="h1" id="start-h">Start here</h2>
          <p>Every request goes to <code style={{ fontFamily: "var(--mono)" }}>{base}/v1</code> over HTTPS. Send JSON with <code style={{ fontFamily: "var(--mono)" }}>Content-Type: application/json</code>. Your first text:</p>
          <pre className="code" tabIndex={0} aria-label="Example: send a text with curl">{API_ENDPOINTS[0].curl(base)}</pre>
          <p className="small muted">Credits are taken when a number is accepted, in the currency your business is billed in. Amounts are text with six decimal places, so no rounding ever creeps in.</p>
        </section>

        <section id="auth" className="stack" style={{ gap: 12 }} aria-labelledby="auth-h">
          <h2 className="h1" id="auth-h">Signing in</h2>
          <p>Use HTTP Basic sign-in with your username and your <strong>SMS password</strong>. Your owner makes the SMS password for you: 8 characters, shown to them once. It is not the password you sign in to the app with, so it can be changed or switched off without locking you out of anything else. The same username and SMS password also work for an SMPP connection. Your owner lists the internet addresses you may send from (or allows any address for you).</p>
          <pre className="code" tabIndex={0} aria-label="Example: the sign-in header">{`Authorization: Basic base64(username:sms_password)\n\ncurl ${base}/v1/balance -u "$PL_USERNAME:$PL_SMS_PASSWORD"`}</pre>
          <ul className="stack" style={{ gap: 6, margin: 0, paddingLeft: 18 }}>
            <li>Every text you send counts as you: your owner&rsquo;s rules and your own SMS allowance apply, exactly as in the app.</li>
            <li>Never put your username or password in the web address: addresses are kept in logs (code 1009).</li>
            <li>Too many wrong tries lock sign-in for 15 minutes (code 1002). An address you signed in from in the last 30 days keeps working.</li>
            <li>To try a request without sending or paying, use <a href="#estimate">POST /v1/messages/estimate</a> with the same body: it runs every check (sign-in, sender name, allowance, your owner&rsquo;s rules, price) and sends nothing.</li>
            <li>Keep the SMS password on your server, never in a website or phone app that customers can open.</li>
          </ul>
        </section>

        <section id="endpoints" className="stack" style={{ gap: 24 }} aria-labelledby="endpoints-h">
          <h2 className="h1" id="endpoints-h">Endpoints</h2>
          <div className="tbl-wrap">
            <table className="tbl">
              <caption className="sr-only">Every endpoint</caption>
              <thead><tr><th scope="col">Method</th><th scope="col">Path</th><th scope="col">Does</th></tr></thead>
              <tbody>
                {API_ENDPOINTS.map((e) => (
                  <tr key={e.id}>
                    <td><span className={e.method === "POST" ? "tag ink" : "tag"}>{e.method}</span></td>
                    <td><a href={`#${e.id}`} style={{ fontFamily: "var(--mono)" }}>{e.path}</a></td>
                    <td>{e.title}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {API_ENDPOINTS.map((e) => (
            <article key={e.id} id={e.id} className="stack" style={{ gap: 10 }} aria-labelledby={`${e.id}-h`}>
              <h3 className="h2" id={`${e.id}-h`}><span className={e.method === "POST" ? "tag ink" : "tag"}>{e.method}</span> <span style={{ fontFamily: "var(--mono)" }}>{e.path}</span></h3>
              <p><strong>{e.title}.</strong> {e.about}</p>
              {e.fields.length > 0 && (
                <ul className="tbl-wrap" aria-label={`Fields for ${e.path}`} style={{ listStyle: "none", margin: 0, padding: 0 }}>
                  {e.fields.map((f, i) => (
                    <li key={f.name} className="stack" style={{ gap: 4, padding: "10px 14px", borderTop: i === 0 ? 0 : "1px solid var(--line)" }}>
                      <span className="row" style={{ gap: "4px 12px", flexWrap: "wrap", alignItems: "center" }}>
                        <strong style={{ fontFamily: "var(--mono)" }}>{f.name}</strong><span className="small muted">{f.type}</span>
                        <span className={f.required ? "tag ink" : "tag ghost"}>{f.required ? "Required" : "Optional"}</span>
                      </span>
                      <span>{f.about}</span>
                    </li>
                  ))}
                </ul>
              )}
              <pre className="code" tabIndex={0} aria-label={`Example request: ${e.title}`}>{e.curl(base)}</pre>
              <span className="small muted">Answer: HTTP {e.answerStatus}</span>
              <pre className="code" tabIndex={0} aria-label={`Example answer: ${e.title}`}>{e.answer}</pre>
            </article>
          ))}
          <p className="small">Send an <code style={{ fontFamily: "var(--mono)" }}>Idempotency-Key</code> header with every send. Retrying with the same key within 24 hours gives back the first answer and never sends twice.</p>
        </section>

        <section id="answers" className="stack" style={{ gap: 12 }} aria-labelledby="answers-h">
          <h2 className="h1" id="answers-h">Answers and errors</h2>
          <p>A send answers <strong>202</strong> when at least one number was accepted; each number then carries either its message id or its own error. When the whole request is refused, the answer has one shape, with the HTTP status from the table below:</p>
          <pre className="code" tabIndex={0} aria-label="The error answer">{ERROR_SHAPE}</pre>
          <p className="small muted">Handle errors by <code style={{ fontFamily: "var(--mono)" }}>code</code> or <code style={{ fontFamily: "var(--mono)" }}>number</code>; both stay the same for good. The <code style={{ fontFamily: "var(--mono)" }}>message</code> wording may improve over time.</p>
        </section>

        <section id="codes" className="stack" style={{ gap: 24 }} aria-labelledby="codes-h">
          <div className="stack" style={{ gap: 8 }}>
            <h2 className="h1" id="codes-h">Response codes</h2>
            <p>Every code the API can answer, grouped by its first digit so you can handle a whole group at once: 1000s sign-in and access, 2000s the request, 3000s money, 4000s a number refused, 5000s our side. Nothing refused is ever charged.</p>
          </div>
          {API_CODE_GROUPS.map((g) => (
            <div key={g.from} className="stack" style={{ gap: 8 }}>
              <h3 className="h2" id={`codes-${g.from}`}>{g.from}s · {g.title}</h3>
              <p className="small muted">{g.about}</p>
              {/* A list, not a table: five columns can't be read at phone width, and each code reads as one sentence anyway. */}
              <ul className="tbl-wrap" style={{ listStyle: "none", margin: 0, padding: 0 }}>
                {g.codes.map((c) => (
                  <li key={c.code} id={`code-${c.number}`} className="stack" style={{ gap: 4, padding: "12px 14px", borderTop: c === g.codes[0] ? 0 : "1px solid var(--line)" }}>
                    <span className="row" style={{ gap: "4px 12px", flexWrap: "wrap", alignItems: "center", fontFamily: "var(--mono)" }}>
                      <strong>{c.number}</strong><span>{c.code}</span><span className="muted">HTTP {c.http}</span>
                      {!c.live && <span className="tag ghost">Coming soon</span>}
                    </span>
                    <span>{c.meaning}</span>
                    <span className="small muted">What to do: {c.fix}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </section>

        <section id="statuses" className="stack" style={{ gap: 12 }} aria-labelledby="statuses-h">
          <h2 className="h1" id="statuses-h">Message statuses</h2>
          <p>A message moves forward through these and never goes back. The last six are final.</p>
          <div className="tbl-wrap">
            <table className="tbl">
              <caption className="sr-only">Message statuses</caption>
              <thead><tr><th scope="col">Status</th><th scope="col">Final</th><th scope="col">What it means</th></tr></thead>
              <tbody>
                {MESSAGE_STATUSES.map((s) => (
                  <tr key={s.status}><td style={{ fontFamily: "var(--mono)" }}>{s.status}</td><td>{s.final ? "Yes" : "No"}</td><td>{s.meaning}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section id="delivery-errors" className="stack" style={{ gap: 12 }} aria-labelledby="delivery-errors-h">
          <h2 className="h1" id="delivery-errors-h">Delivery errors</h2>
          <p>When an accepted message doesn&rsquo;t reach the phone, its <code style={{ fontFamily: "var(--mono)" }}>error_code</code> says why and <code style={{ fontFamily: "var(--mono)" }}>error_meaning</code> says it in plain words, so you never need to look it up. Codes starting <code style={{ fontFamily: "var(--mono)" }}>dlr:</code> come from the mobile network and vary between networks.</p>
          <div className="tbl-wrap">
            <table className="tbl">
              <caption className="sr-only">Delivery error codes</caption>
              <thead><tr><th scope="col">error_code</th><th scope="col">error_meaning</th></tr></thead>
              <tbody>
                {DELIVERY_ERRORS.map((d) => <tr key={d.code}><td style={{ fontFamily: "var(--mono)" }}>{d.code}</td><td>{d.meaning}</td></tr>)}
              </tbody>
            </table>
          </div>
        </section>

        <section id="reports" className="stack" style={{ gap: 12 }} aria-labelledby="reports-h">
          <h2 className="h1" id="reports-h">Delivery reports</h2>
          <p>When a message ends, we post a report to its <code style={{ fontFamily: "var(--mono)" }}>report_url</code>, or else to your business&rsquo;s report address (set on SMS, Developers). The text of the message is never included.</p>
          <pre className="code" tabIndex={0} aria-label="Example delivery report">{WEBHOOK_EXAMPLE}</pre>
          <p>Check each report came from us before trusting it: refuse it if <code style={{ fontFamily: "var(--mono)" }}>t</code> is more than 5 minutes away, compute an HMAC-SHA256 of <code style={{ fontFamily: "var(--mono)" }}>t</code>, a dot and the raw body with your signing secret, and compare it with <code style={{ fontFamily: "var(--mono)" }}>v1</code>.</p>
          <pre className="code" tabIndex={0} aria-label="Example: checking a report's signature in Node.js">{WEBHOOK_VERIFY}</pre>
          <ul className="stack" style={{ gap: 6, margin: 0, paddingLeft: 18 }}>
            <li>Answer with any 2xx. Otherwise we retry after 30 seconds, doubling up to an hour, for 24 hours.</li>
            <li>A retry repeats the same <code style={{ fontFamily: "var(--mono)" }}>event_id</code>; drop one you already have.</li>
            <li>Report addresses must be https on a public host, port 443 or 1024 and up. Redirects aren&rsquo;t followed.</li>
          </ul>
        </section>

        <section id="limits" className="stack" style={{ gap: 12 }} aria-labelledby="limits-h">
          <h2 className="h1" id="limits-h">Limits and retries</h2>
          <ul className="stack" style={{ gap: 6, margin: 0, paddingLeft: 18 }}>
            <li>Up to 1,000 numbers and 512 KB per request. One send takes at most 60 seconds; numbers not reached in time come back as <code style={{ fontFamily: "var(--mono)" }}>temporary</code> (5004).</li>
            <li>Requests and numbers per second are set for your plan. Over the limit you get 429 with a <code style={{ fontFamily: "var(--mono)" }}>Retry-After</code> header.</li>
            <li>Marketing texts wait for 08:00 to 20:00 Lagos time, and are refused for Do-Not-Disturb numbers.</li>
            <li>Retry only 429 and 5xx answers, after a short wait, with the same <code style={{ fontFamily: "var(--mono)" }}>Idempotency-Key</code>. Fix 4xx answers before sending again.</li>
            <li>Messages can be looked up for 90 days.</li>
          </ul>
          <p className="small">Need help? Sign in and open SMS, Support.</p>
        </section>
      </main>
    </div>
  );
}
