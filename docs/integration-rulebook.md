
## ProveAndLaunch Integration Rulebook

No integration goes live until it passes every rule below and the checklist at the end is signed off. Not legal advice; have a lawyer confirm the legal sections before launch.

### 1. Legal and contract rules
- Read the provider's terms of service and API terms before writing any code.
- Confirm in writing what the license allows: storing data, how long, reselling or sharing with clients, using it to train or improve models.
- If storing or reselling is not allowed, get a reseller or partner agreement first, or do not cache that provider's data.
- Record the contract, its limits and its renewal date in the integration register.
- Never work around a provider's limits, detection or audit rights.

### 2. Privacy and data rules
- Every stored contact keeps its source, date retrieved and last verified date.
- Honor opt-out and deletion requests across all tenants within 30 days (GDPR, CCPA, Nigeria NDPA).
- Keep a suppression list: anyone who opts out is never contacted again by any client.
- Collect only the fields the feature needs.
- Personal data is encrypted at rest and in transit.
- Each business's call notes, transcripts and outcomes stay inside its own tenant.

### 3. Communication compliance rules

#### Calls
- Play a recording disclosure at the start of every recorded or transcribed call ("This call may be recorded").
- Treat transcripts exactly like recordings.
- Check the National Do Not Call Registry and the internal suppression list before dialing.
- No autodialing or prerecorded calls to mobile numbers without prior consent (TCPA).
- Respect calling hours: 8am to 9pm in the recipient's local time.
- Register caller IDs (STIR/SHAKEN) and rotate or retire numbers flagged as spam.

#### Texts
- Register business texting with carriers (A2P 10DLC) before sending.
- Text only people who gave consent; honor STOP immediately.

#### Email
- Every sales email has a working unsubscribe link and a physical business address (CAN-SPAM).
- No misleading subject lines or sender names.
- Each client domain must have SPF, DKIM and DMARC set up before sending.
- Warm up new sending accounts gradually and enforce daily sending limits.

### 4. Technical rules
- One adapter per provider, behind a shared contract; the rest of the app never calls a provider directly.
- Normalize every response into ProveAndLaunch's own data model.
- Cache-first: check ProveAndLaunch's data store before calling a provider, where the license allows caching.
- All calls run as background jobs with timeouts, retries with backoff, and rate limits below the provider's cap.
- Circuit breaker: when a provider fails, fall back to another provider or cached data and alert the super admin.
- Log every call: tenant, user, provider, cost, result, time. Never log secrets or full personal data.
- Track credit usage per tenant so billing always matches provider cost plus margin.
- Webhooks are verified by signature before processing.
- Version the adapter; changes ship behind a feature flag and can be rolled back.

### 5. Security rules
- API keys live in a secrets vault, server-side only, visible and editable only by the super admin.
- Rotate keys at least every 90 days and immediately after any suspected leak.
- Use the least-privileged scope the provider offers.
- Treat all provider data as untrusted: validate it, and guard AI features against prompt injection hidden in imported text.
- Alert on unusual volume, failed authentication or mass exports.

### 6. Integration register

Provider

Purpose

Data stored

License allows caching/resale

Compliance needs

Status

Apollo

Contacts, companies

Contacts, companies (per business only; source, retrieved and verified dates on every record)

Not confirmed. Terms read 2026-12-02 (apollo.io/terms, apollo.io/terms/api): internal business use only, no sharing, sublicensing or building the API into a product without Apollo's authorisation, no caching clause. Needs a partner or reseller agreement. Until then: searches reused 1 day for the same business, contact details re-checked after 90 days, never shared across businesses (platform/integrations/terms.ts)

Privacy, suppression

Adapter built, switched off (APOLLO_ADAPTER=off). When on, serves only the businesses in APOLLO_TENANTS (empty serves nobody; set it to the owner's business). Blocked on the agreement and super admin sign-off

Lusha

Backup contacts and phones: tried when Apollo has no verified email or no phone, or Apollo is down, paused or its breaker is open (route "Apollo → Lusha")

Emails and phones (per business only; source, retrieved and verified dates on every record)

Not confirmed. Terms read 2026-12-03 (lusha.com/legal/terms, November 2026 version; API legal notices at docs.lusha.com): internal business use only for B2B sales and marketing, no sharing or remote access for third parties, platforms may not embed or expose Lusha data in their product without Lusha's written consent, Lusha must not be named as the source, data must be deleted when Lusha passes on a removal request, no giving the data to an outside AI system that may train on it. No caching clause. Needs Lusha's written consent before other businesses use it. Until then: contact details re-checked after 90 days, never shared across businesses (platform/integrations/terms.ts)

Privacy, suppression, DNC (Lusha flags do-not-call numbers; a DNC number is never charged). A removal request Lusha passes on is logged in the console as a deletion request "Passed on by a data provider" (30-day clock, alerts before the deadline); subscribing to Lusha's notification feed is still owed at go-live

Adapter built, switched off (LUSHA_ADAPTER=off). When on, serves only the businesses in LUSHA_TENANTS. Blocked on Lusha's written consent and super admin sign-off

TheirStack

Company signals: hiring for named roles, technologies used, new job posts. Serves signal searches and saved searches (route "TheirStack", also the fallback after Apollo → Lusha for plain company searches)

Companies and signals only, no people (company id, name, domain, industry, size, city, the job titles and tools behind each signal)

Not confirmed. Terms read 2026-12-03 (theirstack.com/en/docs/legal/terms-and-conditions): reselling through our product is allowed (4.12) if each business is bound by terms that bar reselling the data as a dataset, feed or API or building a competing product (4.11); one request's results are never shown to another business (4.12); data from a free plan or trial is never shown to customers (4.12); TheirStack is named as the source where businesses see the data (4.5); erasure notices handled within 30 days (4.10); no AI training on it. Decision 2026-12-03: owner's own business only (THEIRSTACK_TENANTS) until TheirStack waives the credit line in writing, because provider names are never shown to businesses. Searches reused for 1 day, companies for 30 days, never across businesses (platform/integrations/terms.ts)

Privacy, suppression (do-not-contact companies are left out of saved-search matches). Erasure notices are logged as deletion requests "Passed on by a data provider" (30-day clock)

Adapter built, switched off (THEIRSTACK_ADAPTER=off, THEIRSTACK_TENANTS empty). Blocked on the waiver, a paid plan, the customer-terms clause and super admin sign-off. Go-live report: theirstack/go-live-checklist.md in the project files

Treg

Verification (route "treg"), the last contact source after Apollo and Lusha (route "Apollo → Lusha → treg": emails and phones), company details Apollo leaves out (head count, city, founded year, website), and research for later workspaces (company news, LinkedIn company posts, search trends). Treg is a marketplace that sends each question to one of many vendors

Emails and phones (per business only; source, retrieved and verified dates on every record). Company details merged into the company record. Research isn't stored. Treg's raw vendor payloads are never kept

Not confirmed. Terms read 2026-12-03 (treg.to/terms, last updated 2026-11-20): calling the hosted API from our own product is allowed (sections 07 and 11); Treg doesn't mine or resell what passes through; each underlying vendor's limits on reselling, redistributing or storing its data still apply to us (section 05). The ~35 vendors behind each routed tool are not all reviewed, so until they are (or Treg is pinned to reviewed vendors): owner's own business only, contact details re-checked after 90 days, never shared across businesses (platform/integrations/terms.ts). Apollo and Lusha are excluded from every Treg call. Early-access service, no SLA, prepaid balance

Privacy, suppression (Treg also answers 451 for people on its opt-out list; nothing is charged). Treg reports no do-not-call status, so DNC checks happen before dialing. Removal requests from Treg or its vendors are logged as deletion requests "Passed on by a data provider"; telling Treg about our own deletion requests is not yet arranged (go-live)

Adapter built, switched off (TREG_ADAPTER=off). When on, serves only the businesses in TREG_TENANTS. Blocked on the vendor review, a live check (needs the owner's OK to spend), and super admin sign-off

Saleshandy

Email sequences (each business's own account; platform account optional)

Enrolment status and event times only; prospects linked by email fingerprint, no message text

Own key: the business's own account and terms. Lending the platform account: not confirmed (public terms updated 2026-05-05 silent on API/resale); get written confirmation first

CAN-SPAM (unsubscribe enforced, address confirmed by rep), SPF/DKIM/DMARC per business domain, sending limits shown, suppression (anyone added to the shared opt-out list is removed from running sequences in every business on the next scheduled run)

Adapter built, switched off (SALESHANDY_ADAPTER=off). Checklist: /mnt/project-files/saleshandy/go-live-checklist.md

Telnyx

Calls (browser click-to-call), recordings, transcripts, business numbers, texts (platform account; each business gets its own numbers)

Call and text records per business; recordings, transcripts and text bodies encrypted with a key derived per business; Do Not Call list as fingerprints only

Not confirmed. Platform account, used to carry each business's calls and texts on its own numbers. Confirm the Telnyx terms allow this (resale of voice and messaging to our businesses) and record the 10DLC fees we pass on

TCPA (rep-placed calls only, no autodialer), recording disclosure before every recorded call, national DNC (fresh within 31 days) and suppression list, calling hours 8am to 9pm in the lead's time zone, A2P 10DLC before any text, STOP honoured on every message

Adapter built, switched off (TELNYX_ADAPTER=off). Checklist: /mnt/project-files/telnyx/go-live-checklist.md

Google Calendar (each person's own)

Free times, booking with a video link, two-way sync

Only meetings we booked (time, title, join link, response); busy times are never stored; refresh token encrypted per person

No caching of calendar data beyond our own meetings; Google API Services User Data Policy, no use for ads or model training

Sensitive-scope verification (calendar.freebusy, calendar.events.owned); invite only contacts not opted out

Built, flagged off (GOOGLE_CALENDAR_ADAPTER)

Microsoft 365 (each person's own)

Free times, booking with a Teams link, two-way sync

Only meetings we booked; busy times never stored; refresh token encrypted per person

No caching beyond our own meetings; Microsoft APIs Terms of Use

Calendars.ReadWrite (delegated); publisher verification recommended; invite only contacts not opted out

Built, flagged off (MICROSOFT_CALENDAR_ADAPTER)

Stripe

Payments: plan subscriptions (seats come with the plan), credit packs, customer portal

Customer, subscription and invoice IDs, invoice amounts and status, card brand and last four digits only (no card numbers; Stripe Checkout and the portal take card details)

Yes (standard Stripe Services Agreement; accepted when the live account is activated)

PCI (SAQ A: card entry only on Stripe-hosted pages), tax and invoice records kept by Stripe

Built in test mode (live keys refused by code). A Stripe outage or refused key tells the owner nothing was charged, opens one console incident, and never undoes a plan change (the subscription catches up on the next run). Checklist: /mnt/project-files/stripe/go-live-checklist.md

RingCentral

Calling for businesses that already use RingCentral. Each salesperson signs in to their own RingCentral (OAuth with PKCE); click-to-call by RingOut; call events by webhook; call log, recordings and RingSense transcripts where the business's plan includes them

Per salesperson: OAuth tokens encrypted per business and per person; their RingCentral numbers; the call-events subscription. Per call: time, length, direction and the lead it matched (by phone number). Recordings stay in RingCentral (only a reference is kept and played back with the rep's own sign-in). Transcript text from RingSense only when licensed. Click-to-call numbers kept only as a keyed fingerprint for 15 minutes

No resale question: it's the business's own RingCentral account and their own call data. RingCentral's API terms and app review still to be read and passed before go-live (production app approval is RingCentral's "graduation")

Recording consent: owner confirms RingCentral's automatic recording announcement is on before any recording or transcript is taken in (consent_source "provider_announcement"). Opt-out list checked before every click-to-call. Calling hours and do-not-call via the shared calling module

Built 2026-12-04, switched off (RINGCENTRAL_ADAPTER). Owner turns it on per business

Resend

Platform email only: invites, sign-up codes, password resets and password-changed notices, security alerts to the super admin, billing receipts. Never sales outreach (no contract in the registry; templates are a closed set; only identity, admin and billing code may send)

Delivery log only: provider email id, template, business, recipient fingerprint and domain, status and event times (kept 180 days, erased with a deletion request). No address or message body

Not applicable: our own transactional email on our own account, nothing resold or cached. Terms and DPA to accept when the account is used for production

SPF, DKIM and DMARC on the sending subdomain; transactional only (CAN-SPAM's unsubscribe rule doesn't apply); provider's suppression list after hard bounces and complaints; bounces and complaints alert the super admin

Adapter built, switched off (RESEND_ADAPTER=off). Checklist: /mnt/project-files/resend/go-live-checklist.md

Research engines (internal services: TinyTroupe, Concordia, MiroFish engine, AgentSociety)

Simulated buyers, focus groups and social reactions for the research workspace (later phase). Separate HTTP services in engines/, never imported by the app

Nothing kept: each run lives in memory for 24 hours and its temp folder is deleted when it ends. Logs hold token counts, tenant and run ids only (no prompts or replies)

Open-source code we run ourselves, not a data provider: MIT, Apache 2.0, AGPL-3.0 (MiroFish engine, published in engines/mirofish), Apache 2.0 (agentsociety2 only; the commercial folder is never copied). See docs/engine-licenses.md. Engine names are never shown to businesses

Prompt-injection guard on all business and lead text sent to an engine; the LLM provider the engines call needs its own terms and data-processing review before live mode; simulated output must be labelled as AI simulation

Local only (decided 2026-12-04), mock model by default. Not live

Zep Cloud (MiroFish engine memory graph)

Builds the knowledge graph for the MiroFish engine's full social simulation

Whatever seed text is sent to it (would include business documents)

Not reviewed. Terms, data processing agreement, storage region and retention to read before any business data is sent

Privacy (it would hold business documents), deletion on request

Not used: the MiroFish engine service offers only the ontology step until ZEP_API_KEY is set. Local only, not live

Meta, Google Ads

Ads (research phase)

Campaign results

To confirm

Platform ad policies

Later

Shared foundation (2026-12-03, platform/integrations): contracts for data, outreach, calling and calendar; an adapter registry (`catalog.ts`); per-business OAuth tokens, encrypted and refreshed server-side; a signed, once-only webhook receiver per provider (`/api/webhooks/<provider>`); a normalised per-business store checked first; a lookup ledger. A new provider = one adapter registered in `catalog.ts` plus its entry in `terms.ts` and this register. No provider's status above changes until it passes the checklist below.

Rulebook check 2026-12-04 (every provider above, platform/tests/integrations/rulebook.test.ts and platform/tests/billing/stripe-outage.test.ts): each real adapter was run through a simulated outage (503 and 429) and retries, trips its own breaker, alerts the super admin once with the area businesses lose, and stops calling during the cool-down. Platform keys past their 90-day rotate-by date open a console incident.

### 7. Go-live checklist (every integration)
- ☐ Terms reviewed; caching and resale rights confirmed in writing
- ☐ Entry added to the integration register
- ☐ Adapter built behind the shared contract
- ☐ Data normalized; source and dates stored
- ☐ Cache-first logic added (if license allows)
- ☐ Retries, rate limits, timeouts and circuit breaker in place
- ☐ Keys in vault; least-privilege scope; rotation scheduled
- ☐ Opt-out, deletion and suppression list connected
- ☐ Call, text and email compliance rules applied where relevant
- ☐ Usage and credit tracking per tenant tested
- ☐ Tenant isolation and permission tests passing
- ☐ Monitoring and alerts live
- ☐ Super admin sign-off
