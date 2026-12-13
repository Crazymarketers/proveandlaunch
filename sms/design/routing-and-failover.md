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

## Failover

| When | What happens |
| --- | --- |
| Partner bind down or paused | Next partner in the list, at once |
| Partner refuses with a temporary error (throttled, queue full, system error) | Retry the same partner after a short wait, then the next partner |
| Partner refuses with a permanent error for the number (invalid, barred) | No failover; message `failed` with a plain reason |
| No report within the class's wait time, **OTP or transactional** | One deliberate re-send through a different partner (the person may get two copies; acceptable for alerts, never for marketing) |
| Partner's delivery rate drops below the bar | Partner **demoted** automatically: moved to the end of every list it is on, alert raised |

Re-send is off for marketing. Every failover and re-send is recorded on the message so its history is clear.

## Recovery trickle

A demoted partner still gets a small share (5%) of traffic on routes where it is listed, so we see when it recovers.
When its score is back above the bar for an hour, the super admin is told and can restore it (automatic restore is a
later option).

## Route tester

A server action takes a number, sender, class and text and answers, without sending: the country, network, the route
that would be used, the partner order, the price and the cost, and any rule that would refuse or hold it. It is the
first tool for "why did this go that way?".

## Number portability

Phase 1 uses prefix tables (a ported number may be routed by its old network; partners usually still deliver it).
Later: a number-lookup (HLR) partner behind the same port, with results cached for 30 days, used for routes where the
price difference between networks is worth it.
