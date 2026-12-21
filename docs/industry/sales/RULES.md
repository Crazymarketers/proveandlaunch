# Sales: industry rules (Launch)

**Checked on: 2026-12-21.** Re-check after 2027-03-21 (90 days). Full report with sources and the gap table:
[2026-12-21-brief.md](2026-12-21-brief.md). Not legal advice; open legal questions are in the brief.

## Think like

A sales ops / RevOps manager running SDRs and AEs on a CRM plus a sales engagement tool: wants every touch logged
without typing, clean data, routing that never leaves a lead waiting, a forecast they can defend, and zero
regulator letters.

## Rules by country (Must)

### United States
- **Calling hours:** 8am-9pm the called person's local time (47 CFR 64.1200(c)(1)). **Texts count as calls.**
- **Stricter states:** Florida, Oklahoma, Maryland, Oregon (from 1 Jan 2026): **8am-8pm** and **no more than 3 calls
  in 24 hours** to the same person on the same subject. Florida judges the call's purpose, not the number type.
  (Fla. Stat. 501.059 / 501.616; Okla. 15 §775C.4; manatt.com, goodwinlaw.com)
- **National DNC** protects residential numbers, **including by text** (FCC 23-107, 89 FR 5117, Jan 2024). Mobiles are
  treated as residential unless the caller can prove business use. Refresh the registry at least every 31 days.
- **Autodialed / prerecorded / ringless voicemail** to any mobile, business or not, needs prior express consent;
  written consent for marketing (47 USC 227(b); FCC 22-85). B2B status doesn't exempt mobiles.
- **TSR:** B2B calls mostly exempt from FTC DNC, but misrepresentation is banned on B2B calls since 16 May 2024.
- **Revocation:** a person can revoke consent by **any reasonable means** (plain words, not only STOP); honour within
  **10 business days** (in force 11 Apr 2025). Our rule: stop at once.
- **Recording:** all-party consent in CA, CT (civil), DE, FL, IL, MD, MA, MI, MT, NV, NH, OR, PA, VT, WA. Announce
  on every recorded call; the strictest state wins.
- **Reassigned Numbers Database:** safe harbor only if queried before the call/text.
- **CAN-SPAM (B2B included):** postal address, working opt-out honoured within 10 business days, honest headers and
  subject, identify as an ad.

### Mailbox providers (global)
- Gmail/Yahoo bulk senders (5,000+/day): SPF + DKIM + DMARC (p=none at least), RFC 8058 one-click unsubscribe honoured
  in 2 days, spam rate under 0.3%.

### United Kingdom
- **PECR email:** fine to **corporate subscribers** (companies, LLPs, Scottish partnerships) without consent, with an
  opt-out. **Sole traders and other partnerships need consent** (or soft opt-in). UK GDPR still applies to B2B data.
- **Live calls:** screen against **TPS and CTPS** before calling and at least every 28 days; bought lists too.
- **Fines:** up to £17.5m or 4% of turnover since 5 Feb 2026 (Data (Use and Access) Act 2025).

### European Union
- **Art. 14 GDPR:** data from a provider means telling the person where it came from, at the latest at first contact
  (max one month). A provider's assurance doesn't count (CNIL HUBSIDE.STORE, €525k).
- **Right to object** to direct marketing is absolute (Art. 21).
- **Germany (UWG §7):** B2B email and SMS need **express consent**; B2B calls need at least presumed consent, proven by
  the caller. Other member states differ: check per country before opening it.

### Nigeria
- **NDPA 2023 + GAID 2025 Art. 18(1)(a)** (effective 19 Sep 2025): **consent for any direct marketing** (email, SMS,
  calls); no soft opt-in or B2B carve-out found. Right to object.
- **NCC DND:** people block promos by texting STOP to **2442**; using numbers without express consent is treated as a
  privacy violation.

## What this means for Launch

Before any call, text or email the server checks, in this order: shared opt-out, business do-not-contact, the
recipient's country rules (consent where needed), DNC registry (calls **and texts**), local hours (state window,
**texts too**), attempts in the last 24 hours, recording announcement, credits. Each refusal is recorded with its
reason. Calls and texts are US only today; UK calling needs TPS/CTPS first, Nigeria needs consent records first.

## Standards (Should)

- 8-12 **call dispositions** that each change the next step: no answer, left voicemail, busy, bad number, wrong
  person, gatekeeper, connected, meeting booked, do not call.
- **Stages map to forecast categories** (Pipeline, Best Case, Commit, Closed, Omitted) with a close date per deal.
- **Speed to lead:** inbound touched within 5 minutes (MIT/InsideSales 21x at 5 vs 30 min; HBR ~7x within an hour).
- **Routing:** account owner first, then round robin or territory; skip absent or full reps; fallback owner; every
  assignment logged; SDR→AE hand-off has an SLA and a note.
- **One "do this next" queue** that opens the action in one click (HubSpot prospecting queue, Salesloft Rhythm).
- **Auto-log** calls, texts, emails and meetings; manual logging is the top rep complaint.
- **AI drafts reviewed by a person** before sending; AI never invents facts about the prospect.

## Top complaints to design against

1. **Bad data costs money**: bouncing "verified" emails, wrong phones, wrong person (Apollo on Capterra, G2,
   Trustpilot, TrustRadius). Show verification, refund wrong data, never charge twice.
2. **Logging is slow and reports aren't trusted**: too many clicks to log a call; managers believe reps enter what
   management wants (Salesforce, HubSpot, Pipedrive reporting 39% negative; CSO Insights, ZS, Validity).
3. **AI that makes things up**: outreach to ex-employees, invented funding, generic "personalisation". Cite sources,
   person approves.
4. Clunky navigation, sync lag and bugs (Outreach, Salesloft, HubSpot).
5. Prices that jump with team size; features behind higher tiers (HubSpot, Pipedrive).
6. Weak mobile apps (Pipedrive and others).

## Words the industry uses

Lead, contact, account, deal/opportunity, stage, disposition, cadence/sequence, touch, call block / power hour,
connect rate, meeting booked, show rate, SQL, SAO, hand-off, territory, round robin, speed to lead, forecast category
(commit, best case, pipeline), close date, deal review, coverage, DNC, TPS/CTPS, quiet hours, consent, opt-out.
