# Company email account (Google Workspace / Microsoft 365) — design and security review, 2026-12-06

**What it does.** The owner of a business (with their IT admin) connects the company's Google Workspace or Microsoft
365 once on Sales setup → Email & deliverability. Everyone in the business who hasn't connected a mailbox of their own
then emails leads from their own work sign-in address through that account. A person's own mailbox still wins.

**Code.** `platform/integrations/company-mail.ts` (connect, check, disconnect, sending tokens), `adapters/company-mail.ts`
(provider calls), `adapters/outlook-mail.ts` (app-only mode on `/users/{address}`), `mailbox.ts` (send and reply paths),
routes `app/api/company-mail/[provider]/start|callback`, `components/sales/CompanyMailCard.tsx`, migration
`0064_company_mail.sql`, tests `platform/tests/integrations/company-mail.test.ts`.

## How each provider is connected (checked against provider docs 2026-12-06)

| | Google Workspace | Microsoft 365 |
|---|---|---|
| Who connects | A Workspace super admin or delegated admin | A Global Administrator or Privileged Role Administrator |
| Proof of organisation | `hd` claim in the id_token from Google's token endpoint | `tid` claim in the id_token from Microsoft's token endpoint |
| Proof of admin | Their own directory record (`isAdmin`/`isDelegatedAdmin`), read with their own token (`admin.directory.user.readonly`) | `wids` claim (needs the Entra app manifest `groupMembershipClaims: "DirectoryRole"`); absent = refused |
| Org-wide approval | Admin adds our service account client id + `gmail.send` in Google Admin → Domain-wide delegation | Admin consent page for that tid only (`/{tid}/v2.0/adminconsent`), application permissions Mail.Send + Mail.Read |
| Sending token | JWT bearer per person (sub = their address), signed with the service account key (WebCrypto RS256) | Client credentials per organisation, used on `/users/{their address}` |
| Replies | Not read (gmail.send only) | Read (Mail.Read), same reply job as personal Outlook |

## Security (ASVS L2)

- Owner only (`integrations.connect`) on the server at every step; RLS restrictive policies also limit writes to the owner;
  staff see the row only in an owner-approved support session.
- State, PKCE verifier and the proven tid in an encrypted `__Host-` cookie bound to business + owner + provider + step,
  10 minutes. The tid/domain never come from the browser; Microsoft's consent answer must name the proven tid.
- One organisation/domain per business across the platform (unique index), checked before saving too.
- A person sends only as their own sign-in address; for Google it must be on the connected domain; Graph refuses addresses
  outside the organisation; the Outlook adapter refuses a `from` other than the token's mailbox.
- No token stored; in-memory cache under an hour, cleared on connect/check/disconnect/refusal.
- Audit: `company_mail.connected`, `.checked`, `.disconnected`, `.refused`; `mailbox.email_sent` records `viaCompany`.

## Residual risks (accepted)

- A domain/organisation admin can create ProveAndLaunch logins for any address in their own domain and send as it. They
  already control those mailboxes, so this adds no power they lack.
- Microsoft orgs can narrow which mailboxes our app reaches with an Exchange application access policy / RBAC for
  Applications; we recommend it in the setup notes but don't require it.
- `wids` in the id_token depends on the Entra manifest setting; without it Microsoft connects fail closed (staging check).
