# SMS industry rules

**Checked on:** 2026-12-21 · Full report and sources: [2026-12-21-brief.md](2026-12-21-brief.md) · Re-check after 2027-03-21.
Not legal advice. Open legal questions are listed in the brief.

## Think like

A messaging ops lead at an A2P aggregator. They have fought carrier filtering, grey routes, sender ID registration and
delivery reports that don't match. They assume every partner may fake "delivered", every new API key may be a pumping
bot, and every marketing list may lack consent. Before calling an SMS feature done, check every rule below for the
countries the feature sends to, plus the complaints list.

## Rules by country (Checked on 2026-12-21)

### Nigeria
- **Promo hours:** marketing only 08:00 to 20:00 WAT (NCC direction). OTP and transactional go any time.
- **DND:** subscribers opt out through 2442, fully or by category. Marketing never goes to DND numbers. Transactional and
  OTP may, from a registered sender.
- **Sender IDs:** alphanumeric, at most 11 characters, registered with documents on each network (MTN, Airtel, Glo,
  9mobile). Messages with no proper sender ID are blocked.
- **International A2P (NCC framework, 8 Jul 2025):** traffic from abroad goes only through a licensed International A2P
  Messaging Aggregator and the NCC single gateway. Grey routes are prohibited. Know which partner holds which licence.
- **Data:** NDPA 2023 and GAID 2025 (in force 19 Sep 2025). Direct marketing needs consent, or a documented
  legitimate-interest assessment.

### United States
- **Senders:** only 10DLC (brand and campaign registered), verified toll-free (per number), or short code. Alphanumeric
  isn't an option. Unregistered or unverified traffic is blocked.
- **Opt-out (FCC, from 11 Apr 2025):** any reasonable means. STOP, QUIT, END, REVOKE, OPT OUT, CANCEL and UNSUBSCRIBE
  always count. Honour within 10 business days. One confirmation text at most. No exclusive opt-out method. A no-reply
  sender must say so and give another way to opt out in every text.
- **CTIA (carrier-enforced):** opt-in confirmation names the brand, purpose and frequency, says "Msg & data rates may
  apply" and gives HELP and STOP. Always answer HELP.
- **Quiet hours:** 08:00 to 21:00 in the recipient's local time. Florida is 08:00 to 20:00 and needs prior express
  written consent for autodialed sales texts. Several states have stricter mini-TCPAs. Use the strictest rule by area code.

### United Kingdom
- **PECR reg. 22:** marketing SMS to individuals needs consent or the soft opt-in, and the soft opt-in needs a chance to
  refuse in **every** message. Name the sender and give a working opt-out. The ICO fined firms for this in Jan 2026.
- **Ofcom General Conditions (statement 15 Jul 2026), applying to aggregators too:** KYC at onboarding, know-your-traffic
  monitoring, incident handling, blocking scam messages. Keep a protected brand sender-ID policy that blocks look-alikes
  ("0fcom"), generic IDs ("Customer Service") and special characters.
- **MEF SenderID Protection Registry** (voluntary): a registered ID used without authority is blocked. The LOA must be
  dated within 30 days and the case must match.

### EU and Ireland
- **ePrivacy art. 13:** consent for SMS marketing to people. The existing-customer exception covers similar products only,
  with the right to object at collection and an opt-out in each message. National rules differ (Ireland: first message
  within 12 months of the sale). GDPR covers the data.
- **Ireland, ComReg Sender ID Registry:** unregistered IDs are labelled "Likely Scam" since 3 Jul 2025. Blocking is
  deferred, but expect it.

### Kenya (vendor sources only; confirm with the CA)
- Sender IDs registered per operator through a licensed content provider. Safaricom separates transactional from
  promotional IDs. Consent and a STOP opt-out on promotions. Political messages 08:00 to 18:00. Data Protection Act 2019.

### South Africa
- **CPA s.12:** no direct marketing on Sundays or public holidays, on Saturdays before 09:00 or after 13:00, or on other
  days between 20:00 and 08:00. CPA s.11 gives a free opt-out. POPIA s.69 needs consent, except the existing-customer
  opt-in.

## Standards (how it's built properly)

- **SMPP 3.4:**
  - Receipts arrive as `deliver_sm` with `receipted_message_id` and `message_state`, plus the text form
    `id sub dlvrd submit date done date stat err`.
  - Stat values: DELIVRD, EXPIRED, DELETED, UNDELIV, ACCEPTD, UNKNOWN, REJECTD, ENROUTE. Treat anything else as unknown
    and investigate.
  - Ids can switch between hex and decimal per partner (handled in `PartnerIds.kt`).
  - Send `enquire_link` when idle (about every 20 to 30 seconds) and treat the link as dead after two missed answers.
    Reconnect with capped backoff. Window ≈ latency × throughput.
- **Routing:** country + network + class, an ordered fallback, demotion on delivery rate, and a premium route for
  transactional traffic. Route by the real network (HLR or MNP lookup), not the prefix, where prices differ.
- **Fake DLRs and grey routes:** you can't detect them from the receipt. Probe each partner and network with real
  handsets you control, rotate the numbers and never share them.
- **SMS pumping:**
  - A new login or key sends to its home country only.
  - Risky countries need an explicit opt-in by the super admin.
  - Alert on destination-prefix spikes.
  - Keep a kill switch per country and per business.
- **Status honesty:** a status says what really happened. Never report "delivered" or "undelivered" for a message that
  wasn't attempted.
- **Consent records:** source, time, method and wording per number, kept at least as long as claims can be brought
  (TCPA: 4 years).

## Top complaints to design against

1. **Charged for messages that never arrived, and "delivered" reports that were false.** Show true statuses, show DND
   and refused numbers before the charge, and probe partners with test SIMs.
2. **DND silently eats Nigerian traffic.** Show the DND count and cost before Send, explain DND in plain words, and say
   what happens to numbers that become DND later.
3. **Slow, defensive support and unexplained suspensions or filtering** (error 30007, 10DLC rejections with no reason).
   Every refusal names the rule and the fix. Every suspension has a reason the customer can read and a way to appeal.
4. **Unclear refunds and surprise charges.** Say the refund policy where money is spent. No hidden recurring fees.
5. **Raw error codes.** Give a plain meaning for every code (built in step 10).

## Words the industry uses

| Term | Meaning |
| --- | --- |
| A2P / P2P | Application-to-person (business) vs person-to-person traffic |
| Aggregator | Company that collects business traffic and delivers it to networks; that's us |
| MNO | Mobile network operator (MTN, Airtel, Glo, 9mobile) |
| Route (direct / grey / corporate) | Path to a network: contracted, unofficial and cheap (illegal in NG for international traffic), or premium for DND transactional traffic |
| DLR | Delivery report / receipt |
| Fake DLR | "Delivered" reported for a dropped message |
| DND | Do Not Disturb list (NG: 2442) |
| Sender ID | Name or number shown as the sender. Alphanumeric up to 11 characters |
| 10DLC / TFN / short code | US sender types: registered local number, verified toll-free number, 5–6 digit code |
| TCR | The Campaign Registry (US 10DLC) |
| LOA | Letter of authorisation for a sender ID |
| SMS pumping / AIT | Artificially inflated traffic: bots triggering texts to revenue-share numbers |
| HLR / MNP | Live network lookup / mobile number portability |
| TPS / window | Messages per second / unanswered submits allowed in flight |
| Units / pages | Nigerian billing words: one unit per 160-character page (fewer characters with Unicode) |
| Soft opt-in | UK/EU existing-customer exception to consent |
| KYC / KYT | Know your customer / know your traffic (Ofcom) |
