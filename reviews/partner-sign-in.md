# "Sign in with <partner>" on Console → Integrations

Built 2026-12-06. The super admin connects the platform's own partner account by signing in, instead of pasting an API
key. Code: `platform/integrations/platform-oauth.ts`, `platform/integrations/adapters/platform-sign-in.ts`, callback
`app/api/console/oauth/[provider]/callback`, card in `app/console/integrations/[key]/PartnerView.tsx`. Migration
`0063_platform_sign_in.sql`. Tests: `platform/tests/integrations/platform-sign-in.test.ts`.

## Which partners offer it (checked against their own docs and SDKs, 2026-12-06)

| Partner | Sign-in for the platform's account | Notes |
| --- | --- | --- |
| Resend | Yes | OAuth 2.1, PKCE required, scope `emails:send` only. Resend must pre-register our client. |
| Telnyx | Yes | OAuth 2.0 + PKCE, confidential client created in the Telnyx portal. |
| Apollo | Yes, after approval | Partner apps only: Apollo must approve the app first. Until then the button says "Not set up". |
| Google, Microsoft, RingCentral | No change | The console holds our app's client secret, which is what lets each person sign in. People already sign in with these in their own settings. |
| Stripe | No change | The platform key stays a Worker secret. Businesses already connect their own Stripe with Stripe Connect. |
| Lusha, TheirStack, Treg, Saleshandy, AI models | No | API keys only. Copy and paste stays. |

## Setting one up (person)

1. Create the OAuth app at the partner with the callback address `APP_URL/api/console/oauth/<Resend|Telnyx|Apollo>/callback`.
   - Resend: ask Resend to pre-register a confidential OAuth client (Resend has no self-service form yet).
   - Telnyx: Portal → OAuth clients → new confidential client, grant types authorization code + refresh token, PKCE on.
   - Apollo: Settings → Integrations → API → OAuth registration, then wait for Apollo's approval.
2. In Cloudflare, add the two secrets: `RESEND_OAUTH_CLIENT_ID` / `RESEND_OAUTH_CLIENT_SECRET`, `TELNYX_OAUTH_CLIENT_ID` /
   `TELNYX_OAUTH_CLIENT_SECRET`, or `APOLLO_OAUTH_CLIENT_ID` / `APOLLO_OAUTH_CLIENT_SECRET`.
3. Apply migration 0063 on Supabase (as the owner role) before deploying.
4. Console → Integrations → the partner → "Sign in with <partner>", give a reason, approve at the partner.

## How it behaves

- Calls to the partner use the sign-in when it is active, otherwise the pasted key. A pasted key can stay as a fallback.
- Access tokens are renewed on use (five minutes before they expire) under a row lock, and weekly by the scheduled job so
  refresh tokens with a sliding expiry (Resend: 60 days) never lapse.
- If the partner refuses a renewal, the card turns red ("Sign in again"), the audit log records it and
  `integration.connection_expired` is raised; later calls use the pasted key if there is one.
- Sign-out ends the grant at the partner (Resend; best effort) and wipes the tokens. The row stays as a record.

## Security (ASVS L2)

- Super admin only, checked on the server at start, callback, check and sign-out.
- State, PKCE verifier and audit reason in an encrypted `__Host-` cookie (HttpOnly, Secure, SameSite=Lax, 10 minutes),
  bound to the super admin and the partner. The start is a server action (origin-checked, reason in the body).
- Code swapped server-side; client secrets are Worker secrets. Tokens encrypted with `VAULT_ENCRYPTION_KEY`, bound by AAD
  to partner and column. Nothing returns, logs or audits a token.
- `integrations.platform_connections`: forced RLS, platform only; the app role has no DELETE; a signed-out row can't hold
  a secret (check constraint).
- Every sign-in, sign-out, check and expiry is audited in the same transaction.

## To confirm on staging (couldn't be reached from the build environment)

- Resend: the exact authorize path (`https://api.resend.com/oauth/authorize`) and that the revoke endpoint takes a refresh token.
- Telnyx: which scope names the client needs for calls, numbers and messaging (set `TELNYX_OAUTH_SCOPES` if the default
  grant isn't enough), and that an OAuth access token works on the v2 call-control and messaging endpoints.
- Apollo: whether the token endpoint takes form or JSON, and its refresh token behaviour, once the app is approved.
