# 0005: Any sender name, no request or approval

Date: 2026-12-22. Status: accepted (owner, 22 Dec 2026: "people don't have to request for a sender ID registration.
Just open it up, let them send SMS with any sender ID that they want").

## Decision

- A business may send under any sender NAME it types, on every door (web screens, HTTP API, SMPP, campaigns). There is
  no request and no approval step. Migration 0124 redefines `messaging.sender_ok` and `messaging.sender_allowed`.
- Phone numbers as senders only when they are the business's own: its reply number, or a number approved for it under
  Sender IDs (owner's card, 22 Dec 2026, S-416).
- Transactional and OTP texts still need the super admin's switch for the business and a name approved for them with
  documents (owner's card, 22 Dec 2026, S-417).
- Still refused (the coordinator asked the owner whether to keep these; until they answer they stay): a badly formed
  name (more than 11 characters, or other characters), a generic or authority name ("Info", "Bank", "Police", a
  network's name), and another business's protected name or a look-alike of it.
- A route the super admin set to carry only listed names keeps doing so: that is how a network that only carries
  registered names keeps working.
- Registering a name (Sender IDs) stays, as an option: we ask the networks to carry it, so it is less likely to be
  changed or dropped. The screens say plainly that networks may change names they don't know.

## Why

The owner wants sending to start without waiting for approval. Networks in several countries (Nigeria, the US, the UK)
filter or rewrite unregistered names; that risk is the business's, and is stated on the Send screens.

## Risks the owner was told about

S-416 (sending as any phone number, which is how SMS phishing works and can get our routes blocked) and S-417
(transactional and OTP texts from undocumented names). The owner chose to limit both on 22 Dec 2026. Brands that aren't
platform customers can still be named by anyone unless the super admin protects them (S-416 rest).

## Undo

Restore `messaging.sender_ok` and `messaging.sender_allowed` from 0085 and drop the functions 0124 adds (listed in its
header). The gateway's own format check (`policy/SenderName.kt`) can stay: it refuses only names no network carries.
