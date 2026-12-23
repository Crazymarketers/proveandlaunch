# Launch (Sales): guidelines

Read `docs/products/shared-rules.md` first. This file adds the rules for Launch.

## What Launch does

The sales workspace for a business that already has revenue. Salespeople find prospects, build lists, work leads
through a pipeline, call and text from their own or a platform number (with recordings and transcripts), send email
from their own mailbox or through sequences, book meetings, send invoices, and log every outcome with a tag. The AI
sales assistant prepares calls, drafts follow-ups and summarises calls. Autopilot and review queues automate the
routine steps under the owner's policy. The owner runs sales setup: outcomes, routing, rep continuity, numbers,
signals and automation.

Product switch: `launch` on `tenants.products`, plus the optional `sms` add-on for texting (needs Launch or Run).
Permissions: `sales.*`, `payments.invoice`, `texting.send` / `texting.manage`.

## Where the code lives

| Path | What |
| --- | --- |
| `products/launch/sales/` | Prospects, lists, leads, pipeline, activity and outcome tags, meetings, calls and texts, sequences, imports, signals, autopilot, owner setup |
| `platform/ai/` | The AI sales assistant (guarded prompts, checked answers, drafts only) |
| `platform/payments/` | The business's own Stripe connection and invoices sent from a lead |
| `platform/integrations/` (shared) | Data (Apollo, Lusha, Treg, TheirStack), calling and texting (Telnyx, RingCentral), sequences (Saleshandy), calendars, mailboxes |
| `app/sales/`, `app/app/sales/`, `components/sales/` | Screens for reps and the owner |

## Rules for Launch

Industry rules (laws, carrier and regulator codes, standards, user complaints to design against), loaded with these
guidelines and re-checked every 90 days by the `industry-research` skill: [`docs/industry/sales/RULES.md`](../../industry/sales/RULES.md), [`docs/industry/voice/RULES.md`](../../industry/voice/RULES.md).

1. **A rep works their own leads.** Reps see only their leads, calls and texts (rep-level RLS); the owner and sales
   managers see the team. Marketing roles are blocked from sales data by a restrictive policy.
2. **Contact rules come before every call, text or email:** the shared opt-out list, do-not-contact, the Do Not Call
   registry, calling hours in the lead's own time zone, carrier (10DLC) registration for texts, and credits.
3. **Recording** only where the business has turned it on and the announcement is confirmed. Recordings, transcripts
   and texts are encrypted per business; playing a recording is audited.
4. **Nothing is sent without a person.** AI drafts wait for the rep's approval (decision of 2026-12-06: auto-send
   stays off). Autopilot proposes; the owner's policy and review queues decide.
5. **The AI assistant sees only this business's data**, never contact emails or phone numbers; imported text is fenced
   against prompt injection and every answer must cite a real source (`platform/ai/README.md`).
6. **Provider names never show.** Reps see "your data", "your number", never Apollo, Telnyx or the like.
7. **Data providers under their terms.** Apollo is for the owner's own business only until a reseller agreement is
   signed. Lookups go cache first, then the provider in the super admin's routing order, then the demo adapter. Each
   provider is off until `*_ADAPTER=live`, and limited to listed businesses with `*_TENANTS` during roll-out.
8. **Every paid lookup, call and text is in the cost ledger and priced so no operation runs at a loss** (price book,
   PR 55).
9. **Email** goes from the person's own mailbox or company mail, from a verified send address. Platform email
   (Resend) is never used for outreach.

## Checks for every Launch change

On top of the shared checks:

- `npx vitest run products/launch/tests/sales platform/tests/ai platform/tests/payments platform/tests/integrations`.
- **Compliance review:** opt-out, do-not-contact, calling hours, consent and recording announcement still checked on
  the server before the action, not only in the screen?
- **Security:** rep-level isolation holds (a rep can't open another rep's lead, call or recording by id); webhooks
  verified; tokens per business and per person stay encrypted.
- **Proofreading:** no provider names; outcome tags and buttons use the drawn labels.

## Standards, accountability, optimisation, learning loop and data safety

These add to sections 7 to 11 of the shared rules.

- **Development:** every new provider sits behind one port in `platform/integrations/ports/` with a mock, a timeout,
  retries and a circuit breaker, and is checked against `docs/integration-rulebook.md` before it goes live.
- **Accountability:** every call, text, email, recording play, lead hand-over and AI draft approval is tied to the
  person who did it. Rep actions are audited; contact-rule refusals are recorded with their reason, so we can show a
  regulator why a call or text did or didn't go out.
- **Optimisation:** lead and company lookups go cache first, so the same paid lookup is never bought twice. Lists are
  paged in SQL. Bulk work (imports, sequences, enrichment) runs as background jobs.
- **Learning loop:** a failed send, a refused provider key or a run-out of credits goes on the problem list and is
  sorted as "needs you", which alerts at once. Outcome tags on calls feed Learning so scripts and lists improve.
- **Data safety:** sales, AI and payments data are in every backup. Recordings and texts are encrypted per business,
  and deleted on the business's retention setting or the 30-day deletion rule, never by hand.

## History

What was built, when and why. Newest last. Add a line with every change that adds or changes a feature.

| Date | What | Why | PR |
| --- | --- | --- | --- |
| 2026-12-02 | Phase 3 sales app: my day, find prospects, lists, pipeline, leads with outcome-tagged logging; owner sales setup (ten screens) | The brief's build order: super admin, then business, then sales | 4 |
| 2026-12-02 | Apollo adapter behind the prospect contract, switched off | Real prospect data, but only for the owner's own use until an agreement is signed | 5 |
| 2026-12-02 | AI sales assistant: call prep, follow-ups, summaries, hot leads | Help reps without ever sending on their behalf | 8 |
| 2026-12-02 | Shared opt-out list and 30-day deletion on request | Integration Rulebook rule 2: one opt-out for every business | 10 |
| 2026-12-03 | Pilot feedback: faster prospect search, reveal price shown | First pilot found search slow and credit cost unclear | 14 |
| 2026-12-03 | Integrations foundation: contracts, registry, tokens, webhooks, store, ledger | One safe path for every provider | 17 |
| 2026-12-03 | Lusha backup source, Apollo v2, TheirStack hiring signals, Treg as last source and company filler | More than one data source, so a provider outage or limit doesn't stop sales | 18-21 |
| 2026-12-04 | Saleshandy sequences, Google and Microsoft calendar booking, RingCentral calling, Telnyx calling and texting, Stripe billing | Reps need email, meetings, calls and texts in one place | 22-26, landed via 28 |
| 2026-12-04 | Integration Rulebook check of every provider; rep-level RLS security review | Fix every go-live fail before real data | 28, 29 |
| 2026-12-05 | Research hand-off: buyer profile, draft lists and playbook panel in sales | Research results should change who reps call and what they say | 32, 40 |
| 2026-12-05 | Businesses connect their own Stripe; reps send invoices from a lead | Close the sale where the rep works | 49 |
| 2026-12-05 | Personal mailboxes: Gmail (send only), Outlook, IMAP/SMTP | Reps send as themselves | 54 |
| 2026-12-06 | Pricing review: no operation runs at a loss | Provider costs had moved past some prices | 55 |
| 2026-12-06 | Every missing sales page from the 62-screen handoff: sales floor, autopilot, meetings, owner setup tabs, listening wizard | Build only what's on the canvas, all of it | 59 |
| 2026-12-06 | Import your own leads; company email (Google Workspace or Microsoft 365 connected once) | Businesses already have leads and a company mailbox | 61, 63 |
| 2026-12-06 | Decision: a person approves every send (auto-send off) | Trust and compliance come before speed | - |
| 2026-12-07 | Speed sweep: RLS checked once per query; verified send address | Pages were slow; sending from an unverified address is a spoofing risk | 67 |
| 2026-12-08 | SMS as an add-on switch (`sms`), not a separate app; platform default routing | The person chose "a switch that adds texting" | 78, landed via 91 |
| 2026-12-11 | Extended roles (sales manager, front desk, co-admins) enforced in the database; all live | Owners delegate sales work without sharing their login | 76, 91 |
| 2026-12-12 | The AI assistant and Autopilot read the approved research playbook for a lead from a research list (fenced, cited) | Research findings reached the rep but not the drafts the AI wrote for them (AI layer map R5) | 98 |
| 2026-12-13 | Opt-outs match a phone on its full number with country code; old last-10 entries and numbers without a code still block on the last 10 digits | A STOP in one country was blocking the same 10 digits in another | 100 |
| 2026-12-13 | The assistant's live model calls go through the AI gateway: retried when busy, stopped when the model is paused or failing, logged per business | A model outage was invisible and each draft waited out its own timeout (AI layer map R4, part 1) | 101 |
| 2026-12-14 | Owner's monthly AI limit on Billing: AI drafts and call summaries stop for the month at the limit; no limit unless the owner sets one | The owner chose to control AI spend themselves (AI layer map R4, part 3) | 103 |
| 2026-12-20 | The owner chooses each person's services (Sales, Calls, Texting, plus Research, Marketing, AI agents) on Team → person; switched-off services are refused on the server | The owner decides what each person can use, not only their role | 108 |
| 2026-12-20 | The owner sees each person's work: Activity covers every role, filters to one person and downloads as CSV; Team → person counts their last 30 days; Conversations shows one rep's calls; own-line calls are now audited | The owner wanted to see everything their people do, for their own reports | 108 |
| 2026-12-21 | Texts get the same server checks as calls (Do Not Call, calling hours, opt-outs); Florida, Oklahoma, Maryland and Oregon close at 8pm with at most 3 calls or texts a day; plain-words opt-outs ("stop texting me") count as STOP; owner's Rules by region corrected for the UK, EU and Nigeria | Industry research (docs/industry/sales) found texts only checked in the panel and the stricter state laws unapplied | 116 |
| 2026-12-21 | Call result codes on every call (spoke to them, voicemail, no answer, gatekeeper, wrong person, bad number, asked not to be called): "asked not to be called" opts the person out at once, a bad number is never dialled again here, and an attempt that reached nobody leaves the lead New; migration 0110 | Industry research (IND-008): sales teams measure connect rate by result code, and "do not call" must not depend on someone remembering to open the lead | 116 |
| 2026-12-21 | Forecast category (commit, best case, pipeline, omitted) and expected close date on each open lead, totals on My day; "Waiting for a first reply" lists ad leads nobody has called, emailed or texted within 5 minutes; Conversations now count calls where you spoke to them; migration 0111 | Industry research (IND-009): sales teams forecast by category with a close date and answer inbound leads within minutes | 116 |
| 2026-12-21 | Recording text consent now asks how they agreed (on a call, a text reply, email, a web form, in writing) and keeps their words, with who and when; clearing consent clears it all; migration 0112 | Industry research (IND-004): a business must be able to show how and when someone agreed to texts | 116 |
| 2026-12-21 | The first email to a person in the UK or EU whose details came from prospect search adds a short "where we got your details" line with the business's privacy notice link (new setting in Sales setup → Email & deliverability); without the link that email is refused. Own imported contacts and people elsewhere are unchanged. Sequence emails don't add it yet | Industry research (IND-007): UK/EU GDPR Article 14 requires telling people at first contact where their details came from | PR 121 |
| 2026-12-20 | Own voice network, step 1: super admin console for trunks to telcos and carriers, rate decks, routes, customer prices, numbers and each business's call limits; migration 0115 | We are the voice provider, connecting straight to telcos instead of reselling (call center blueprint v2) | 110 |
| 2026-12-21 | Own voice network, step 2: the SIP edge (Kamailio), media relay (rtpengine) and a config agent that builds the edge's tables from the console's trunks, decks, routes, numbers and limits; emergency calls bypass every limit; live-call test rig with SIPp; deploy files for two PoPs | Calls must be routed, limited and failed over by our own network before any carrier contract, and tested without spending money | PR 124 |
| 2026-12-21 | Sales floor and inbox fit a phone and have a main heading; wide sales tables scroll by keyboard | Full QA of every role (F-037) | QA PR of 21 Dec |
| 2026-12-22 | One menu on every screen with a section per product (Sales, Marketing, Research, Messaging, AI agents, Business); SMS, voice SMS, email and USSD sit under Messaging; the console menu is seven areas and its 22 messaging tabs are five groups (decision 0005) | Owner (22 Dec): each product should have its own menu that everybody understands | PR 127 |
| 2026-12-22 | The menu is five products for everyone, super admin to user: Prove, Launch (sales and marketing), Run, Messaging, Voice, then the shared part. Long products fold into groups, what isn't built is marked Soon, and every entry has a lasting key (decision 0006) | Owner (22 Dec): the same products everywhere, with what each can do under it | PR 129 |
| 2026-12-22 | "Email + SMS" automatic follow-ups now write a text on every second touch (before, every touch was an email), only for people who agreed to texts and when the rep may text; Autopilot sits under Sales in the menu | Owner: sales should have Autopilot for follow-ups by SMS and email | `platform/tests/ai/autopilot.test.ts` |
| 2026-12-22 | Every part can be switched on or off at each level: super admin (release for everyone, or one business), reseller, company owner, person; off is refused on the server and stops running jobs. One person can do several jobs, each at a level the owner picks (decision 0007) | Owner: release products as they are completed, and let one person be any mix of departments | migration 0125, `platform/tests/identity/parts.test.ts`, `jobs.test.ts` |
| 2026-12-23 | Results that can be trusted: a deal is won once and dated the day it was won (`closed_at`, migration 0127), a no-show is not a booked meeting, dashboard totals cover every lead, "Not interested" and "stop calling" are read as what they are, and a stop request is shown as done only once the opt-out is recorded | Five-product review of 23 Dec: the figures and signals an owner decides on were wrong | pending |
