# Voice network and call center blueprint (version 2)

Status: **proposal, waiting for the owner's OK.** No build code is written until this is approved.
Date: 20 December 2026. Version 1 (approved 15:29 UTC) used resold carriers such as SignalWire and started in the US.
At 15:30 UTC the owner changed the goal: **we are the provider.** We connect straight to telcos in each country, sell
voice to other businesses the way Twilio does, and run our own call center product on top. This version replaces v1.
Screens: `/mnt/project-files/call-center/screens/` and the clickable walkthrough.

## 1. The answer in one paragraph

We build our own voice network from open-source parts that real carriers use. It has a SIP edge that talks to telcos
and to customers, media servers that run menus, queues, recordings and conferences, a real-time rating engine that
stops a call before it costs more than the customer has, and our own API. On one side it connects to **telcos and
wholesale carriers** country by country (direct where we hold the licence and the interconnect contract, through a
licensed local partner where we don't yet). On the other side, **customers connect to us**: businesses on our call
center app, developers on our Voice API, and phone systems on our SIP trunks. We buy minutes at carrier prices and sell
them with our margin, exactly like the SMS gateway does for texts.

## 2. Being honest about "direct to every telco"

The software is the easy half. In every country, a direct connection to MTN, Airtel, AT&T or Vodafone also needs
paperwork that only you can sign:

| Country type | What you need to connect directly | What we do until then |
| --- | --- | --- |
| Nigeria | A voice licence from the NCC (the SMS licence does not cover voice). Likely routes: Interconnect Exchange, International Gateway, or Unified Access. Then an interconnect agreement with each network (MTN, Airtel, Glo, 9mobile), or one clearing-house deal that reaches all of them. Local termination is regulated (about ₦3.90 a minute to established networks, under review in 2026). | Terminate through a licensed Nigerian interconnect partner over SIP. Our router treats it as just another trunk. |
| United States | Register as a voice provider with the FCC (Form 499, Robocall Mitigation Database), get our own STIR/SHAKEN certificate (since 18 Sep 2025 you can't use someone else's), and E911 for numbers we give out. Small providers don't interconnect with AT&T or Verizon one by one: they buy from carrier-level wholesalers (Bandwidth, Sinch/Inteliquent, Lumen, Peerless). That is still "carrier price", not Twilio's retail price. | Use one carrier-level wholesaler for US termination and numbers. |
| Other countries | Each has its own licence, numbering rules, lawful-intercept and data-retention duties, and emergency-call rules. | Wholesale A–Z carriers (for example BICS, Tata, iBasis, IDT) reach almost every country at wholesale rates while we sign direct deals where volume justifies it. |

So the network is built to hold **any number of trunks per country, of three kinds**: direct telco, licensed local
partner, and wholesale A–Z carrier. The router picks the cheapest one that meets quality for each call, and moves to the
next on failure. As you sign more direct deals, you add them in the console; nothing in the code changes. Telnyx stays
connected as one trunk (it is a licensed carrier with its own network) so calls work from day one while contracts are
signed. Twilio and SignalWire are not used.

**Legal check needed before traffic flows in each country.** I'll write a per-country checklist, but a telecom lawyer
in each country must confirm the licence route.

## 3. The layers, and the open-source part for each

Everything below runs as separate services beside the app (like the research engines and the SMS gateway), so their
open-source licences don't touch our own code. Versions are pinned and licences recorded in `docs/engine-licenses.md`.

| Layer | What it does | Open source we use | Licence |
| --- | --- | --- | --- |
| 1. SIP edge (session border controller) | Front door for every telco trunk and every customer: checks who is calling (password or fixed IP), hides our network, blocks scanners and floods, picks the route, signs and checks caller ID (STIR/SHAKEN) | **Kamailio** (used by large carriers and CPaaS platforms), with its dispatcher, routing and stirshaken modules | GPL-2.0 |
| 2. Media relay | Carries the audio, crosses firewalls, encrypts for browsers (SRTP/DTLS), converts codecs (G.711, G.729, Opus), forks audio for recording | **rtpengine** | GPL-3.0 |
| 3. Call apps | Phone menus, queues, hold music, recordings, conferences with listen / whisper / join, text-to-speech, speech recognition hooks | **FreeSWITCH** media servers | MPL-1.1 |
| 4. Programmable voice API | Twilio-style API: customers get webhooks on each call and answer with simple JSON steps (say, play, gather, dial, queue, record, conference). Our call center app uses the same API | **jambonz** (made for building your own CPaaS; uses drachtio, rtpengine and FreeSWITCH inside), or our own API driving FreeSWITCH directly (decision below) | MIT |
| 5. Rating and prepaid balance | Prices every call by destination prefix from rate decks, checks balance before connecting, cuts the call when credit runs out, rates call records | **CGRateS** real-time rating, feeding our one credit ledger | GPL-3.0 |
| 6. Routing (least cost and quality) | Per prefix: ordered trunks by cost, answer rate and delay; fail-over; per-customer route plans | Our routing tables in Postgres, loaded by Kamailio | ours |
| 7. Numbers | Inventory of numbers per country and supplier, assignment to customers, porting in and out, emergency address where needed | Our tables and screens | ours |
| 8. Browser phone | Agents call from the browser | WebRTC through Kamailio + rtpengine (or jambonz) with the **SIP.js** library in the page | MIT |
| 9. Watching quality | Records SIP signalling for troubleshooting; answer rate, delay, call length, sound score per trunk | **Homer** (run unmodified) and **Prometheus + Grafana** | AGPL-3.0, Apache-2.0 |
| 10. Fraud | Toll fraud is the biggest money risk for a voice provider: international premium numbers, hacked customer SIP accounts, SIM-box fraud, caller ID spoofing | Kamailio limits (pike, per-account call and spend limits), APIBAN scanner block lists, our rules on countries and prefixes, CGRateS spend caps | GPL-2.0 / ours |
| 11. The app | Super admin console, owner call center, staff call desk, customer self-service, billing | Our Next.js app on Cloudflare (no audio passes through it) | ours |

### Decision: how much of the call layer we write ourselves

- **A. jambonz for the programmable layer (recommended).** It already does Twilio-style webhooks and JSON steps,
  multi-tenant accounts, SIP trunks, WebRTC and speech, on FreeSWITCH. MIT licence, so we can change it freely. We put
  Kamailio in front for carrier trunks and fraud control. Fastest route to "people connect to us like Twilio".
- **B. Kamailio + FreeSWITCH + our own API.** Most control, the standard carrier stack, but months more work to reach
  what jambonz gives on day one.

## 4. Where it runs

Audio can't run on Cloudflare Workers; it needs servers with fixed addresses, close to the telcos.

- **Points of presence (PoPs):** start with **Lagos** (a data centre where Nigerian networks and partners are present)
  and **one in Europe or the US East coast** for international wholesale carriers. Each PoP has 2 edge servers and 2
  media servers for fail-over. Some telcos require a physical cross-connect in their data centre; others accept SIP
  over the internet or a VPN.
- **Rough cost to start:** about $400–900 a month for two PoPs on cloud servers, before minutes. Colocation and
  cross-connects come later when a telco asks for them.
- The app stays on Cloudflare and talks to the network over a signed, private API. Postgres (Supabase) stays the
  record for customers, numbers, routes, prices and call records.

## 5. Who connects to us, and how

| Customer type | How they connect | What they see |
| --- | --- | --- |
| A business on our platform | Our call center app (sections 7–8) | Call center in their menu; never a carrier name |
| A developer building their own app | Voice API: REST plus webhooks, JSON steps, a browser phone SDK, API keys | Developers page: keys, webhooks, logs, numbers, usage |
| A business with its own phone system or dialer | SIP trunk: login and password or fixed IPs, numbers pointed at their system, calls out at our rates | SIP trunks page: credentials, allowed IPs, channels, countries |
| A reseller (later) | Sub-accounts with their own prices | Phase 2, as with SMS |

Every customer has: a prepaid balance in credits (one ledger for SMS and voice), channel limits (calls at once),
countries allowed (home country only until checked), a daily spend cap, and their own price list (the default sell
price list or a custom one the super admin sets).

## 6. How a call flows through our network

**Outbound** (customer to the world): the customer's app, SIP trunk or our call desk sends the call → Kamailio checks
who they are, their channels, country rules and fraud rules → CGRateS checks the balance and sets the longest the call
may last → our routing picks the best trunk for the number's prefix → contact rules for the destination country
(do-not-call, calling hours, consent) where the customer uses our dialer → the telco rings the person → audio flows
through rtpengine → on hang-up the call record is rated and charged. If a trunk fails or answers too slowly, the next
trunk is tried within the same call.

**Inbound** (the world to a customer): the telco sends a call to one of our numbers → Kamailio finds who owns it →
it goes to that customer's webhook (Voice API), SIP trunk, or our call center app (menu, queue, agent) → charged per
minute and per number per month.

## 7. The call center app on top (from v1, unchanged)

All of v1's call center stays: phone menus, queues with skills and priority, the router that picks the free person with
the right skill, callbacks, voicemail, the agent call desk with the caller's record popping up, wrap-up and outcome
tags, supervisors listening, whispering and joining (on their own team, audited), preview and progressive dialer
(predictive later, off by default), live wallboard, reports, call records, staffing plan, and the five states on every
screen. It is simply **customer number one** of our own network.

## 8. Roles

| Layer | Who | What they get |
| --- | --- | --- |
| Super admin | Platform staff | Console → **Voice network**: trunks to telcos and carriers, rate decks, routes, numbers inventory, customers and their limits, fraud controls, live traffic and quality, money |
| Owner | Business owner (and co-admin for sales) | **Call center** (numbers, menus, queues, agents, dialer, wallboard, reports, staffing, settings) and **Developers** (API keys, SIP trunks, webhooks, usage) |
| Supervisor | Sales manager (and owner, co-admin for sales) | Wallboard with listen, whisper, join for their team |
| Agent | Sales, sales manager, front desk, with the owner's **Calls** service on (PR 108) | Call desk; front desk takes incoming calls only |

Permissions, all checked on the server: `calls.answer`, `calls.make`, `calls.supervise`, `callcenter.manage`,
`callcenter.reports`, `voice.developer` (keys and trunks), and `platform.voice.manage` in the console.

## 9. Data

- New schema `voice` (the network, owned by the voice module): `trunks` (each telco or carrier: kind, country, SIP
  hosts, IPs, codecs, capacity, status), `rate_decks` and `rates` (buy price per prefix per trunk, with dates),
  `routes` (per prefix: ordered trunks), `price_lists` and `prices` (our sell price per prefix), `numbers` (inventory:
  country, supplier trunk, status, customer), `customer_trunks` (SIP logins and IPs, hashed passwords), `api_keys`
  (hashed), `limits`, `cdr` (one record per call leg: times, trunk, prefix, buy, sell, result codes).
- New schema `callcenter` for the app on top (menus, queues, skills, agent states, callbacks, campaigns, forecasts,
  shifts), as in v1.
- Tenant tables have `tenant_id` with forced row-level security; platform tables (trunks, rate decks, routes) are
  readable by the console only. Both schemas are added to backups and the RLS and module-boundary tests. Migrations
  start at **0092**. Call records are big: kept 90 days in Postgres, then archived monthly to the private R2 bucket
  (same as SMS), kept 2 years.

## 10. Security and compliance

- Fraud first: new customers can call only their home country; premium and high-cost prefixes blocked by default;
  per-customer channels, calls-per-second and daily spend caps; alerts and automatic pause on spikes; SIP passwords
  long and random, IP lists encouraged; scanner IPs blocked at the edge.
- Encryption: TLS for SIP and SRTP for audio wherever the other side supports it; always for browsers.
- Caller ID: customers can only send numbers they own or have verified. STIR/SHAKEN signing once the US filings are done.
- Recording: announcement before recording; two-party-consent places always announce; recordings encrypted per business.
- Per country: lawful-intercept and data-retention duties and emergency calls are part of each country's go-live checklist.
- Keys and trunk passwords only in the console, masked; webhooks signed both ways; personal data out of logs; the
  30-day deletion rule covers recordings and call records.

## 11. Build order (each step one pull request)

| Step | What | Where |
| --- | --- | --- |
| 1 | Voice network data and console: trunks, rate deck upload (CSV from carriers), routes per prefix with least cost and fail-over, sell price lists, numbers inventory, customer limits; tests first | App |
| 2 | The network itself: Kamailio + rtpengine as containers, config built from step 1's tables (pulled by a config agent, never a database login), a local test rig with SIPp so calls are tested without real money; deploy scripts for two PoPs. Built 2026-12-21. FreeSWITCH comes inside jambonz, so both arrive with step 4, where the Voice API needs them | `services/voice` |
| 4 note | jambonz (with its FreeSWITCH media servers) is installed behind the edge in step 4: it is "our app side" to the edge (address group 1 out, dispatcher set 900 in) | `services/voice` |
| 3 | Rating and balance: CGRateS fed by our rate decks and price lists; call records rated into the credit ledger; spend caps | Network + app |
| 4 | Customer access: Voice API (webhooks, JSON steps), SIP trunks for customers, browser phone, Developers page | App + network |
| 5 | Call center core: queues, skills, agent states, live room per business | App |
| 6 | Incoming calls: numbers to menus, menu builder, router, callbacks, voicemail | App |
| 7 | Agent call desk and wallboard with listen, whisper, join | App |
| 8 | Dialer (preview, progressive), reports, call records, staffing | App |
| 9 | Fraud dashboards, quality per trunk, money; Homer and Grafana | Console + network |
| Later | Predictive dialer, resellers and sub-accounts, STIR/SHAKEN signing, more PoPs and countries | |

Steps 1 to 3 can be built and tested fully with test trunks before any contract is signed.

Countries (owner, 21 Dec 2026): Nigeria, the US and the UK only for now. Every other destination is refused at the edge
(`products/voice/voice/countries.ts`) until it is added on purpose.

## 12. What only you can do (in parallel with the build)

1. Confirm the target countries (below) and start the licence check with a telecom lawyer in each.
2. Talk to partners: in Nigeria a licensed interconnect partner and the networks themselves; for the US a carrier-level
   wholesaler; one or two wholesale A–Z carriers for the rest of the world. I'll write the technical sheet they ask for
   (our IPs, codecs, capacity, contacts).
3. US only: FCC filings (Form 499, Robocall Mitigation Database, STIR/SHAKEN certificate), when you're ready for US traffic.
4. Choose the data centre in Lagos (I'll shortlist).

## 13. Decisions for the owner

1. **Programmable layer:** jambonz on FreeSWITCH behind Kamailio (recommended, faster) or our own API on FreeSWITCH.
2. **First countries:** recommended Nigeria first, then the US and the UK; please list the others you plan.
3. **Keep Telnyx as one trunk** while direct deals are signed: recommended yes.
4. Everything else from v1 stands (preview and progressive dialer now, predictive later and off by default; front
   desk takes incoming calls only; per-minute plus per-seat pricing).
