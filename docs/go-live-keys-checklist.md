# MiroFish Go-Live Keys Checklist

Dec 6, 2026 · Ajibola

Swap every integration from test to live keys, one provider at a time. Start the slow approvals today, because some take days or weeks.

## Before you start

Live keys go in one of two places, never anywhere else:

- **Super admin → Integrations** in the live MiroFish site, for any provider that screen has a key field for. Paste the key, save, then click **Check key**.
- **Vercel → Project → Settings → Environment Variables → Production**, for anything the screen doesn't take (webhook secrets, OAuth client secrets, AI keys). After changing these, redeploy.

Rules:

- [ ] Never paste a live key into a chat, email, doc or code file, including this chat
- [ ] Change one provider at a time, then check it before moving on
- [ ] Keep the test keys in the staging environment so staging keeps working
- [ ] Turn on two-factor sign-in on every provider account
- [ ] Set a spending limit or low-balance alert on every paid provider
- [ ] Write down in the Rulebook's provider register: date switched, plan, monthly limit

## Start today: the slow approvals

These need approval from the provider or the phone carriers, and can take from a few days to a few weeks. Start them now and do the rest while you wait.

**Telnyx texting (A2P 10DLC)**

- [ ] Telnyx portal: complete account verification and add billing
- [ ] Register your business as a Brand (legal name, EIN, address, website)
- [ ] Register a Campaign: describe the use (sales follow-up), paste sample messages, and explain how people opt in and how to opt out (STOP)
- [ ] Wait for approval before sending any text from the live app. Calls can go live before this

**RingCentral production app**

- [ ] RingCentral Developer Console: open your app and request to move it from sandbox to production (RingCentral calls this graduation)
- [ ] Set the production redirect URL to your live domain, e.g. `https://yourdomain.com/api/integrations/ringcentral/callback`
- [ ] Once approved, copy the production client ID and client secret

**Google Calendar app**

- [ ] Google Cloud Console → OAuth consent screen: add your live domain, privacy policy and terms links, logo
- [ ] Add the production redirect URL
- [ ] Publish the app and submit it for verification, since calendar access is a sensitive permission

**Microsoft 365 calendar app**

- [ ] Microsoft Entra → App registrations: add the production redirect URL
- [ ] Complete publisher verification so users don't see an unverified-app warning
- [ ] Create a production client secret and note when it expires

## Billing, AI and platform email

**Stripe** (the key check was green; confirm it's the live key, not test)

- [ ] Stripe dashboard: switch off Test mode at the top right and confirm the account is activated (business details, bank account)
- [ ] Recreate your plans, seats and credit packs as live Products and Prices (test products don't carry over)
- [ ] Developers → API keys: copy the live secret key (starts `sk_live_`) and publishable key (`pk_live_`)
- [ ] Developers → Webhooks: add an endpoint for your live domain, select the same events as test, copy the signing secret (`whsec_`)
- [ ] Put the keys and signing secret in Integrations or Vercel Production, redeploy, then click Check key
- [ ] Make one real low-cost purchase with your own card, then refund it

**AI providers** (Claude API and any other model the engines use)

- [ ] Create a production API key, separate from development
- [ ] Set a monthly spending limit and an alert at 50% and 80%
- [ ] Put the key in Vercel Production and in each engine service's production environment
- [ ] Run one small experiment per model and confirm the cost shows in the cost dashboard

**Resend** (invites, password resets, alerts)

- [ ] Add and verify your sending domain (DNS records for SPF, DKIM, DMARC)
- [ ] Create a production API key with sending access only
- [ ] Put it in Vercel Production, redeploy
- [ ] Send yourself an invite and a password reset; confirm they land in the inbox, not spam

## Data providers

The same five steps for each: paid plan, live key, paste, check, test one lookup.

| Provider | Plan and terms to confirm | Key goes in |
|---|---|---|
| Apollo | Plan with API access and enough credits; written OK on storing data and letting your clients use it (partner or reseller terms) | Integrations → Apollo |
| Lusha | API plan and credits; same data-use confirmation | Integrations → Lusha |
| TheirStack | API plan and credits; confirm webhook or saved-search limits | Integrations → TheirStack |
| Treg | Account funded; confirm which tools you'll call | Integrations → Treg |

For each provider:

- [ ] Upgrade to the paid plan and turn on low-balance alerts
- [ ] Create a production API key (name it "MiroFish production")
- [ ] Paste it in Super admin → Integrations, save, click Check key
- [ ] Run one real lookup from the sales screen; confirm the credit cost shown matches the credit ledger
- [ ] Record the plan, data-use answer and date in the provider register

Switch Apollo first and check the fallback: turn Apollo off for a minute and confirm Lusha answers instead, then turn Apollo back on.

## Communication

**Saleshandy** (each client usually connects their own account)

- [ ] If you offer a platform account: create a production API key and paste it in Integrations → Saleshandy, then Check key
- [ ] Point Saleshandy webhooks at your live domain (sent, opened, clicked, replied, bounced, unsubscribed, outcome changed)
- [ ] Connect one test client account from Company settings; push one prospect into a sequence; confirm a reply and an unsubscribe show on the lead timeline

**Telnyx** (built-in dialer)

- [ ] Buy the live phone numbers you need
- [ ] Create a production API key and copy the public key used to verify webhooks
- [ ] Set the call and message webhook URLs to your live domain
- [ ] Put the keys in Integrations → Telnyx (or Vercel Production), redeploy, Check key
- [ ] Make one real call from a lead: hear the recording notice, confirm the recording, transcript and summary land on the timeline
- [ ] Texting stays off until the 10DLC campaign is approved

**RingCentral** (clients who already use it)

- [ ] After graduation: put the production client ID and secret in Vercel Production, redeploy
- [ ] Connect your own RingCentral user from settings; place one click-to-call; confirm the call log and recording appear
- [ ] Remind clients to turn on RingCentral's automatic recording announcement

**Google and Microsoft calendars**

- [ ] After approval: put the production client IDs and secrets in Vercel Production, redeploy
- [ ] Connect your own calendar; book one meeting from a lead; move it and cancel it; confirm the timeline updates each time
- [ ] Set a reminder before the Microsoft client secret expires

## Final switch-over check

When every provider above is ticked, paste this into Claude Code in the proveandlaunch project:

```
All integrations now use live keys in production. Without printing any key or secret, check the live environment:
1. For every integration on the super admin Integrations screen, run its key check and report pass or fail.
2. Confirm no test keys (sk_test_, sandbox URLs, test client IDs) remain in the Production environment variables, and that staging still uses test keys.
3. Confirm every webhook endpoint points at the live domain and verifies signatures.
4. Confirm spending limits and low-balance alerts exist for each paid provider, and that the super admin gets alerts.
5. Run the Integration Rulebook go-live checklist for each provider.
6. Run one end-to-end test on production with my own test company: data lookup, email sequence, call, meeting, Stripe purchase and refund, invite email.
Give me a pass/fail table and fix anything that fails.
```

- [ ] All key checks green
- [ ] No test keys in Production
- [ ] Texting enabled only after 10DLC approval
- [ ] Google and Microsoft apps verified before inviting clients
- [ ] Lawyer has reviewed terms, privacy policy, recording consent and the simulation disclaimer
