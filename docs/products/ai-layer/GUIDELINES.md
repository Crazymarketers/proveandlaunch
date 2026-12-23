# AI layer: guidelines

**Status: approved by the owner 2026-12-12.** Rules marked *target* describe the structure being built in the order of
[`docs/ai-layer-map.md`](../../ai-layer-map.md) Part 4; until each step lands, they are not yet true in the code.

Read `docs/products/shared-rules.md` first. This file adds the rules for every piece of AI in the platform, whichever
product uses it. Where a product's guidelines say something stricter, the stricter rule wins.

## What the AI layer is

Everything that asks a model to write, read or decide: the sales assistant (call prep, follow-ups, replies, meeting and
call summaries), sales Autopilot (follow-up emails and texts, SMS replies, meeting proposals, stage changes), the
research model calls (brief autofill, use-case reader, panel plan, discussions, personas, persona chat) and the research
engines and media service, the agents in Run (planning, skills, reports), and, later, Marketing's SMS and email drafting.
It is shared by all four products like billing and identity, so it follows this file, not one product's file.

## Where the code lives

| Path | What |
| --- | --- |
| `shared/security/prompt-guard.ts` | The prompt-injection guard every product uses (clean, neutralise, fence, keep cited, scrub drafts) |
| `platform/ai/` | Sales assistant, Autopilot, the answer check (`check.ts`), the assistant's model port. *Target:* the one gateway, guard, autonomy ladder and approvals inbox for every product |
| `products/prove/research/llm-json.ts`, `platform/integrations/research-model.ts` | Research model client (a caller of the gateway) and its console settings |
| `products/run/agents/` (`policy.ts`, `masking.ts`, `planner.ts`, `orchestrator.ts`) | Agents' policy check, Presidio masking, planner and job runner |
| `engines/`, `engines/media`, `services/agents-orchestrator` | Model work that runs outside the Worker |

## Rules

1. **One way in.** The sales writer's and research's live calls go through the gateway (`platform/ai/gateway.ts`), which runs them
   through the provider runtime (deadline, retries, breaker, pause switch, call log). *Target:* every model call goes through the AI layer's gateway, which picks the adapter, holds and
   settles credits in the ledger, applies the business's AI budget, times out, retries, breaks the circuit and falls
   back to a second model or the demo writer. No module adds its own model client.
2. **Keys stay in the vault.** Model keys are entered on the super admin console, stored encrypted and shown masked.
   Engines and services get a key per run, never their own copy.
3. **Only this business's data.** A prompt is built inside one RLS transaction from data the caller may read. Contact
   details are never sent to a model; personal data goes to an outside model only after masking, and health or legal
   data only to a BAA-signed or self-hosted model.
4. **Untrusted text is fenced.** Anything a person, page, email, transcript or document wrote is cleaned,
   instruction-like text is removed, and the rest is fenced in a randomly named tag the model is told never to obey.
5. **Answers are checked before anyone sees them.** Fixed schema, every claim cites a real source, lengths capped,
   contact details and links not in the source data removed. Nothing usable means "try again", never a raw answer.
6. **A person approves every send.** Auto-send is off (owner's decision, 2026-12-06). Drafts wait in an approvals
   queue; money, legal, clinical and hiring actions never go above Recommend. *Target:* one approvals inbox and one
   autonomy ladder for every product.
7. **Labelled as AI.** Every AI output says so to the person who reads it. Businesses never see a model or provider
   name; only the super admin console does.
8. **Everything is recorded.** Who asked, the purpose, the model, the sources cited, the credits, and who approved or
   rejected it. Events carry ids only. Every decision a person makes on AI work reaches learning
   (`learning.ai_decisions`, read with `aiFeedback()`), so a new kind of AI draft must publish its approve / edit / reject.
9. **Learning closes the loop.** Research findings reach sales prompts (approved playbooks), outcomes and AI decisions
   reach learning, and learning grounds research personas. A new AI feature names which events it publishes and reads.
10. **Heavy work is a job.** Model calls run in background jobs, never while a person's request waits, except a single
    draft a person asked for.

## Checks every change must pass

On top of shared rules section 6:

- A prompt-injection test with instruction-like text in every untrusted field the change adds.
- A test that the answer check rejects an uncited claim and a contact detail not in the data.
- A tenant-isolation test: one business's data never appears in another's prompt.
- A cost test: the ledger entry is written in the same transaction as the saved answer.
- The `security-officer` agent or `/security-review` for any change to the guard, the gateway, keys or autonomy.

## History

| Date | What changed | Why | PR |
| --- | --- | --- | --- |
| 2026-12-12 | Added this file and the AI layer map; approved the same day with the whole plan (R1–R10) | The owner asked whether the AI that works across the app had its own rules and how every product talks to it | 98 |
| 2026-12-13 | AI gateway part 1: every live sales-assistant model call runs through the provider runtime (deadline, retries, breaker, console pause, incident, call log per business and purpose) | A model outage was invisible on the console and every request waited out its own timeout (map R4) | 101 |
| 2026-12-14 | AI gateway part 2: research's model calls (brief, use case, panel plan, discussions, personas) go through the gateway; each business gets at most 30 research calls a minute, and a business's own refused requests never pause research for others | Research calls were invisible on the console and had no breaker (map R4) | 102 |
| 2026-12-14 | AI gateway part 3: the owner can set a monthly AI cap on Billing (no cap by default); paid AI drafts and call summaries stop before the model is asked once it's reached, with a warning at 80% | Owner's choice 2026-12-14, so an owner controls their AI spend (map R4) | 103 |
