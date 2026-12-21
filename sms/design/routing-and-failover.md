# Routing and failover

## The route table

A route is chosen by **country + network + class** (and, rarely, by business). Each route holds an **ordered list of
partners**, with an optional weight per partner for splitting traffic.

| Level | Holds | Who sets it |
| --- | --- | --- |
| Platform default | One list per country + network + class | Super admin |
| Business override | A different list for one business (for example a bank that pays for a premium route) | Super admin |
| Built-in fallback | "Any healthy partner that covers this country", lowest cost first | Code, used only if nothing is set |

Resolution: business override → platform default → built-in fallback (same order as the rest of the platform's routing).

## Choosing a partner

From the route's list, skip partners that are paused, unhealthy, out of balance, or below the **quality bar** (score
85 out of 100 by default). Among the rest, take the first in order; if weights are set, split by weight. "Cheapest
above the quality bar" is the default order the super admin is offered when building a list.

## Quality score

Each partner, per network, gets a score from the last few hours:

- delivery rate (delivered ÷ reports received),
- report rate (reports received ÷ sent: partners that never report are suspect),
- speed (time to delivery report),
- errors and throttling,
- test-phone checks: we send to our own test SIMs on each network and confirm the message really arrived (catches
  partners that report "delivered" without delivering).

The score and its parts are stored per hour so the console can show trends.

### Test handsets, as built (migration 0119, 21 Dec 2026)

- The super admin adds our own SIMs (Console → SMS gateway → Test handsets) with a country and network we route to.
  Each gets a key, shown once, for a small forwarding app on the phone that posts every text it gets to
  `POST /api/sms/handsets` (`x-handset-key`, body `{ "text", "from" }`). Only the key's hash is stored.
- Off until switched on. Every few hours (1 to 168) the gateway's `Prober` takes the due test texts
  (`gw_probes_due`: one per handset and active partner on a platform route to its network, within a daily cap) and
  hands each to exactly that partner, never failing over. Wording and sender name vary, so partners can't single
  ours out (S-382). A new handset gets one a day until one comes back through its app (S-385).
- The partner's report is claimed by the gateway before it looks for a business message, also when it arrives before
  the submit's answer or after a restart (S-383). Test texts never touch `messaging.messages`, a business or a charge.
- The jobs route judges each: arrived (ok), reported delivered but never arrived (fake), arrived under another sender
  (wrong_sender), not delivered (lost), arrived after being judged fake (late). Fakes and wrong senders for one
  partner and network reaching the alert level in a day raise one high alert. Feeding the score into demotion is next.

## Failover

| When | What happens |
| --- | --- |
| Partner bind down or paused | Next partner in the list, at once |
| Partner refuses with a temporary error (throttled, queue full, system error) | Retry the same partner after a short wait, then the next partner |
| Partner refuses with a permanent error for the number (invalid, barred) | No failover; message `failed` with a plain reason |
| No report within the class's wait time, **OTP or transactional** | One deliberate re-send through a different partner (the person may get two copies; acceptable for alerts, never for marketing) |
| Partner's delivery rate drops below the bar | Partner **demoted** automatically: moved to the end of every list it is on, alert raised |

Re-send is off for marketing. Every failover and re-send is recorded on the message so its history is clear.

### As built (step 8)

- The hourly roll-up (`messaging.roll_partner_health`) counts a message against a partner only if that partner took
  it (its message reference is recorded). A partner that refused a submit passed the message on and is not blamed.
  `rejected` (our refusal, or a bad number) is never a partner's failure.
- After each roll-up, `messaging.demote_weak_partners` compares each active partner's delivered share of answered
  messages with the other active partners on the same networks. The window is the last whole hours, 3 by default.
  It demotes a partner only when all of these hold:
  - the partner is below the bar (80% by default);
  - it is at least 15 points below its peers;
  - it has enough messages to judge (200 answered by default).
  If the peers are below the bar too, nobody is demoted and the super admin gets one "delivery low" alert.
- Limits that stop one business's bad traffic (dead numbers) from walking down a route:
  - at most one demotion an hour;
  - the last active partner on a route is never demoted.
- Each demotion is audited (`sms.partner_demoted`, by the system) and raises a high alert.
- Demotion changes only the order, never the partner's connections.
- The super admin sets the bar, the minimum, the window, and on/off with `setDemotionSettings`.
- The super admin puts a partner back with `savePartner`. Only hours after that count again.

### Re-send, as built (step 8)

- The gateway checks every 30 seconds, through `messaging.gw_resend_due`. A message is re-sent when all of these hold:
  - it is an OTP or transactional message, and not from a campaign;
  - it has had no report for 2 minutes (OTP) or 10 minutes (transactional), and was sent less than 6 hours ago;
  - it still has a minute before it expires;
  - its first partner took it.
  The message goes out once more, through any other partner on its route.
- Each message is taken once, ever. The first partner's reference and cost are kept in `messaging.message_resends`.
- A late "delivered" from the first partner still settles the message if no final answer has come yet. Its other
  answers are ignored. A final answer is never replaced, so the business gets one final receipt and one webhook.
- The business is charged once, at acceptance. We pay both partners.
- In partner health, a re-sent message counts as a failure for the partner that went quiet, and not at all for the
  second partner.
- The super admin turns re-sending on or off and caps it per hour (`setResendSettings`, 500 by default). Reaching the
  cap raises an alert, since it usually means a partner's reports have stopped.

## Recovery trickle

A demoted partner still gets a small share (5%) of **marketing** traffic on routes where it is listed, so we see when it
recovers. OTP and transactional messages never try a demoted partner first. To keep all traffic away from a partner,
pause it.
When its score is back above the bar for an hour, the super admin is told and can restore it (automatic restore is a
later option).

## Route tester

A server action takes a number, sender, class and text and answers, without sending: the country, network, the route
that would be used, the partner order, the price and the cost, and any rule that would refuse or hold it. It is the
first tool for "why did this go that way?".

## Number portability

Phase 1 uses prefix tables (a ported number may be routed by its old network; partners usually still deliver it).

As built (migration 0120, 21 Dec 2026): a `number_lookup` port (any number of partners, a demo outside production).
When the super admin turns lookups on (Console → SMS gateway → Number lookups), the jobs route looks up the numbers
waiting in running or paused campaigns in the chosen countries (Nigeria for now), one run at a time, within a daily cap
counted before each call, and keeps each answer up to 30 days. The gateway reloads the moved numbers every 15 minutes
and routes one by its real network only when that network has partners for the message, none dearer than the prefix
route's, and no route there lists sender names (S-388); otherwise by prefix. The business always pays the prefix
route's price, as shown before sending.

## Who may send what, from which name (owner, 13 Dec 2026)

- Transactional (and OTP) messages go out only when all three hold: the super admin turned transactional on for the
  business (`transactional_businesses`, the owner's answer to finding S-067), the sender name was approved for
  transactional after its documents were checked (at least a company registration and a letter authorising the name),
  and the route allows the name.
- A route is open to `any` approved name, or `listed`: only the names in `route_senders` (some networks and partners
  carry only registered names). The super admin chooses per route.
- `messaging.sender_allowed()` checks this in `gw_accept` for every message from every door; `createCampaign` checks
  the first two before a draft is made. Database codes `business_not_transactional`, `sender_not_transactional` and
  `sender_not_on_route` reach HTTP API clients as `class_not_allowed`, `sender_not_transactional` and
  `sender_not_allowed_here`. The last two depend on the number (country, network), so a campaign skips that number.
- Turning transactional off for a business or a sender holds its waiting transactional messages for the super admin,
  and the one re-send checks the rules again.
- Go-live: turn the switch on, and approve with documents, for every business that sends transactional messages today.
- Document files are not uploaded yet: the super admin records which documents were checked. Upload comes with the
  Sender IDs screen.

## Replies per country (owner, 13 Dec 2026)

Networks carry a reply only to a short code or a phone number, never to a sender name, and countries differ.
`country_replies` (platform only, set with `setCountryReplies`) says per country whether replies work and to short
codes, phone numbers or both, and whether we answer STOP and HELP automatically there. No row = no replies.

- A reply number can be given out only in a country that carries its kind (`saveReplyNumber`), and a setting that
  would strand numbers already given out is refused until they are moved.
- The composer asks `replyOption(country, sender)`: "yes", or why a "Reply STOP" line won't work ("country",
  "sender", "number"). When it isn't "yes", a marketing text needs another way to opt out, such as a link.
- A STOP that does arrive is always honoured, whatever the setting: even when the reply can't be shown to a business
  (a shared number, or one moved in the last 72 hours), it goes on the opt-out list of the business that last texted
  that phone from the number in 90 days, or the number's holder (finding S-145).

## Country rules (migration 0108, 21 Dec 2026)

From the industry rules (`docs/industry/sms/RULES.md`, IND-019, IND-021, IND-022):

- **Promotion hours** per country and ISO weekday, in one time zone per country (`messaging.promo_hours`). Marketing
  accepted outside them is charged and held until the next opening; a weekday without a row is closed; a country
  without rows has no hours. The gateway reloads them every minute and skips (and audits) a row it can't read.
  Campaign numbers wait for Nigeria's hours before they are taken; numbers in other countries are held by the
  pipeline (S-357 open).
- **Blocked countries** (`messaging.country_blocks`, US and Canada to start): refused at acceptance, before pricing
  and charging, on every door (SMPP, HTTP, campaigns). Messages already queued are checked again just before they go (S-356): a blocked country ends them as rejected
  (`country_blocked`, no automatic refund), and marketing outside hours waits for the next opening.
- **Partner licences** (`partners.licence_kind`, `licence_ref`, `licence_expires`): shown on Partners, alerted 30 days
  before they run out. Not yet used to choose routes (S-360).
- **Sender names**: generic names and authority or network names refused on request and on approval; a name that is
  or looks like another business's protected name can't be approved (`country-rules.ts`).
- **Where each business may send** (migration 0114, IND-024, SMS pumping): the countries open to every business
  (`messaging.traffic_guard.open_to_all`, Nigeria to start) and the ones the super admin opened for one business with
  a reason (`messaging.business_countries`). Any other country is refused in `gw_accept` before pricing and charging
  (code `country_closed`; SMPP ESME_RINVDSTADR, HTTP `country_not_allowed`; a campaign number is counted as refused
  and the campaign goes on). Countries each business used in the 90 days before 0114 were opened for it, so working
  traffic doesn't stop. Console → SMS → Countries.
- **Traffic spikes**: the scheduled job, about hourly, lists number ranges (country and first 6 digits) a business sent
  at least `spike_min` texts to in the last hour and `spike_ratio` times its usual hour over the 7 days before, and
  raises one high alert per business, range and day. Kill switches: block the country, or switch the business's
  sending off under Features.

