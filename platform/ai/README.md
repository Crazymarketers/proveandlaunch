# ai

The AI sales assistant: call prep, follow-up drafts, meeting and call summaries, hot-lead flags and next actions.

## How it stays safe

- **Only this business's data.** Facts are read through the sales module inside one RLS transaction (`context.ts`),
  including the approved research playbook when the lead came from a research list (objections, approved answers and
  messaging; never the research itself).
  Contact emails and phone numbers are never sent to the model.
- **Prompt-injection guard** (`shared/security/prompt-guard.ts`, shared by every product): imported text is cleaned, instruction-like text is removed, and what is left
  is fenced in a randomly named tag the model is told never to obey.
- **Answers are checked** (`check.ts`): schema first, every point must cite a real source, lengths are capped, and
  contact details or links that aren't in the lead's own data are removed. Nothing usable left means "try again".
- **Nothing is sent.** Drafts wait for the rep; approving logs it and hands the rep a ready-to-send email.
- **Rate limited** per rep per hour. Charged in credits only when a checked answer is saved, and only by the live writer (the demo writer is free).

## Files

`index.ts` (actor functions), `model.ts` (the model port: demo or live, never a provider name), `adapters/mock.ts`
(demo writer, no network), `adapters/anthropic.ts` (live writer, no tools, JSON schema answers), `schemas.ts`,
`hot.ts` (rule-based hot-lead scoring), `repo.ts` (the module's table), `gateway.ts` (the one door for model calls:
every live call runs through the integrations runtime with a deadline, retries, the circuit breaker and the console's
pause switch, and is logged per business and purpose; the demo writer skips it).

## Tables (`ai` schema)

`suggestions`.

## Events

Publishes `ai.suggestion_created`, `ai.draft_approved`, `ai.draft_rejected` (with `via`: assistant or Autopilot, and
`edited` when the person changed the wording; learning counts them).
Consumes `call.transcribed` (`ai.call-summaries`) to queue a call summary for the rep.

## Access

`sales.workspace`. Tests: `platform/tests/ai/`.
