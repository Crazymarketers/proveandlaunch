# Training data schema

**No model is trained or fine-tuned on this data yet.** The spec's rule applies: no fine-tuning claims until there is
labelled outcome data with rights and provenance. What exists today is the collection pipeline.

## What is kept, per business

| Table | Holds | Labels |
|---|---|---|
| `research.media_assets` | Kind, type, size, status, purpose, who uploaded it | — |
| `research.creative_evidence` | The evidence record (encrypted), duration, frames, coverage, tokens | Inputs |
| `research.experiments` (`result.adTest.ads[]`) | Predicted rank, audience score, dimension scores, expert critique, timestamp feedback | Predictions |
| `learning.ad_campaigns`, `learning.ad_results` | Real impressions, clicks, conversions per ad | Outcomes |

`products/prove/learning/creatives.ts` (`creativeTable`) joins predictions to outcomes per ad; an ad counts from 1,000
impressions. This is the first labelled example set.

## Rules before any training

- Rights: a business's files and results are used only for that business; nothing crosses businesses.
- Splits by business and by time, never by row, to avoid leakage.
- Compare against a baseline (the expert rubric alone) on held-out ads; report uncertainty and segment failures.
