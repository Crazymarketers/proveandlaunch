# voice

Our own voice network: we connect straight to telcos and carriers and sell calling to businesses (call center blueprint
v2, `docs/call-center-blueprint.md`, approved 2026-12-20). This is step 1 of 9: the data the network is run from and the
super admin console for it. The SIP servers (Kamailio, rtpengine, FreeSWITCH, jambonz) come in step 2 and read their
routing from here; rating and balances in step 3; the call center app on top from step 5.

## Boundaries

- Owns the `voice` schema. Never reads another module's tables; business names come from
  `modules/identity/directory` (`listTenants`, `getTenant`).
- Carrier names, hosts, costs and routes are platform-only (RLS `platform_only`). Businesses never see them (rule 4).
- `voice.limits` is the one tenant table: the super admin writes it; a business reads only its own row
  (`businessLimits`).
- Carrier passwords are vault-encrypted and bound to the trunk id (`voice.trunk:<id>`); only `hasSecret` is ever read back.

## Files

| File | What |
| --- | --- |
| `money.ts` | Prices as integer micro-units, parsed from text (no float drift), formatted honestly, converted to USD by dated rate |
| `prefix.ts` | E.164 digits and longest-prefix matching |
| `ratedeck.ts` | Reads a carrier's CSV deck whole (every bad line listed, nothing half-loaded) and diffs it with the live deck |
| `route.ts` | Orders trunks for a destination (least cost / best answer rate / fixed, max 3 tries) and the margin check |
| `network.ts` | Data access, every function takes the caller's `Queryable` |
| `commands.ts` | Console commands: `platform.voice.manage`, one transaction, audit entry in the same transaction |
| `console.ts` | Everything `/console/voice` shows |

## Tables (migration 0115)

`trunks`, `rate_decks`, `rates`, `route_rules`, `price_lists`, `prices`, `fx_rates`, `numbers`, `limits`.
Money columns are micro-units of the row's own currency.

## Rules the code enforces

- A trunk goes live only with a live rate deck. A deck goes live only after the super admin accepts it.
- A trunk in another currency is never used until that currency has an exchange rate (never guessed).
- A sell price must beat the dearest trunk a call to that prefix could fail over to.
- Trunk SIP addresses must be public (no loopback, private or metadata addresses).
- Predictive dialing is off and premium-rate numbers blocked for every business unless the super admin changes it.

## Events

None yet. Step 3 (rating) publishes call-rated events for billing.

## Permissions

`platform.voice.manage` (super admin only).

## Tests

`tests/voice/pricing-rules.test.ts` (pure rules), `tests/voice/network.test.ts` (commands, audit, RLS on limits);
`tests/db/rls.test.ts` lists every voice table.
