# Reliability

The gateway must never lose a message, never send one twice on purpose, and must tell us before a customer does when
something is wrong.

## Never lose a message

1. A message is saved durably **before** we answer the customer with an id. If the save fails, the customer gets a
   temporary error and can retry.
2. Each message moves through clear states: accepted → queued → submitted (partner id stored) → delivered /
   failed / expired. Every move is stored; on restart the gateway picks up where it left off.
3. A submit that timed out is **unknown**, not failed. It is not resent through another partner until we are sure it
   was not taken, except for OTP/transactional where one deliberate re-send through another partner is allowed.

## Failover

- Each route is an ordered list of partners per network and class. If the first can't take the message before
  acceptance-time checks finish, the next is tried.
- A partner that fails health checks or drops below the quality bar is demoted automatically and an alert goes out.
- A small share of traffic keeps flowing to demoted partners so we notice when they recover.
- Details: `sms/design/routing-and-failover.md`.

## Watch and alert

| Watch | Alert when |
| --- | --- |
| Partner binds | A bind is down more than 1 minute |
| Delivery rate per partner/network | Falls below the quality bar |
| Queue age | Oldest message waiting longer than its class allows |
| Failed messages | A burst, or any for a whole country/route (the current platform hid thousands with no alert) |
| Balance | A partner balance or a business balance runs low |
| Cost | Daily spend above the set limit |

Alerts go to the console and to Slack/email when set. Each alert says what is wrong and what to do.

## Running it

- Lean host first (one small server, nightly snapshot, cold standby). Health endpoint for the uptime check.
- Graceful stop: stop taking new messages, finish in-flight submits, save state, then exit.
- Pause switches: per business, per partner, per route, and a global stop, all audited.
