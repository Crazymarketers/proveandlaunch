# 0005: Any sender name, no request or approval

Date: 2026-12-22. Status: accepted (owner, 22 Dec 2026: "people don't have to request for a sender ID registration.
Just open it up, let them send SMS with any sender ID that they want").

## Decision

- A business may send under any sender name it types, on every door (web screens, HTTP API, SMPP, campaigns). There is
  no request and no approval step. Migration 0124 redefines `messaging.sender_ok` and `messaging.sender_allowed`.
- Transactional and OTP texts still need the super admin's switch for the business, but no longer a name approved with
  documents.
- Still refused (asked the owner whether to keep these; until they answer they stay): a badly formed name (more than 11
  letters, other characters, or a number outside 3 to 15 digits), a generic or authority name ("Info", "Bank",
  "Police", a network's name), another business's protected name or a look-alike of it, and a number another business
  answers on or a shared platform number the business wasn't given.
- A route the super admin set to carry only listed names keeps doing so: that is how a network that only carries
  registered names keeps working.
- Registering a name (Sender IDs) stays, as an option: we ask the networks to carry it, so it is less likely to be
  changed or dropped. The screens say plainly that networks may change names they don't know.

## Why

The owner wants sending to start without waiting for approval. Networks in several countries (Nigeria, the US, the UK)
filter or rewrite unregistered names; that risk is the business's, and is stated on the Send screens.

## Risks the owner was told about

S-416 (sending as any phone number or any brand that isn't a platform customer, which is how SMS phishing works, and
can get our routes blocked) and S-417 (transactional and OTP texts from undocumented names). Both are open in
`docs/findings.md` until the owner answers.

## Undo

Restore `messaging.sender_ok` and `messaging.sender_allowed` from 0085 and drop the functions 0124 adds (listed in its
header). The gateway's own format check (`policy/SenderName.kt`) can stay: it refuses only names no network carries.
