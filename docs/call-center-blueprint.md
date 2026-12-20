# Call center blueprint (voice)

Status: **proposal, waiting for the owner's OK.** No build code is written until this is approved.
Date: 20 December 2026. Screens: `/mnt/project-files/call-center/screens/` (desktop and phone for each).

## 1. What we are building, in one paragraph

A full call center inside Prove and Launch. Customers call a business's number and hear its menu ("press 1 for
sales"). The call waits in the right queue and goes to the best free person who has the right skill. That person's
browser rings, and the caller's record opens on their screen before they say hello. People can also call out, one
lead at a time or through a dialer that rings the next lead for them. Every call is recorded (where the business turned
recording on), has a call record, and shows up in live wallboards and reports. A supervisor can listen to a live call,
whisper to their person, or join the call. The owner plans staffing from forecast call volume. It all runs in the
cloud on **any number of voice carriers**, not only one.

## 2. Do you need hardware?

No. Everything is in the cloud:

| Piece | Where it runs | What you buy |
| --- | --- | --- |
| Phone numbers and phone lines (SIP trunks) | Voice carriers: Telnyx today, more added in the console | Per number and per minute, through credits |
| The call brain (menu, queues, who gets the call, dialer pacing) | Our app on Cloudflare, plus one live "room" per business for real-time state | Nothing new (Workers Paid already covers it) |
| The softphone | Built into the browser (WebRTC) | Agents need Chrome and a USB headset (about $30–80) |
| Optional, later: our own switch (FreeSWITCH) | Two small cloud servers with fixed addresses, like the SMS gateway | About $50 a month, only when volume makes it cheaper |

Desk phones are optional. A business that wants them can plug a SIP desk phone into the same login later.

## 3. Many voice carriers, like SMS (the owner's rule of 20 Dec)

Voice follows the same rule as SMS and data: **every capability can have several providers**, picked and ordered by
the super admin, with fail-over.

The key design choice that makes this possible: **the call brain is ours, not the carrier's.** Queues, agent states,
skill routing, the phone menu and dialer pacing live in our database and our real-time rooms. A carrier only does
simple steps we ask for: answer, play a message, collect a key press, hold with music, dial, bridge two calls, put
people in a conference with roles (listen, whisper, join), record, hang up. Any carrier that can do those steps can
plug in. If one carrier fails, calls move to the next one in the route.

Carrier adapters, each behind one contract (`modules/integrations/ports/voice.ts`) with a mock, a timeout, retries and
a circuit breaker:

| Carrier | Why | Order |
| --- | --- | --- |
| Telnyx | Already built (calls, browser phone, recording, numbers). Has queues and conference roles too. | Phase 1 |
| Second carrier (choice below) | Fail-over and price competition from day one | Phase 1 |
| More: Twilio, Vonage, Plivo, SignalWire, Bandwidth | Added one at a time in the console | Phase 3 |
| Any SIP trunk (through our own switch) | Cheapest minutes and local carriers in other countries, such as Nigeria | Phase 3, optional |
| RingCentral (the business's own phone system) | Stays as it is: calls logged into our records, but not part of our queues | Already built |

Businesses and staff never see a carrier name. They see "your number" and "your phone line".

**Routes and prices** work like SMS routes: for each country (and number type: mobile, landline, toll-free) the super
admin sets an ordered list of 2–3 carriers, each with its buy price per minute and our markup. The business is charged
the sell price from the price book. Inbound minutes, outbound minutes, recording minutes, transcription minutes,
numbers and agent seats are all priced in the price book, so no call runs at a loss.

## 4. How a call flows

### Incoming call

1. A customer calls the business's number. The carrier sends a signed event to our webhook (signature, replay window
   and size cap checked before anything is read).
2. We find the business from the number and its **phone menu** (IVR): opening hours, holiday closures, a greeting,
   "press 1 for sales, 2 for support", or "say what you need" later.
3. The choice sends the call to a **queue**. The caller hears hold music and, if the business wants, their place in
   line, how long the wait is, and an offer to get a call back instead of waiting.
4. **The router (ACD)** picks the person: free right now, has the queue's skill (higher skill level first), longest
   idle among equals. Priority callers (VIP customers, callbacks due) go first. If nobody answers in the ring time,
   it tries the next person. If the wait passes the queue's limit, the call overflows to another queue, voicemail or a
   callback.
5. The person's browser rings with a **screen pop**: who is calling, their lead or customer record, last calls,
   open deals, notes. Unknown callers get "new caller, create a record".
6. When recording is on, the announcement plays to the caller before recording starts (as today).
7. On hang-up the person has a short **wrap-up** time to tag the outcome, add notes and set a follow-up. Then they are
   offered calls again.

### Outgoing call

- **Click to call** (exists today) moves onto the same carrier routes and call records.
- **Dialer campaigns** call a list for a team:
  - **Preview:** the person sees the next lead, reads it, then presses Call.
  - **Progressive:** the next lead is dialled the moment the person is free (one call per free person).
  - **Predictive (later, off by default):** dials more leads than free people, using answer rates. The super admin
    turns it on per business only after a legal check, and only for leads with written consent on file.
- Before **every** dialled number, on the server: shared opt-out list, the business's do-not-contact list, the
  national Do Not Call registry (fresh within 31 days), calling hours in the lead's own time zone (8am–9pm, stricter
  where a state is stricter), credits, and the carrier route for that country. A refusal is recorded with its reason.
- Dialler safety rules (FTC Telemarketing Sales Rule): a person must be connected within 2 seconds of the lead's
  greeting; abandoned calls stay at or under 3% of answered calls per campaign over 30 days, and the dialer slows
  itself down before it gets there; an abandoned call plays a short recorded message with the business's name and
  number; calls ring at least 15 seconds or 4 rings before giving up. The meter is on the campaign screen.
- Caller ID is always a number the business owns and is registered for (STIR/SHAKEN attestation through the carrier).

### Supervisor controls

From the wallboard, a supervisor can **listen** (nobody hears them), **whisper** (only their person hears them) or
**join** (everyone hears them) on any live call in their team. Each is a permission, is audited (who, which call,
when, how long) and is never available on calls outside the supervisor's team. This uses conference roles on the
carrier (Telnyx: monitor, whisper, barge), or our own switch later.

## 5. Who does what (fits today's roles and the owner's "Calls" switch)

| Layer | Who | What they get |
| --- | --- | --- |
| Super admin | Platform staff | Console → **Voice**: carriers and keys (masked), routes and prices per country, per-business limits (lines at once, dialer modes allowed, predictive on/off), live traffic and quality across carriers, money (cost, revenue, margin) |
| Owner | Business owner (and co-admin for sales) | **Call center** in their menu: phone numbers, phone menu builder, queues and skills, who is an agent, dialer campaigns, wallboard, reports, staffing plan, recording and retention settings |
| Supervisor | Sales manager (and owner, co-admin for sales) | Wallboard with listen, whisper and join for their team; reports for their team |
| Agent | Sales, sales manager, front desk, with the owner's **Calls** service switched on (PR 108) | The **agent desk**: status, softphone, screen pop, wrap-up, callbacks, dialer session |

- Front desk people take **incoming** calls only (their role already exists for "hand-offs when that opens").
- Salespeople take incoming and outgoing.
- The owner's per-person services (PR 108) decide who can make calls at all. "Calls" off means no agent desk.
- New permissions, all checked on the server with `assertCan()`: `calls.answer` (be in queues), `calls.make` (from
  PR 108), `calls.supervise` (listen, whisper, join), `callcenter.manage` (numbers, menus, queues, campaigns,
  staffing), `callcenter.reports`, and `platform.voice.manage` for the console.
- Nobody can add themselves to a queue skill, raise their own priority or supervise their own calls.

## 6. Data (one new module, `modules/callcenter`, schema `callcenter`)

Every table has `tenant_id` and forced row-level security; salespeople see only their own calls (rep-level rule,
as today), supervisors their team, owners everything.

| Table | What |
| --- | --- |
| `callcenter.menus`, `menu_nodes` | The phone menu tree per number: hours, greeting, options, destinations |
| `callcenter.queues` | Name, skill, priority, ring time, max wait, overflow, hold music, callback offer, service level target |
| `callcenter.agent_skills` | Person × skill × level (set by the owner only) |
| `callcenter.agent_states` | Available, on a call, wrap-up, break, offline, with start time (history kept for reports) |
| `callcenter.waiting` | Calls in a queue right now and their priority |
| `callcenter.callbacks` | Callers who asked for a call back, and when |
| `callcenter.campaigns`, `campaign_leads` | Dialer campaigns, mode, pacing, schedule, results per lead |
| `callcenter.cdr` | One call record per call leg: times (ring, wait, talk, hold, wrap-up), queue, person, outcome, carrier, cost |
| `callcenter.forecasts`, `shifts` | Staffing plan: forecast per half hour, shifts per person |

Calls themselves stay in `integrations.calls` (one row per call, whichever carrier), recordings stay encrypted per
business as today. Migration numbers start at **0092** (0090 is PR 108, 0091 the SMS thread). Every new schema is
added to the backup script and the RLS and module-boundary tests.

Events out: `call.queued`, `call.offered`, `call.answered`, `call.abandoned`, `call.completed`, `agent.state_changed`,
`campaign.finished`. Sales listens to `call.completed` for the lead timeline and Learning for outcome tags.

## 7. Real time

Wallboards and agent states change every second. Each business gets one live room (a Cloudflare Durable Object) that
holds its queues and agent states in memory, receives carrier events and pushes updates to browsers over a WebSocket.
The database stays the record; the room is rebuilt from it if it restarts. This keeps the router fast (no database
round trip to pick an agent) and costs very little.

## 8. Reports

Live: calls waiting, longest wait, people by state, service level today (answered within the target, for example 80%
in 20 seconds), abandoned today.
History, by queue, person, campaign and hour: calls offered, answered, abandoned (and after how long), average speed
of answer, average handle time (talk + hold + wrap-up), first-call resolution (no repeat call from the same number on
the same topic within 7 days), transfers, callbacks kept, dialer contact rate and abandon rate, cost. Call record
search with recording playback (audited) and CSV export.

## 9. Staffing plan (workforce planning)

Forecast calls per half hour from the last 8 weeks (same weekday), adjusted for holidays. Erlang C works out how many
people are needed to meet each queue's service level target. The owner sees needed versus scheduled per half hour,
builds shifts and breaks, and sees adherence (were people available when scheduled). Later: shift swaps and time-off
requests.

## 10. Security and compliance (checked before merge)

- Tenant isolation and permission tests first, as always. Rep-level rule: a person can't open another person's call,
  recording or call record by id.
- Carrier webhooks verified before parsing; keys encrypted, shown masked, only in the console.
- Recording consent: announcement before recording; two-party-consent states always announce; supervisor listening is
  covered by the same announcement ("may be monitored or recorded").
- Contact rules on the server before every outbound dial (section 4), refusals recorded with reasons.
- Predictive dialing off by default; needs the super admin to turn it on per business, and consent on each lead.
- Toll fraud: per-business limits on lines at once and spend per day, countries allowed per business (off by default
  for anything but home country), alerts on sudden spikes, the same as SMS fraud controls.
- Personal data out of logs; phone numbers stored encrypted with a hash for matching, as today.
- 30-day deletion rule and retention settings cover recordings, call records and callbacks.

## 11. Build order (each step is one pull request)

| Step | What | Who sees it |
| --- | --- | --- |
| 1 | Voice contract for many carriers; Telnyx moved onto it; second carrier adapter; Console → Voice carriers and routes | Super admin |
| 2 | `callcenter` module and tables; queues, skills, agent states, live room; permissions and tests | — |
| 3 | Incoming calls: numbers to menus, phone menu builder, queues, router, callbacks, voicemail | Owner |
| 4 | Agent desk: status, softphone, screen pop, wrap-up, transfer | Agents |
| 5 | Wallboard with listen, whisper, join | Owner, supervisors |
| 6 | Dialer campaigns: preview and progressive | Owner, agents |
| 7 | Reports and call record search | Owner, supervisors |
| 8 | Staffing plan | Owner |
| 9 | Console: live traffic, quality per carrier, money | Super admin |
| Later | Predictive dialer, more carriers, our own switch with SIP trunks, other countries, speech menus, AI call summaries in the desk | — |

## 12. Decisions for the owner

1. **Second carrier for phase 1.** Recommended: SignalWire (low price per minute, built on FreeSWITCH, same steps as
   Twilio) with Twilio as the third. Alternatives: Twilio first (best known, dearer), Plivo, Vonage.
2. **Countries.** Recommended: US first (all today's calling rules are US), Nigeria next once a Nigerian carrier is
   chosen and the local calling rules are checked.
3. **Predictive dialer.** Recommended: build preview and progressive now; predictive later and off by default.
4. **Our own switch (FreeSWITCH).** Recommended: later, when monthly minutes make it cheaper, or when a local carrier
   only offers a SIP trunk.
5. **Front desk.** Recommended: front desk people take incoming calls only.
6. **How agents are charged.** Recommended: per minute (as today) plus a monthly price per agent seat in the price book.
