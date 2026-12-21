# 0004: One SMS API, signed into by each person

Date: 2026-12-21. Status: accepted (owner, 21 Dec 2026: "Nobody can create API. The admin has a universal API that is
given to people ... with the username and password of the business owner or their team members ... Based on the rules
set by the owner of the business."; decision card the same day: a separate SMS password, never the sign-in password).

## Decision

- There is one platform SMS API (HTTP and SMPP). Businesses no longer make API keys, and the console no longer makes
  SMPP logins. Every existing business key and login was switched off by migration 0106, each with an audit line.
- Each person who may send texts has one SMS sign-in: their SMS username (their platform username, or their email
  before the @, cut to 15 characters) and an **SMS password the owner sets or resets**, 8 characters because SMPP
  allows no more, shown once and kept only as an Argon2id hash. The same sign-in works for HTTP (Basic) and SMPP.
- Every send through a sign-in is recorded as that person (`messages.sent_by`), so their allowance and the owner's
  rules apply at acceptance (closes S-221).
- **Addresses.** A sign-in is used only from the addresses the owner lists, on both doors; an empty list means nobody.
  For HTTP only, the owner may explicitly choose "any address" for a person; that choice is audited (S-340).
  Why: an 8-character password is about 46 bits, far below the 32 random bytes the HTTP rules ask of a key, so from
  any address it is safe only with the lockout below and an owner who chose it knowingly.
- **Lockout.** HTTP sign-in failures are counted per address, per address and username, and per username from
  addresses that haven't signed in with the right password in 30 days. A stranger can't lock a working client out,
  a guess spread over many addresses still stops, and unknown usernames lock exactly like real ones, so a 429 never
  confirms a name (S-339).
- **Two switches.** The owner switches a sign-in on or off (status); the super admin locks it for abuse
  (platform_locked). Neither can undo the other (S-341).

## Consequences

- Clients move from `Authorization: Bearer pl_live_…` to `Authorization: Basic` with the SMS username and password.
  Old keys keep working only if a super admin switches one back on by hand; such a key still reads all of its
  business's API messages (accepted: none are left on, and the gateway isn't hosted yet).
- SMS usernames are unique across the platform, so an owner could learn that a name is taken elsewhere. Accepted:
  usernames follow the person's own (owner's choice), and the lockout no longer reveals whether one exists (S-343).
- A stronger HTTP option (exchanging Basic for a short-lived random token) stays open if a client needs "any
  address" at scale.
