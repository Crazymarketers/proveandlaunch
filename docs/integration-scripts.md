# MiroFish Integration Scripts

Dec 2, 2026 · Ajibola

Paste these into Claude Code, inside the MiroFish repo, one at a time and in order. Each script ends with the Integration Rulebook's go-live check, and the next script starts only after it passes.

## Integrations we need

Ten integrations, numbered by the script that builds each one (script 1 is the shared foundation). "Platform" means you connect it once as super admin. "Client" means each business connects its own account.

| # | Provider | Group | What it does in MiroFish | Connected by |
|---|---|---|---|---|
| 2 | Apollo | Data | Find companies and contacts, enrich emails and phones | Platform |
| 3 | Lusha | Data | Enrich contacts (phones, emails), second source behind Apollo | Platform |
| 4 | TheirStack | Data | Buying signals: hiring, tech stack, intent | Platform |
| 5 | Treg | Data | Extra enrichment, SEO, social and trend data | Platform |
| 6 | Saleshandy | Email outreach | Email sequences, open/click/reply tracking, unsubscribes | Client (own account) or platform |
| 7 | Telnyx | Calling | Built-in dialer: numbers, calls, recording, transcripts, texts. The low-cost option from our earlier calling research | Platform |
| 8 | RingCentral | Calling | For clients who already use RingCentral: click-to-call, call logs, recordings, transcripts | Client (own account) |
| 9 | Google and Microsoft calendar | Meetings | Book and sync sales meetings | Each user |
| 10 | Stripe | Billing | Plans, seats, credits, invoices | Platform |
| 11 | Resend | Platform email | Invites, password resets, alerts (not sales email) | Platform |

"Sales Andy" was taken to mean **Saleshandy**, the email outreach tool. Meta and Google Ads come later with the Ad model.

## Before you start

- [ ] Create a developer or API account for each provider, test or sandbox mode where offered
- [ ] Read each provider's API terms on storing and reusing data, and on reselling access to your clients. Record the answer in the Rulebook's provider register
- [ ] Ask Apollo and Lusha about a partner or reseller agreement, since your clients will use their data through MiroFish
- [ ] Put every key in Vercel environment variables (staging and production separately), never in code or chat
- [ ] Telnyx: buy one test number, then complete A2P 10DLC registration before sending any texts
- [ ] RingCentral: create a developer app (sandbox first) and note its client ID and redirect URL
- [ ] Make sure `docs/integration-rulebook.md` and `docs/master-build-agent.md` are in the repo

## Script 1: Integrations foundation

Build this once. Every provider plugs into it, so swapping or adding one never touches the rest of the app.

```
Read CLAUDE.md, docs/master-build-agent.md (Application rules) and docs/integration-rulebook.md.
Use superpowers:writing-plans first and show me the plan before coding.

Build the integrations module foundation:
1. Contracts (ports), one per capability:
   - DataProvider: findCompanies, findContacts, enrichContact, enrichCompany, getSignals
   - OutreachProvider: upsertProspect, addToSequence, pauseProspect, getActivity
   - CallingProvider: startCall, endCall, getRecording, getTranscript, sendText
   - CalendarProvider: listAvailability, createEvent, updateEvent
2. An adapter registry: each provider is one adapter that implements one or more contracts. The rest of the app only ever calls the contract.
3. Credentials: platform keys encrypted at rest and readable only server-side; client OAuth tokens (RingCentral, calendar, client Saleshandy) stored per tenant, encrypted, with refresh handling. Never sent to the browser.
4. Background jobs: every provider call runs through the job queue with retries, exponential backoff, per-provider rate limits and timeouts.
5. Circuit breaker per provider: after repeated failures, pause it, fall back to the next provider or cached data, and alert the super admin.
6. Webhook receiver: one endpoint per provider, signature verification, idempotency keys, and events published internally (call.completed, email.replied, prospect.unsubscribed).
7. Data store: normalise every provider record into our Company and Contact models with source, retrievedAt and lastVerifiedAt. Check our store first. Only store and reuse provider data where docs/integration-rulebook.md marks that provider as allowed.
8. Credit ledger: log every billable lookup per tenant (what, which provider, cost to us, credits charged).
9. Super admin Integrations screen: status, credit balance, last sync, recent errors, rotate key, enable/disable per provider.
10. A mock adapter for each contract so the app runs without real keys.

Write tests first: tenant isolation of tokens and data, circuit breaker, webhook signature checks, idempotency.
```

## Scripts 2–5: Data providers

Build Apollo first. Lusha, TheirStack and Treg reuse its pattern, so they go faster.

**Script 2: Apollo**

```
Build the Apollo adapter implementing DataProvider (findCompanies, findContacts, enrichContact, enrichCompany).
- Read Apollo's current API docs and map their fields into our Company and Contact models.
- Searches return previews; emails and phones are only revealed when the user confirms the credit cost shown in the UI.
- Every reveal goes through the credit ledger.
- Respect Apollo's rate limits; use the job queue and circuit breaker from Script 1.
- Add it to the super admin Integrations screen with status and credit balance.
- Test with sandbox or a small number of real lookups. Then run the Rulebook go-live checklist and report each item.
```

**Script 3: Lusha.** Same as Script 2, swapping in Lusha, plus:

```
Use Lusha as the second source: when Apollo has no email or phone for a contact, or Apollo's circuit is open, try Lusha. The user never sees which provider answered.
```

**Script 4: TheirStack.**

```
Build the TheirStack adapter implementing DataProvider.getSignals and findCompanies.
- Signals: hiring for specific roles, technologies used, new job postings.
- Let sales save a signal search (e.g. "companies in Texas hiring bookkeepers") and refresh it on a schedule as a background job.
- New matches create a notification and can be added to a list in one click.
- Then run the Rulebook go-live checklist.
```

**Script 5: Treg.**

```
Build the Treg adapter behind DataProvider for the enrichment and research data it offers (company and people enrichment, social and trend data). Use it as a fallback source and for extra fields Apollo and Lusha don't have. Log each call in the credit ledger, then run the Rulebook go-live checklist.
```

## Script 6: Saleshandy email outreach

Saleshandy has an open API (base URL `https://open-api.saleshandy.com/v1`, key sent in the `x-api-key` header) covering prospects, sequences, email accounts and analytics, plus webhooks for events. See [Saleshandy API docs](https://developer.saleshandy.com/).

```
Build the Saleshandy adapter implementing OutreachProvider.
- Each business connects its own Saleshandy API key in Company settings (encrypted, per tenant). Optionally the super admin can provide a platform account.
- From a lead or list in MiroFish: push prospects to Saleshandy and add them to a chosen sequence; pause or remove them.
- Register Saleshandy webhooks to our webhook receiver for: email sent, opened, link clicked, reply received, bounced, unsubscribed, outcome changed.
- Each event lands on the lead's timeline and publishes an internal event (email.replied, prospect.unsubscribed).
- Unsubscribed or bounced contacts are added to the tenant's suppression list and blocked from every future sequence, even ones started from MiroFish.
- Show the rep sending limits and the unsubscribe requirement before a sequence starts.
- If webhooks fail, fall back to polling activity on a schedule.
- Then run the Rulebook go-live checklist, including the email items (SPF, DKIM, DMARC, unsubscribe, sending limits).
```

## Scripts 7–8: Calling

Two calling options behind the same contract: Telnyx as MiroFish's own low-cost dialer, and RingCentral for clients who already pay for it. Calls from either land on the same lead timeline.

**Script 7: Telnyx built-in dialer**

```
Build the Telnyx adapter implementing CallingProvider.
- The super admin holds the Telnyx account; each business gets its own numbers, provisioned from the business settings and billed through the credit ledger.
- Click-to-call in the browser (WebRTC) from a lead or the pipeline.
- Play a recording-consent message at the start of every recorded call.
- Save recordings and transcripts; store recordings encrypted and per tenant.
- After each call, the AI assistant writes a summary and suggests an outcome tag; the rep confirms.
- Texting: only after A2P 10DLC registration; honour STOP on every message; block texting numbers on the suppression list.
- Respect the Do Not Call list and calling-hour limits by the lead's time zone.
- Webhooks: call.initiated, call.answered, call.completed, recording.saved, message.received.
- Then run the Rulebook go-live checklist, including the calling and texting items.
```

**Script 8: RingCentral**

```
Build the RingCentral adapter implementing CallingProvider for clients that already use RingCentral.
- Each user connects their own RingCentral account via OAuth from their settings (tokens encrypted per tenant and per user, auto-refresh).
- Click-to-call from MiroFish using RingCentral's call API, so the call rings on the rep's RingCentral phone or app.
- Subscribe to RingCentral webhooks for call events; pull call logs, recordings and transcripts where the client's plan includes them.
- Match each call to the lead by phone number and put it on the lead timeline with summary and outcome tag, same as Telnyx.
- Remind the business to turn on RingCentral's automatic recording announcement.
- Read RingCentral's current API docs and use the sandbox first.
- Then run the Rulebook go-live checklist.
```

## Scripts 9–11: Calendar, billing, platform email

**Script 9: Google and Microsoft calendar**

```
Build CalendarProvider adapters for Google Calendar and Microsoft 365.
- Each user connects their own calendar via OAuth (least-privilege scopes, tokens encrypted per user).
- Book a meeting from a lead: show the rep's free slots, create the event with a video link, invite the contact.
- Two-way sync: changes and cancellations update the lead timeline.
- Meetings feed the sales dashboard and the AI assistant's pre-call briefing.
- Then run the Rulebook go-live checklist.
```

**Script 10: Stripe billing**

```
Build Stripe billing (test mode first).
- Products: plans with seats, plus credit packs for data lookups, calls and texts.
- Stripe Checkout and the customer portal for owners; webhooks for subscription created, updated, payment failed, invoice paid.
- The credit ledger from Script 1 decides what each lookup, minute and text costs the client; usage shows on the owner's billing page and the super admin revenue view.
- Failed payment: grace period, then read-only mode, never data loss.
- Never store card details; Stripe handles them.
- Then run the Rulebook go-live checklist.
```

**Script 11: Resend platform email**

```
Use Resend only for platform email: invites, password resets, MFA codes, security alerts, billing receipts. Never for sales outreach.
- Verify the sending domain (SPF, DKIM, DMARC).
- Templates that match the MiroFish design and the minimal-copy tone.
- Log delivery events; alert the super admin on bounces or complaints.
```

## Final script: Go-live check

Run this after each integration, and once more for all of them together before launch.

```
Check the [provider name] integration against docs/integration-rulebook.md and the Application rules in docs/master-build-agent.md. For each checklist item, say pass or fail with evidence (a test, a file, a screenshot). Specifically confirm:
- the app only calls it through its contract, and turning it off doesn't break anything else
- keys and tokens are encrypted, server-side only, and isolated per tenant
- retries, rate limits, circuit breaker and fallback work (simulate an outage)
- webhooks verify signatures and ignore duplicates
- data storage and reuse match what the provider's terms allow, as recorded in the register
- consent, unsubscribe, STOP and Do Not Call rules are enforced where they apply
- every billable action is in the credit ledger
- errors show a clear message to the user and an alert to the super admin
Use superpowers:verification-before-completion. Fix every fail, then give me the final pass/fail table.
```

I'm not a lawyer. Have one confirm the consent, recording and data-reuse rules before you go live.
