# sales

The salesperson's workspace and the owner's sales setup: prospect search and lists, leads and pipeline, activity and
outcome tags, meetings, calls and texts, email sequences, saved signal searches, rep continuity and the AI assistant's
read model. A salesperson works their own leads; the owner sees and works everyone's.

## Public surface

`index.ts` is the only entry point for pages and other modules. Behind it:

| File | Purpose |
| --- | --- |
| `prospects.ts` | Search (through `integrations/prospects.ts` only), company detail, reveals (charged in credits), lists |
| `leads.ts` | Create leads, stages, outcome tags, notes, next steps, pipeline and the lead page |
| `export.ts` | The rows behind "Export everything": every lead, revealed contact and timeline entry |
| `import.ts` | Import the business's own leads (pasted CSV or spreadsheet rows): opt-outs and do-not-contact skipped, duplicates skipped, free, never sent to a data provider; ad leads carry the ad's experiment |
| `meetings.ts` | Book, move and cancel meetings on the rep's own calendar |
| `calls.ts` | Calls and texts from the sales app, with opt-out, do-not-contact and calling-hours checks first |
| `sequences.ts` | Enrol leads (or whole lists) in the business's email sequences |
| `signals.ts` | Saved signal searches that run on a schedule and collect new matches |
| `research.ts` | Draft lists from approved research buyer profiles, playbooks, attributing signals to experiments |
| `continuity.ts` | Move a rep's open leads to another rep, with a 30-day undo |
| `setup.ts` | The owner's sales setup screens and suppression list |
| `assistant.ts`, `audience.ts`, `insight.ts` | What the AI assistant, research and marketing may read (summaries, no contact details where not needed) |
| `common.ts`, `repo.ts`, `phone.ts`, `phrases.ts`, `erase.ts` | Shared plumbing, all SQL for the schema, helpers, deletion support |

## Tables (`sales` schema)

`companies`, `contacts`, `leads`, `activities`, `lists`, `list_members`, `meetings`, `notifications`, `playbooks`,
`saved_searches`, `saved_search_matches`, `suppressions`, `transfers`, `setup`, `event_receipts`.

## Events

Publishes `lead.created`, `lead.stage_changed`, `call.logged`, `outcome.tagged`, `deal.won`, `deal.lost`,
`meeting.*`, `prospect_list.*`, `signal_search.matched`, `leads.transferred`, `leads.transfer_undone`,
`sales.lead_signal`, `sales.objection_heard`, `privacy.opted_out`, `settings.changed`.

Consumes `call.completed` and `text.received` (`sales.call-events`), sequence and email events
(`sales.sequence-events`), `research.buyer_profile.approved` (`sales.research-profiles`) and sales signals for
experiment attribution (`sales.experiment-signals`). Every consumer records a receipt so a repeat changes nothing.

## Access

`sales.workspace` (owner and sales). Setup needs `business.settings`; continuity needs `team.manage` (owner).
Salespeople never see research data: approved playbooks carry no experiment, model or score.

Tests: `products/launch/tests/sales/`.
