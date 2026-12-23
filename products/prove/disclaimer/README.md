# disclaimer

The AI simulation disclaimer, per person. Everyone who can run research accepts the current version before their first
experiment in a business, and again whenever the version changes. The research module calls `assertCurrentConsent`
inside its own transaction, so the rule holds on the server whatever the screens show.

## Files

`index.ts` (`consentStatus`, `acceptDisclaimer`, `assertCurrentConsent`), `text.ts` (the disclaimer and the Terms
page, placeholder wording until a lawyer reviews it), `fingerprint.ts` (SHA-256 of exactly what was agreed to, stored
with each acceptance).

## Tables (`disclaimer` schema)

`acceptances`.

## Access

`research.workspace`. Every acceptance is audited. Tests: `products/prove/tests/disclaimer/`.
