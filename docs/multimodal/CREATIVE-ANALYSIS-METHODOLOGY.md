# Creative analysis methodology

## The evidence record

For each file the media service returns one record (validated by `checkRecord` in the app):

- **Probe**: duration, size, streams.
- **Frames** (video): the first 3 seconds (0, 1, 2, 3 s) always, then scene changes at least 0.4 s apart, up to 12
  (standard) or 24 (deep). Tiled into a **storyboard** so one image-capable model sees the sequence.
- **Observations** per frame: what is visible, on-screen text, people, product, brand, written as observations, not
  opinions.
- **Transcript** with timestamps (Faster-Whisper), **loudness** and silence.
- **Timeline**: what was said and shown at each moment, with prices, percentages and offers matched across both.
- **Coverage**: `complete` or `partial` (with the reason), and the problems found (sorted by severity).

## The expert critique (Ad test)

Eight criteria scored 0 to 5, each with a one-line reason and evidence (a timestamp, a measurement, or the part of the
ad: headline, body, offer, CTA, script). Weights (`CRITIQUE_WEIGHTS` in `products/prove/research/ad-test.ts`, fixture
`critique-weights.json` checked by the Python side too):

| Hook | Relevance | Clarity | Offer | Trust | Differentiation | CTA | Execution |
|---|---|---|---|---|---|---|---|
| 15% | 15% | 15% | 15% | 10% | 10% | 10% | 10% |

The critique is kept **apart from the simulated audience's scores** and shown separately ("Expert review").

## Timestamp feedback (video and sound ads)

Share held by the first 3 seconds, watched to the end, sense with sound off, voice matches pictures, when the brand was
recognised, and up to 5 moments where people stopped, each with what was seen and said there.

## Example report

The results page section "Ad by ad" (`app/marketing/experiments/[experimentId]/results/Sections.tsx`, `AdBreakdown`)
and its print view; a rendered example is pinned in `products/prove/tests/research/ad-results-screen.test.tsx`.
