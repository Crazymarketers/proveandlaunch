# 0007: Switches at every level, and one person with several jobs

Date: 2026-12-22. Status: accepted (owner, 22 Dec 2026). Replaces the "services only take access away" rule of
0002-per-person-services and adds to 0001 (roles). Migration 0125.

## Context
The owner asked, in their words: "super admin can turn on or off what the reseller can see, reseller can turn on or off
what the companies can see, the company can turn on or off what the users can see", so that products can be released as
they are completed. Then: "what the staff or department sees depends on a button that we switch on or off; all these
people can be one person based on the feature we switch on or off".

## Decision
**Parts.** `platform/identity/parts.ts` lists every part of the platform, with the menu's own keys. Four switches stand in
a line, and each only takes away from the one above:

| Level | Who switches | Where |
| --- | --- | --- |
| Release: on, soon or hidden, for everyone | Super admin | Console → Releases & switches |
| One business (a reseller or a company) | Super admin | The same page |
| A reseller's customers, all or one | The reseller's owner | Messaging → Credits → Customers |
| One person | The company's owner | Team → person |

- A company without a reseller takes its switches straight from the super admin.
- What is off is stored, not what is on. So something newly released reaches everyone below unless a level said no.
- Billing, settings, team, activity, support and the wallet belong to no part. Nobody can be switched out of paying or
  asking for help.
- Off is refused on the server: the page, the permission, the action behind it, the messaging gateway and the scheduled
  jobs. Hiding the menu entry is only a courtesy.
- A part that isn't built can't be released.
- Suspending a reseller stops the reseller's own choices, never the super admin's.

**Jobs.** An owner can switch on a department someone's role isn't in. That gives them that department's role as well
(`identity.users.also_roles`), at the level the owner picks. Each request runs as exactly one of their roles, chosen by
the section it is for, so permissions and the database's department policies stay as they were.

- Only the person's owner gives jobs, never to themselves. Owner and super admin can't be given this way.
- A changed main role starts clean: services, parts and extra jobs are cleared by the database.
- Nobody approves their own work, whatever jobs they hold: approval compares people, not roles.

## Not included
AI agents and reselling stay with the business's owner: agents have no staff role yet, and reselling moves money. An owner
with everything on already sees all of it in one login.

## Considered
- One role that means "everything": rejected, because department policies in the database would have to be loosened.
- A list of what is on: rejected, because every release would need each level to act before anyone saw it.

## Undoing it
The undo steps are in the header of migration 0125. People keep their main role; extra jobs and switches are lost.
