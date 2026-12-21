# Marketing: industry rules

Checked on: **2026-12-21**. Re-check after 2027-03-21. Full report and sources:
[2026-12-21-brief.md](2026-12-21-brief.md). Not legal advice; open legal questions are listed in the brief.

## Think like

A head of lifecycle marketing who owns deliverability, consent and campaign approvals. She has had a domain sent to
spam by one bought list, has waited a week for an approval, and has been asked by finance what a campaign earned and
could not answer. She trusts nothing a tool calls a "winner" without numbers.

## Rules (country, checked 2026-12-21)

### Email and SMS marketing

| Rule | Where |
| --- | --- |
| Commercial email: true headers and subject, says it is an ad, **physical postal address**, clear free opt-out, opt-out honoured within **10 business days**, link works **30 days** after send; B2B included; the business stays liable when someone else sends | US (CAN-SPAM, FTC) |
| Consent before email or SMS marketing, except **soft opt-in**: details you collected yourself in a sale or negotiation, your own similar products, opt-out offered at collection **and in every message**. Never bought or third-party lists | UK (PECR reg. 22, ICO) |
| Every marketing email or text names the sender and gives a **valid opt-out address** | UK (PECR reg. 23) |
| PECR fines up to the higher of **£17.5m or 4%** of global turnover (from 5 Feb 2026) | UK (DUAA 2025) |
| Consent before email marketing; existing-customer exception for own similar products with free objection at collection and each message; a free account can count as a sale (CJEU C-654/23, Nov 2025); member states differ | EU (ePrivacy art. 13) |
| Objection to direct marketing stops it at once, any time; withdrawing consent is as easy as giving it | EU, UK (GDPR arts. 7(3), 21) |
| Right to object to direct marketing at any time (s. 36(3)); consent for direct marketing (GAID 2025 art. 18); courts award damages for marketing after objection | Nigeria (NDPA 2023, GAID) |

### Mailbox providers (apply to anyone emailing their users)

| Rule | Who |
| --- | --- |
| Over 5,000 a day: SPF and DKIM, DMARC `p=none` or stricter, From aligned, RFC 8058 one-click plus a visible link, unsubscribe processed within **2 days**, spam rate **under 0.1%**, never **0.3%** | Gmail, Yahoo |
| Over 5,000 a day: SPF, DKIM and DMARC or Junk (since 5 May 2025), then reject `550 5.7.515` | Outlook.com |
| One-click: `List-Unsubscribe` with one https URI, `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, DKIM covers both, POST has no cookies or auth | RFC 8058 |

### Ads and claims

| Rule | Where |
| --- | --- |
| No fake or AI-generated reviews or testimonials presented as real people's experience; civil penalties per violation | US (FTC rule, 2024) |
| Ads obviously identifiable as ads; brand liable with the influencer; claims substantiated | UK (CAP Code, ASA) |
| Political, electoral and social-issue ads not served by Meta or Google in the EU since Oct 2025 (TTPA) | EU |
| Declare Meta special ad category (housing, employment, financial products, politics) or `NONE`; restricted targeting | Meta, US first |
| Adverts, **including social and digital**, need ARCON pre-exposure vetting; fines from ₦500,000 per party, criminal liability | Nigeria (ARCON Act 2022) |
| Google Ads can spend 2x the daily budget on a day, about 30.4x daily a month | Google Ads |

## Our rules that follow from these

1. Words from simulated personas are never shown as a real customer's words in an ad or message, and are labelled as AI.
2. No marketing email leaves without: aligned SPF/DKIM/DMARC, postal address, one-click unsubscribe, unsubscribe
   applied within 2 days, the shared opt-out list checked at send time.
3. Each contact keeps its lawful basis per channel (consent or soft opt-in), source, time, wording and country. Imported
   lists can't use soft opt-in.
4. Sending pauses on its own at a 0.3% complaint rate and warns at 0.1%, with a plain-word reason and how to recover.
5. A Nigerian ad launch records its ARCON approval reference. An EU political or social-issue ad is refused.
6. Every launch carries a tracked link from our builder: lowercase, fixed source and medium lists, a `utm_id`.
7. Pricing never charges for contacts a business can't email.
8. Where these conflict with an owner decision (S-159 opt-out line optional; S-065 no SMS approval), the brief lists it
   as an open question; follow the owner's decision until it is changed, and never for UK recipients without counsel.

## Standards and practice

- **Brief first**: objective, KPI, audience, key message, mandatories, channel, dates, budget, approver.
- **Approvals**: one named decider, a due date, visible age, reminders; nobody approves their own work.
- **Budget pacing**: % spent / % of period elapsed; act under 0.9 or over 1.1.
- **Attribution**: sourced and influenced revenue per campaign, shown as totals.
- **A/B tests**: no winner without a minimum sample; prefer holdouts for small lists.
- **Deliverability**: warm new domains slowly, watch Postmaster Tools, suppress bounces, complaints and long-inactive
  contacts, never send to bought lists.

## Complaints to design against

1. **Bills that jump with contact count**, including unsubscribed and bot contacts (Mailchimp, Klaviyo, HubSpot).
2. **Reports that don't reach revenue**; hours spent pulling numbers from many tools (HubSpot, Marketo, surveys).
3. **Approval bottlenecks**: too many reviewers and rounds, no decider, approvals paywalled (HubSpot Enterprise).
4. **Surprise suspensions** after importing a list, with vague reasons (Brevo, ActiveCampaign).
5. **Confusing navigation** and dated screens (Marketo, HubSpot); 20+ tools per team.

## Words the industry uses

Campaign (one-off send) · Flow / Automation (triggered series) · Audience, list, segment · Suppression list ·
Soft opt-in · Double (confirmed) opt-in · Lawful basis · Sender / instigator (PECR) · Deliverability, inbox placement ·
Spam (complaint) rate · Hard / soft bounce · SPF, DKIM, DMARC, alignment · One-click unsubscribe · Warm-up ·
Brief · Mandatories · Approver · Pacing · Sourced / influenced revenue · Attribution model · Holdout · UTM ·
Special ad category · Vetting (ARCON).
