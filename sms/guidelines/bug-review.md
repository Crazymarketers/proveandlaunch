# Bug review

Before every pull request, read your own diff as a stranger would, with this list. Then, for changes to logins, keys,
money, routing or stored data, ask the `security-officer` agent for a review and record findings in `docs/findings.md`.

## Questions to ask of every change

**Messages**
- Can a message be lost? (crash after accept, before it is saved; partner accepts but we never store the id)
- Can a message be sent twice? (retry after a timeout where the partner did accept; failover after the first partner
  already sent it)
- Can a message be charged twice, or sent without a charge?
- Is the delivery report matched to the right message even if it arrives before the submit response, late, twice,
  or with the id in a different format (hex vs decimal)?

**Limits**
- What happens at the cap? Is there a cap? What does the customer see?
- What happens when a partner is slow, silent, or throttles us?

**Text**
- GSM-7 escape characters (`{ } [ ] ~ \ | ^ €`) count as two. Are they split across parts?
- Does a long message's part count match what we charge?

**Numbers and time**
- Are numbers normalised before comparison (DND, opt-out, duplicates)?
- Are promo hours checked in Lagos time, not server time?
- Are money amounts integers in minor units with a currency attached?

**Security**
- Can someone send as another business, use another business's sender ID, or read its messages?
- Does any log line contain a full phone number, message text, password or key?

## When a bug is found after merge

1. Add it to `docs/findings.md` (or the problem list) with an owner.
2. Write a test that fails because of it.
3. Fix it, run every check, and link the finding in the pull request.
4. Add a History line to the Marketing guidelines.
