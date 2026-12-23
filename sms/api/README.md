# SMS API codes

`codes.json` is the one list of answer codes for the SMS HTTP API. Each code has a word (`no_credit`) and a stable
number (`3001`), grouped by thousand so a customer can handle a whole range at once:

| Range | Group |
| --- | --- |
| 1000s | Sign-in and access |
| 2000s | The request |
| 3000s | Money |
| 4000s | A number was refused |
| 5000s | Our side |

Why numbers as well as words (owner's decision, 21 Dec 2026): customers moving from older bulk SMS APIs are used to
quoting a number to support; developers handle the word. Both stay the same for good.

Who reads it:

- The public reference page `/developers/sms-api` (through `products/messaging/messaging/api-reference.ts`).
- The gateway, which puts `number` beside `code` in every error it answers.
- `products/messaging/tests/messaging/api-reference.test.ts`, which fails when the gateway answers a code that isn't listed here, with a
  different HTTP status, or when a delivery error, status or endpoint is missing from the reference.

Rules: never renumber or reuse a code, add new ones at the end of their group, and set `live` to `true` only once the
gateway really answers it (the page marks the others "Coming soon"). No partner names: the repository is public.
