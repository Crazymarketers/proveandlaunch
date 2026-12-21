# Voice and call centres: standing rules

Checked on: **2026-12-21**. Re-check after 2027-03-21, or sooner when FCC 25-75 (abandonment rules) or FCC 26-67
(revocation) changes. Full report, sources and gap table: `2026-12-21-brief.md`. Not legal advice.

**Think like:** a contact-centre director who has to show a regulator the abandonment rate for every campaign, and a
VoIP wholesale engineer who has paid a weekend toll-fraud bill. Both assume a call can go wrong, cost money or break a
law, and want the system to stop it before it connects.

Markets: Nigeria first, then the US and the UK. Every rule names its country. A rule with no country does not apply.

## Rules for any business that dials out through us

| Rule | US | UK | Nigeria |
| --- | --- | --- | --- |
| Abandoned calls | ≤3% of live-answered calls per campaign over 30 days (FCC 64.1200(a)(7), TSR). Deletion proposed in FCC 25-75, not final: keep it | ≤3% of live calls per campaign per 24 h (Ofcom persistent-misuse policy) | No rule found; apply the UK limit |
| "Abandoned" means | No agent within 2 s of the greeting | Call ended by the system after answer; industry code says 1 s | Use 2 s |
| Message when nobody is free | Recorded: seller's name, callback number, automated opt-out | Info message: who called and how to opt out | Identify the business (Consumer Code 2024) |
| Redial after an abandoned call | No rule | Not for 72 h unless an agent is guaranteed | Apply the UK rule |
| Minimum ring before giving up | 15 s or four rings | 15 s | Use 15 s |
| Calling hours | 8am–9pm in the person's local time; **FL, MD, OK 8am–8pm**; when the state is unsure, use the stricter window | No fixed hours in PECR; be reasonable | Unconfirmed for voice (SMS guide says 8am–8pm): use 8am–8pm |
| Frequency caps | FL, MD: 3 calls per 24 h to one person on one subject | None fixed | Reported 2 attempts a day (unconfirmed): use 2 |
| Do-not-call lists | National DNC copy ≤31 days old; company list | TPS and CTPS screened ≤28 days before the call, unless that person told this caller they don't object | Honour the person's call / do-not-call choice; 2442 DND (voice coverage unconfirmed) |
| Opt-out from consent | Any reasonable means, honoured within 10 business days (7 proposed); ours is immediate | Immediately | Immediately |
| Caller ID | Must show; the number must take a do-not-call request in business hours | Valid, dialable CLI the caller may use; never withheld on marketing calls | Identify the caller |
| Records | Telemarketing call records kept **5 years** (TSR 310.5, 2024) | Keep the abandonment evidence per campaign | Keep the consent and opt-out evidence |
| Predictive dialing | Off by default; never on without the abandonment counter and the message | Same | Same |
| Answering-machine detection | Off; its silences count as abandonment | Same | Same |

## Recording

- **US:** all-party consent states (CA, CT phone, DE, FL, IL, MD, MA, MI, MT, NV, NH, OR, PA, VT, WA). California law
  applies to calls *into* California. So the announcement plays on **every** recorded call; no switch turns it off.
- **UK:** recording allowed for business purposes (IPA 2016 + 2018 Regulations); tell callers (UK GDPR transparency).
- **Nigeria:** NDPA 2023 and GAID 2025: lawful basis, notice, retention, DPIA for systematic monitoring.
- **Card data (all countries, PCI DSS):** never in a recording. DTMF masking is the control; manual pause-and-resume is
  a fallback that leaves the agent desktop in scope.
- Whisper audio is in the recording when the call is recorded.

## Rules for us as the provider

| Rule | Country |
| --- | --- |
| Robocall Mitigation Database filing and Form 499-A before carrying US traffic as a provider | US |
| Since 18 Sep 2025: sign STIR/SHAKEN with **our own** SPC token and certificate; a third party may sign only if we decide every attestation | US |
| Customers present only numbers they own or have verified | US, UK, Nigeria |
| Every call carries a valid dialable network number; block invalid CLI; block calls from abroad spoofing UK landlines (since 29 Jan 2025); withhold unverified UK mobile CLI from abroad from 15 Jul 2027 | UK (GC C6, Ofcom CLI guidance) |
| 911 dialled directly, front-desk notified, dispatchable location sent, for every seat we sell (Kari's Law, RAY BAUM'S) | US |
| 999/112 free, uninterrupted, with caller location for fixed-location VoIP (GC A3; Ofcom fines for missing location) | UK |
| 112 free from every network | Nigeria |
| Emergency calls bypass balance, country, premium and spend checks | All |
| Voice needs its own NCC licence; the SMS licence does not cover voice; interconnect debts can lead to disconnection | Nigeria |
| Wangiri numbers may be blocked with reasonable analytics (FCC safe harbor) | US |
| Losing provider keeps a number working until a failed port succeeds | UK |

## Standards (how practitioners build it)

- **KPIs, defined once:** service level (% answered within N s, default 80/20, set per queue), ASA, abandonment
  (abandoned ÷ offered, excluding hang-ups under 5 s), AHT (talk + hold + wrap-up), occupancy (keep under ~85%),
  schedule adherence, FCR (no repeat contact from the same caller within 7 days).
- **Staffing:** forecast per 15 or 30 minutes; Erlang C; then divide by (1 − shrinkage), typically 30–40%.
- **QA:** 4–8 scored calls per agent per month, random for the score, targeted for coaching; monthly calibration,
  with scorers within 5 points of each other.
- **Supervisors:** listen, whisper and barge on their own team only; never on a peer supervisor; one barge per call;
  monitoring ends when the call leaves the team; every start and stop audited.
- **Route quality:** ASR, NER, ACD, PDD (p50 and p95), MOS, each against that trunk's own baseline for the prefix.
  ASR alone misleads. Many answered calls of 6 s or less can mean false answer supervision.
- **Fraud controls per customer:** allowed countries, premium/satellite blocked, maximum per-minute rate, daily spend
  cap, channels and calls per second, long random SIP passwords plus IP allow-lists, alerts on new countries at night,
  short-call bursts and sequential dialing. Pause the account; don't only alert. Attacks peak on weekends.
- **Number reputation:** attestation does not stop "Spam Likely". Watch answer rate and short-call rate per number,
  register numbers with the Free Caller Registry, keep volume per number modest. Never rotate numbers to dodge labels.

## Complaints to design against

1. **Dropped calls and bad audio** (6 sources: Five9, Aircall, JustCall, CloudTalk, 3CX, RingCentral). Measure audio
   quality per trunk and per agent, fail over within the call, and write the call record from the network so a dropped
   browser never loses it.
2. **Hidden fees and surprise charges** (4 sources: Dialpad, Aircall, JustCall). Show every per-minute, per-number,
   per-seat and regulatory fee before the purchase; no paid add-ons hidden behind features.
3. **Slow, confusing UI and weak reporting** (7 sources: Five9 "slow loading", "inadequate reporting", "learning curve";
   3CX and RingCX admin). Keep the agent desk fast, put every routing setting for a number in one place, and give one
   answer to "why didn't this call connect".

Also: numbers marked as spam with no visibility; recordings missing; wrap-up timers that misbehave; toll-fraud bills.

## Words the industry uses

| Word | Meaning | Our plain word (business screens) |
| --- | --- | --- |
| Disposition / wrap-up code | Outcome picked after a call | Outcome tag |
| ACW / wrap-up | Time after a call to finish notes | Wrap-up |
| Abandoned call | Caller hangs up in the queue (inbound), or the dialer reaches a person with no agent (outbound) | Abandoned |
| Silent call | Abandoned outbound call where the person hears nothing | (never allowed) |
| Preview / progressive / predictive | Agent-first / one call per free agent / overdialing | Same words |
| AMD | Answering-machine detection | (off) |
| ASR, NER, ACD, PDD, MOS | Answer rate, network success, average call length, delay to ring, sound score | Answered, delay to ring, avg call, sound score (console only) |
| LCR | Least-cost routing | Routes (console only) |
| CLI / caller ID | The number shown to the person called | Caller ID |
| Attestation A/B/C | STIR/SHAKEN trust level | (console only) |
| IRSF / toll fraud / wangiri | Calls pumped to premium ranges / hacked accounts / one-ring callback scams | Fraud (console only) |
| Shrinkage, adherence, occupancy | Paid time off the phones / on schedule / busy share of logged-in time | Same words in Staffing |
| Service level | % answered within N seconds | "Answered in 20 s" |
