# Evidence quality

| Dimension | How it's handled | Where |
|---|---|---|
| Source tracking | Every item has ref, title, kind, published date (when known) and retrieval date; the app keeps the URL, engines never see it | `products/prove/research/evidence.ts`, `protocol.ts traceClaims` |
| Verified retrieval vs configuration | A source counts only once fetched; a configured source that returned nothing is not evidence | research layer evidence sources |
| Claim tracing | A theme, objection, recommendation or segment is "Backed by evidence" only if it cites an id we gathered; otherwise "Simulated opinion" | `traceClaims` |
| Figures | Market figures are replaced by the app's own cached World Bank values; a "figure" reason without that market's evidence id is downgraded to AI judgement | `checks.ts traceMarket` |
| Engine links | Dropped from every result | `adapters/http.ts` |
| Metadata vs full text | Snippets only reach engines; publications search returns metadata, labelled as such | research layer |
| Limitations | Each result's confidence lists the participant count, rounds and the critic's challenge; level is never "high" for a pure simulation | `engine_service/research/*` |

Separate dimensions reported (brief §11): effectiveness (scores), evidence quality (traced vs simulated), audience
coverage (segments and counts), stability (repeat runs / seeds, benchmark pending), cross-engine agreement (cross-model
validation in the shared layer), real-world validation (Learning area: prediction vs reality).
