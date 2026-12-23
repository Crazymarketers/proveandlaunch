# SMS security rules

The gateway holds two things criminals want: other people's phone numbers and the ability to send messages on someone
else's credit. Assume every byte from a client, a partner or the network is hostile. Standard: OWASP ASVS Level 2 and
the shared rules, plus the points below.

## Logins and keys

1. **SMPP logins** are issued by us, never chosen by the customer: random 8 characters (the SMPP 3.4 maximum), shown
   once, stored only as an Argon2id hash in the app's format. Each login has a **required** IP allow-list (empty means
   nobody), a cap on open connections and a speed limit.
2. **HTTP sign-ins** (decision 0004): each person's SMS username and the owner-set SMS password, HTTP Basic over
   TLS, never in a URL. Used only from addresses the owner listed, or from any address only when the owner chose
   that for the person (audited), because an 8-character password is far weaker than a key. Old **HTTP API keys** are random, at least 32 bytes, shown once, stored as a hash, sent only in the `Authorization`
   header (never in a URL), with scopes (send, read reports, manage) and an optional IP allow-list. Keys can be
   rotated with an overlap period and revoked at once.
3. **Every login failure looks the same** to the caller: the same status, the same work done. The reason goes only to
   our own log.
4. **Lockout and caps**: failed attempts lock an address, and a login only from addresses it allows (strangers must
   not be able to lock a business out). For HTTP sign-ins, failures count per address, per address and username, and per
   username only from addresses that haven't signed in lately; unknown usernames count the same, so a lockout never
   confirms that a name exists (S-339). Connections are capped in total, per address (IPv6 per /64) and per login.
5. **Partner credentials** (our logins at upstream providers) live encrypted in the vault, are never logged, and are
   shown only masked (`ab••••yz`). They have their own validator because SMPP passwords are short.
6. **TLS** is required for customer connections in production, except partners on a private tunnel. TLS 1.2 or 1.3
   only.

## Untrusted input

7. Check sizes **before** reserving memory: PDU length, message length, upload size, number of recipients, JSON
   bodies. Every queue and map has a cap.
8. Parse strictly: unknown `data_coding`, impossible part numbers, malformed numbers and bad JSON are refused with a
   clear status, never guessed at.
9. Message text is data. It never reaches a shell, SQL string, HTML page or AI prompt without the matching escaping
   and guards (`platform/ai/guard.ts` for AI).
10. Delivery reports and replies from partners are untrusted too: match them to our own message ids, ignore anything
    that doesn't match, and never let a partner's text change a business's data except the message status.

## Abuse and fraud

11. **SMS pumping** (bots triggering messages to premium ranges) is the largest money risk: per-business limits on
    new countries, sudden volume and destinations, and a platform kill switch per country and per business.
12. **Sender ID abuse**: only sender IDs registered to that business; bank, government and network names are
    protected and refused for anyone else.
13. **Content**: phishing patterns are always blocked, whatever the rules say.

## Access to data

14. Every tenant table has `tenant_id` and forced row-level security; the gateway connects with its own database role
    that cannot bypass it. Platform-only tables (partners, routes, cost prices) are readable only by the platform.
15. Super admins see masked numbers and no message text by default. Unmasking needs a reason, is time-limited and is
    audited. Businesses see only their own data.
16. Every sensitive action (issuing or revoking a login or key, changing a route, price, rule or limit, refunding,
    unmasking) writes an audit entry in the same transaction, with who, what and why.

## Secrets and operations

17. No secret in the repo, in logs, in URLs or in error messages. Configuration comes from environment variables.
18. The gateway exposes only its SMPP ports and the HTTP API. Health and admin endpoints listen on private addresses.
19. Containers run as a non-root user. Dependencies are pinned; new ones need a licence and vulnerability check.

## Checklist before merging

- [ ] Can anyone send, read or change something they shouldn't, through any path (SMPP, HTTP, database, console)?
- [ ] Is every input size-checked before use, and every queue and map capped?
- [ ] Do all login failures look the same from outside?
- [ ] Is there an audit entry for every sensitive action, in the same transaction?
- [ ] Are numbers, text, passwords and keys kept out of logs, URLs and errors?
- [ ] Ran the `security-officer` agent for logins, keys, money, routing or data changes; findings in `docs/findings.md`.
