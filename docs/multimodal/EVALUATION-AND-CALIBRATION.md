# Evaluation and calibration

- **Prediction vs reality** (`products/prove/learning`): when two or more ads have 1,000 impressions, the one with the best real
  click rate is the winner. The "winning ad" row of Prediction vs reality is scored match/partial/miss.
- **Ad by ad: predicted vs real** (Learning area, step 7): every judged ad with its format, whether we looked at and
  listened to a file, predicted rank, audience score, expert score, impressions, click rate and real rank, plus whether
  the test and the expert review picked the real winner.
- **Track record** per model and the console's accuracy per engine (only where 3 or more businesses contribute).
- **Calibration**: the shared research layer recalibrates from these verdicts; media-specific calibration (for example,
  how well hook hold predicts real 3-second views) needs platform view-through data we do not ingest yet.
