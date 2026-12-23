# research

A business runs a brief past one of the research models and gets back one standard `ResearchResult`, whichever engine
ran it. The engines themselves run as separate services (see `engines/README.md`); this module is the app side.

## The flow (same for every model)

`index.ts` is the module's front door. The experiment flow itself lives in `experiment/`, one file per stage:
`lifecycle.ts` (create, edit, list, cancel), `workspace.ts` (what the screens read), `focus-group.ts` (evidence and
personas), `cost.ts` (the estimate and held credits), `running.ts`, `variants.ts` (desired-outcome runs), `after-run.ts`,
`handoff.ts` (to sales and learning), `feedback.ts` (what real customers said) and `jobs.ts` (background work), with
shared limits and helpers in `common.ts`. Split 2026-12-21 (finding F-102); `index.ts` exports exactly what it did
before.

`createExperiment` (draft) → `prepare` (evidence gathered, personas drafted, focus group proposed) → a person edits and
approves the focus group → `estimateCost` → run with the accepted estimate (credits held) → the engine runs the protocol
→ the result is validated (schema, protocol, citations), stored, saved as a prediction, compared with other models in
the same study, and unused credits are returned.

## Models and engines

| Model (what a business sees) | Model type | Engine adapter |
| --- | --- | --- |
| Ad | `ad_test` | `adapters/tinytroupe.ts` |
| Idea | `idea_test` | `adapters/concordia.ts` (+ `models/idea-test/`) |
| Reaction | `reaction` | `adapters/mirofish.ts` (over `adapters/http.ts`) |
| Market | `market` | `adapters/agentsociety.ts` (over `adapters/http.ts`) |
| (not offered to businesses) | `buyer_panel` | demo engine `adapters/mock.ts` |

Any model whose engine service isn't configured (URL and service token) runs on the demo engine. `engine.ts` picks the adapter. Which engine ran is never shown to a business (`ports.ts` scrubs engine names).

## The shared research layer

`evidence.ts` (dated, linked evidence E1, E2...), `personas.ts` (persona writer), `profiles.ts` (cost estimate and focus
group size per model), `protocol.ts` (stages every run follows), `checks.ts` and `validation.ts` (result checks and
cross-model comparison), `limits.ts` (plan limits), `figures.ts` (public country figures), `outcomes.ts` and
`outcome-target.ts` (desired-outcome rounds), `chat.ts` (ask personas a question after a run), `ad-images.ts` and
`ad-guard.ts` (ad test inputs, images encrypted per business), `results-page.ts`, `results-view.ts`, `exports.ts`,
`console.ts` (super admin engine console). Data access is in `repo.ts`, `layer-repo.ts` and `repo-outcomes.ts`.

## Media: research that sees and listens

`media/formats.ts` (accepted types by real bytes, size limits, refused formats with a clear message),
`media/store.ts` (uploads in encrypted 8 MB parts, R2 or database, 90-day delete, abandoned uploads cleared after a
day) and `media/actions.ts` (permission-checked, audited actor functions). The media service (step 2) checks each file
again in a sandbox, then writes `creative_evidence` (`media/analysis.ts`, run by the scheduled jobs route).
`media/facts.ts` shapes that record for an engine: text only, guarded like ad copy, no pictures, no tool names.

Ad test with video and audio (step 3): `video` and `audio` ads carry `mediaAssetId`. `createExperiment` checks the file
is the business's own and of the right kind; `run` waits until every file is ready (or names why one was refused).
The TinyTroupe adapter sends a video's storyboard as its picture plus what was seen and heard; personas answer extra
questions (first 3 seconds, sound off, brand recognition, where they'd stop) and an expert critic scores every ad on
the 0-5 rubric (`CRITIQUE_WEIGHTS` in `ad-test.ts`). Results carry `adTest.ads[].critique` and `.media` (timestamp
feedback), both optional so older results still read.

Other models (step 4): the Idea test (`inputs.media`: product photos, packaging, landing pages, demo video) and the
Reaction test (`inputs.media`: the post's pictures, video or sound) take up to 5 files. `media/evidence-source.ts`
registers a `media` evidence source: each file becomes one guarded `business_data` item (on-screen words, price or
offer shown, scenes, speech), so personas are drafted with it and every engine can cite it. Prepare and run wait
until every file is ready. The Market model takes no files (its inputs are numbers); a price seen in a file is offered
by the smart brief instead. Persona chat about frames waits for a real engine to support follow-up questions (only
the demo engine does today).

Smart brief (step 5, `brief/`): a business describes itself (typed, or spoken answers uploaded with purpose "voice"),
gives its website, audience and files; `suggestBrief` asks the media service's `brief` scenario for every field
(`brief/fields.ts`: offer, price, B2B/B2C, goal, industries, segments, buyer roles, job titles, company sizes,
locations, team size, competitors, test to run, focus group size, questions, outcome target), each with its sources,
named by us ("What you told us", "Your website", "Your video 1", "Our estimate"). People keep, change or clear each
field (`setBriefField`, audited by field name only); `briefPrefill` fills any research model's form. Spoken answers are
written out by `transcribe` and the recording deleted. Tables `briefs`, `brief_turns` (migration 0055). Design: `docs/superpowers/specs/2026-12-05-multimodal-research-design.md`.

Fill from the web (`brief/autofill.ts`, `brief/web-page.ts`): the wizard's first box takes a website address or a
business name. `autofillBrief` reads the site (home page plus up to two about-type pages) and public web search results
(`data.research`, provider never named), asks the research AI model set on the console once, checks every value with
`checkSuggestions` and saves a ready brief (no migration: briefs made this way carry `site.via = "web"`). It runs in the
app itself, so it works without the media service. Guards: SSRF (https only, no IP addresses, internal names or our own
host, DNS-over-HTTPS check that every address is public, fails closed, redirects re-checked, 1.5 MB / 8 s caps), prompt
injection (page text cleaned with `neutralize`, fenced as untrusted `<source>` data, the model has no tools, answers
schema-checked with links, emails and instruction-like items dropped), limits (one at a time per person, 10 an hour per
person, 30 per business), audit rows with counts only. Not charged (absorbed, as for other suggestions); tokens kept on
the row.

Typed or spoken brief → next steps (`brief/read-brief.ts`, `brief/read-rules.ts`, 2026-12-11): the brief box has
"Speak your brief" (the browser's own speech-to-text, `app/marketing/research/new/Dictation.tsx`: no sound reaches us,
only the words, which the person checks; language and accent picked, English (Nigeria) first). On Continue,
`readTypedBrief` reads the brief once and the wizard fills only the Audience and Inputs fields still empty. With the
research AI model set on the console: one call, the brief cleaned, instruction-like sentences removed and fenced as an
untrusted `<source>`, every value checked with `checkSuggestions`, saved as a brief row with `site.via = "typed"`
(no migration), 20 an hour per person and 60 per business, audit with counts only, labelled "Suggested by AI". With no
model, over the limit, a read-only account or a failing model: `readBriefWithRules` takes only what the brief says
(places, industries, job titles, company sizes, a price with its period, goal, questions, competitors, who it sells
to), invents nothing, saves nothing, labelled "Taken from the words in your brief". Continue never stops on either.

## Tables (`research` schema)

`experiments`, `jobs`, `evidence`, `personas`, `focus_groups`, `focus_group_members`, `transcripts`, `predictions`,
`validations`, `grounding`, `plan_limits`, `engines`, `outcome_goals`, `outcome_rounds`, `outcome_variants`,
`persona_chats`, `ad_assets`, `public_figures`, `media_assets`, `media_parts`, `creative_evidence`, `briefs`, `brief_turns`.

## Events

Publishes `research.experiment_*`, `research.focus_group_*`, `research.buyer_profile.approved`,
`research.prediction_recorded`, `research.validation_conflict`, `research.personas_refreshed`,
`research.outcome_*`, `research.persona_chat_*`, `research.followup_created`.
Consumes `learning.grounding_updated` (`research.grounding`) to refresh personas with real customer language.

## Live activity while a focus group is built

Every time an experiment is prepared or run its `attempt` goes up, and each job remembers the one it was made for: a job
left over from a stopped try does nothing to the next one, and a `cancel` job carries the engine run it must stop
(migration 0128). When a try fails or is stopped while preparing, exactly the fee it was charged comes back.

"Build focus group" queues the `prepare` job and, once the answer has gone back, starts it straight away
(`prepareNow`, run through Next's `after()`, the Worker's `waitUntil`); the scheduled worker stays as the backup. Each
step writes a line to `research.prepare_log` from its own short transaction, so the screen (`experimentActivity().log`,
shown by `WhatsHappening`) sees it while preparing is still going: sources looked through, each person written or brought
back from the library, then "Focus group ready". Lines are in the business's own words (`sourceLabel` hides source keys,
which can name a provider) and never carry a raw error. A job left `running` for more than five minutes (a Worker cut
off mid-way) is taken again by the scheduled worker (`repo.claim`, `STALE_RUNNING`).

## What people are saying (discussions.ts)

While a focus group is built, research listens to public discussion before any person is written:

1. `use-case.ts` says what the business sells and where; `localeFor` turns its places into a country and language.
2. `queriesFor` asks up to 6 short questions (offer, what it replaces, competitors, the main job), never the brief.
3. `Data.discussions` (integrations facade) asks every switched-on platform through its official access only, in that
   country and language where the platform can filter; forum threads come from web search with the country name.
   With too little found we say so; we never fill the gap with another country's posts.
4. Each post is read (stance, themes, the kind of person speaking, never who) by the research AI model with posts fenced,
   or by `readBasic` word rules. `groupVoices` makes up to 4 voices; each voice becomes evidence and a persona's needs,
   objections and quotes.
5. Raw posts live in `research.discussion_items` for 30 days (`purgeDiscussions`, scheduled); the summary and voices stay
   on `experiments.discussion`. Screens show kinds of place ("forums", "communities"), never platform names.

Platforms that can't be used this way (terms): LinkedIn, Facebook and Instagram profiles or groups, review sites, and any
scraping service. Reddit needs its commercial agreement; Instagram hashtag search needs Meta App Review.

## Biases, improvements and reruns (insights.ts, reruns.ts)

- `insightsFrom(result, { discussion, calibration })` is pure. It returns the biases seen in the simulated people's own
  words (each with a share and an example), the limits of the research (each with what we did about it), and the top
  three recommendations, each with an estimate of the positive share: now, expected, a 95% range and who it should move.
- `reruns.ts`: one run per chosen improvement, using the same group, another saved group (both go through
  `queueVariantRun` straight away) or a new group (prepared, then approved, with nothing charged until then). The
  estimate shown is stored with each rerun, so the page compares predicted with actual. `calibrationFrom` scales later
  estimates by real gains over promised gains, needs at least 2 finished reruns, and stays between 0.2 and 1.5.
- Who can do what: `research.rerun.start` (owner and lead) starts a rerun. `research.rerun.ask` (also members) files a
  request, and someone other than the requester decides it. Credits, budget, the active-run limit and consent are
  checked the same way as for any run. Every action is audited.

## Who is in the room, local news, editing people, the living table (2026-12-11)

- **Typed names are suggestions** (`panel-plan.ts`). Typing "CEO" used to make every person a CEO. Now the panel is planned
  from the use case: who decides and pays, who uses it every day, who can block or sway it (finance, IT or operations;
  a partner at home for consumer offers) and who is most likely to say no ("Happy with spreadsheets"). Suggestions are
  kept in the person's own words and keep 40% of the seats (60% for two or more); a suggestion that names a planned
  role ("CEO" for "Decision maker") takes that seat. Each group carries a one-sentence reason, shown as "Who's in the
  room and why". The research AI model plans it when set up (checked by `checkPlan`: unsafe text removed, a dropped
  suggestion put back); otherwise the rules do. Market and Reaction groups stay as named (engines report on them).
- **Different, critical people** (`personas.ts`, `persona-live.ts`). Each person gets a mindset (needs proof, sceptic,
  early adopter, price-conscious, happy with today) ordered by their group's part. With the AI model set up, each
  group's people are written in one call as realistic local people, checked with `PersonaFieldsSchema` like a person's
  edit; anything unusable is written by the demo writer. Writers run outside any transaction.
- **Local intelligence** (`local.ts`). After reading the business, up to 3 short searches read this month's local news
  in its country (data facade `local_news`, never named): the subject, its industry there, and the money mood. Fresh,
  https, distinct headlines are kept (local outlets first), themes found (rising prices, the currency, jobs, rules,
  power, security...). Headlines become cited evidence ("local news"), feed each person (a local worry, a local news
  item), and show as "What's in the local news". No country we can tell → nothing read, said plainly. Income is shown
  relative to the country ("Top 10% of earners in Nigeria"); dollar bands only for the United States.
- **Editing people** (`editFocusGroupPersona`, `reopenFocusGroup`, owner and marketing lead via `research.approve`).
  While the group waits for approval, each person can be edited (saved to the library as "edited", audited
  `research.persona_edited`) or taken out; an approved group goes back for approval. From the cost step, "Change the
  focus group" reopens it (audited `research.focus_group_reopened`); once run, change the room with a rerun.
- **The living table** (`app/marketing/experiments/LivingTable.tsx`). Seats fill from the preparation log, people think
  alone, then talk in turn with their own objections and needs (speaker in lime, a thread to the middle), a critic
  pushes back, and it's pulled together. Reduced motion: the same table, still.
- Migration `0081_research_panel_plan.sql`: `experiments.panel_plan`, `experiments.local_context`, prepare steps `local`
  and `plan`.

## Access

`research.workspace` (owner, marketing lead and member) to view, prepare and run within budget; `research.approve` to
change and approve a focus group; `research.results.view`, `research.chat`, `research.outcome.*`,
`research.ad_copy.approve` for the results tools; `platform.research` for the console. Runs need the person's current
disclaimer consent (`disclaimer`) and the marketing budget check (`marketing`). Engine answers are outside our trust
boundary and are validated before anything is stored.

Tests: `products/prove/tests/research/`.
