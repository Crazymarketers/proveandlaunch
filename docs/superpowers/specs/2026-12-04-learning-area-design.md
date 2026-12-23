# Learning area — design (approved 2026-12-04)

## Why
Marketing leads, marketing members and the business owner need to see the loop close: what research predicted, what
really happened in sales and ads, how accurate each model has been for this company, and what the platform changed in
the company's personas as a result. "Test it, sell it, learn from it" has to be visible on a screen.

## Split of work
- Thread "Connect research to sales and learning" (PR 32) owns events, aggregation and calibration in `products/prove/learning`
  (`loopFor`, `predictionVsReality`, `trackRecord`, `learnedChanges`, `signalSources`, `ownerSummary`, `engineAccuracy`,
  `experimentFunnel`, `insight`).
- This work adds: manual signals (table, command, event, calibration of `price_accepted` / `best_market`), a page view
  model (`products/prove/learning/view.ts`) that assembles one screen from those calls, and the screens.
- Marketing workspace shell, nav and roles come from thread "Replace CMO with a Marketing department"
  (`app/marketing/layout.tsx`, `marketing.workspace`). This work adds only `app/marketing/learning/page.tsx`.

## Screens
1. `/marketing/learning` (owner, marketing lead, marketing member; server check `marketing.insight`):
   loop map per experiment (Test → Buyers → Campaign/Sales → Results → Learned; has data / waiting / not used),
   prediction vs reality for the chosen experiment (top objection, best segment, winning ad, price accepted, best market;
   match / partial / miss / waiting), track record per model with "Buyer panel: 7 of 10 past predictions matched",
   what we learned (each change shows its aggregated source counts and links to its experiment), data feeding the loop
   (counts and last sync per source), and the manual signals form (marketing lead and owner only, Reaction and Market
   experiments only).
2. Owner overview card (`research.owner_summary`): experiments run, revenue influenced, accuracy trend; links to Learning.
3. Super admin `/console/learning`: accuracy per engine and pinned version across businesses, anonymised (cells under 3
   businesses hidden), with a "getting worse" flag when the latest month drops 15+ points below the month before.
4. The label, everywhere learning is shown: "ProveAndLaunch updates your company's personas and evidence from real
   results. It doesn't retrain the underlying AI models." ("MiroFish" is an engine name and must not reach businesses.)

## Rules
- Per company only (RLS); the only cross-tenant output is the console's anonymised scores.
- Marketing sees aggregates only: no lead, rep, call, email or note. A finding needs 5+ signals behind it (PR 32's
  `MIN_GROUP`); manual signals are the lead's own observations and carry no customer data.
- One sync cycle = one run of the 5-minute scheduled job (`dispatchEvents`).
- Manual signal events carry ids, the dimension, a metric name, a number and a date; never the free-text observation.
- Every manual signal is audited in the same transaction.

## Approaches considered
- Screens read PR 32's learning functions (chosen): one source of truth for the numbers.
- A separate read model for the screens fed by events: duplicates the aggregation and can drift. Rejected.

## Builder calls
- Model names come from `MODEL_LABELS` in the research module, so renames there flow through.
- Learning has no screen on the canvas; it is built from the existing business design pieces, no new styles.
