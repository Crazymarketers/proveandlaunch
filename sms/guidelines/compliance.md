# Compliance

Rules that decide who gets a message, when, and from whom. Nigeria first; other countries go out through partners in
those countries and follow that country's rules as the partner states them.

## Message classes

Every message has a class, set by the sender and checked by us:

| Class | Meaning | DND | Hours | Lane |
| --- | --- | --- | --- | --- |
| OTP | One-time codes for the customer's own users | Delivered | Any time | First |
| Transactional (TXN) | Alerts the person expects: bank, order, appointment | Delivered | Any time | Second |
| Marketing (MKT) | Promotions and offers | Skipped for DND numbers | 08:00–20:00 Lagos time | Third |

Promotional wording on the transactional route is held for review, not sent (a customer cannot avoid DND by labelling
a promotion as an alert).

## Do Not Disturb (Nigeria)

- Marketing messages to a number on the DND list are skipped **before acceptance**, so they are never charged.
- Full and partial DND are both respected. Numbers learned as DND from partner rejections are remembered (as
  fingerprints, not raw numbers) and skipped next time.
- The DND list is refreshed on a schedule; the date of the copy used is stored with each campaign.

## Sender IDs

- Alphanumeric sender IDs must be registered for the business before use. An unregistered ID is refused with a plain
  reason.
- Protected sender IDs (banks, government, big brands, our own name) are blocked for anyone who is not their owner.
- Sender ID rules per country and network live in the database, set by the super admin.

## Content

- Content rules (block / hold / warn) are checked before acceptance, per country and network, by the super admin.
- Phishing patterns (links to bare IP addresses, look-alike brand names, "verify your account" with a link) always
  block.
- Matching is normalised (case, look-alike characters, spacing tricks) so simple disguises don't get through.

## Consent and opt-out

- Marketing needs consent. Each uploaded list records where consent came from; we keep that record.
- One opt-out list for the whole platform (`platform/privacy`). STOP-style replies add the number at once. An opted-out
  number is never sent marketing again by that business.
- Data protection: NDPA (Nigeria) and GDPR where the person is in the EU/UK. See `data-and-privacy.md`.

## Not allowed

- Sending as someone else, buying or selling number lists, and messages that break the law in the destination country.
- Any phone-number database for targeting by personal traits (dropped by the owner; needs a legal review if revived).
