# Queuing

The queue decides **when** each accepted message goes out. Routing (`routing-and-failover.md`) decides **where**.

## Goals

1. OTP and transactional never wait behind a marketing blast.
2. No customer can starve the others.
3. No partner is pushed faster than it allows (or it throttles, drops binds, or blocks us).
4. Bursts are absorbed in memory; the database stays the record, not the hot queue.
5. Small memory: fits the lean host's 256 MB heap.

## Lanes

Three lanes, served in strict order with a small guaranteed share so the lowest lane never stalls completely:

| Lane | Class | Share when all lanes are busy | Expiry default |
| --- | --- | --- | --- |
| 1 | OTP | Served first | 10 minutes |
| 2 | Transactional | Next | 24 hours |
| 3 | Marketing | At least 10% of send slots | 24 hours, never past promo hours |

Inside a lane, messages are taken **fairly across businesses** (round robin per business), so one business's million
does not block another's hundred. Inside a business, oldest first.

## Limits (token buckets)

| Bucket | Per | Set by | When empty |
| --- | --- | --- | --- |
| Accept rate | Customer login / API key | Super admin (plan default) | SMPP `0x58` throttled, HTTP 429 with `Retry-After` |
| Queue room | Business, and gateway total | Config caps | SMPP `0x14` queue full, HTTP 503 |
| Send rate | Partner bind | Partner's agreed TPS | Message waits in lane |
| Window | Partner bind | Partner's window (≈ TPS × round trip) | Message waits |

When a partner answers "throttled" (`0x58`) or "queue full" (`0x14`), its send rate is cut by half for a short
cool-down and then raised back step by step (additive increase, multiplicative decrease). Repeated throttling raises an
alert so the agreed rate can be checked.

## Scheduling and batch release

- **Scheduled messages** (send at a time) are saved as `scheduled` and enter the lane at their time.
- **Campaigns** are released in batches: the business chooses a speed (for example 500 a minute) and a window; the
  platform can set a lower ceiling per business, per network or for everyone. Both are honoured; the lower wins.
- **Promo hours**: marketing outside 08:00–20:00 Lagos time waits until 08:00. A campaign that would run past 20:00
  pauses and resumes the next morning, unless the business stops it.
- The feeder loads only the next second's numbers of a campaign into memory, so a million-number campaign costs little
  memory (`sms/gateway/.../campaign/CampaignFeeder.kt`).
- **Fair between businesses** (built, step 7): the database lists running campaigns interleaved by business, each
  business shares one round's allowance over all its campaigns, and the super admin's per-business limits
  (`messaging.campaign_limits`: top speed 6,000 a minute, 5 campaigns running, 20 drafts, 2 million numbers waiting by
  default) cap what one business can take.
- **Checked once per campaign**: the text and sender go through the content and sender rules before the first number.
  A blocked one pauses the campaign; a held one pauses it for the super admin, who releases it as reviewed.
- **Nothing lost**: a refusal about one number (not a number, no price, DND) is counted; one about the whole campaign
  (paused meanwhile, sender or class no longer allowed, out of credit) pauses it with the number still waiting. Each
  number has a random message id fixed when it was added, so after a restart a number already accepted is marked done,
  never charged or sent twice.

## Opt-out check at send time

Owner's decision (14 Dec 2026, finding S-180): the shared opt-out list is checked when numbers are uploaded **and again
just before they go**. The gateway can't do this check itself (the opt-out fingerprints need the app's key), so:

- Each campaign has `screened_seq` and `screened_at`. `gw_campaign_take` hands the feeder only waiting numbers up to
  `screened_seq`, and only while `screened_at` is under 15 minutes old, so nothing goes out on an old check (a start
  scheduled weeks ahead, marketing held overnight, a gateway outage).
- The app's scheduled job (`screenCampaignOptOuts`, every 5-minute tick, right after STOP replies are recorded) checks
  each running campaign again from its first waiting number, about ten minutes of sending at its real speed. Opted-out
  numbers are marked refused, counted in `opted_out`, and never charged (unless one already became a message before a
  gateway restart: that one was sent). Longest-unchecked first, at most 3 campaigns per business and 200,000 numbers a
  tick; the rest wait for the next tick.
- A start or resume checks the first numbers at once (up to 5,000), so sending starts straight away, unless the start
  is more than 10 minutes away. A resume clears `screened_at`, so nothing checked before the pause goes out.
- Only the job's system context may record a check (`messaging.screen_campaign`), and it records nothing if a number
  before the point it checked from is still waiting, so no business can release its numbers unchecked. If the check
  fails, the gateway waits and an alert is raised; nothing goes out unchecked.

Someone who opts out reaches the list within one job tick (STOP replies) and every number sent after that was checked
at most 15 minutes before it went.

## Expiry

Each message has an expiry (customer's validity period, capped by the class default). A message still queued at
expiry is marked `expired` and not sent. It was charged at acceptance (owner's decision); the super admin may refund
manually.

## Pause, resume and stop

Audited switches, from the console (server actions now, screens later):

- Pause / resume **one business** (its messages stay queued).
- Pause / resume **one partner** (its traffic fails over or waits, depending on the route).
- Pause / resume **one route** (country + network + class).
- **Global stop** for emergencies.
- Stop **one campaign** (queued messages are cancelled; charges stand unless refunded manually).

## Back-pressure

When the in-memory queue reaches its cap, the gateway stops accepting (SMPP `0x14`, HTTP 503) rather than growing.
Campaign feeding slows first, then marketing acceptance, and OTP last, so codes still flow under load.

## Durability

Accepted messages are in the database before the customer gets an id. The memory queue can always be rebuilt from
rows in `queued`. Status changes are written in small batches (every few hundred messages or 200 ms, whichever comes
first) to keep database writes low on the free plan.
